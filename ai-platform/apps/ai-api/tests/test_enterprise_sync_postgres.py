"""Real PostgreSQL coverage for the enterprise sync inbox (migration 0027).

    AI_TEST_POSTGRES=1 \\
    POSTGRES_HOST=127.0.0.1 POSTGRES_PORT=55432 \\
    POSTGRES_USER=postgres POSTGRES_PASSWORD=test POSTGRES_DB=helix \\
    pytest -o addopts="" tests/test_enterprise_sync_postgres.py
"""

from __future__ import annotations

import os
import socket

import pytest

from ai_api.config.settings import get_settings
from ai_api.infrastructure.db import PostgresDatabase, system_scope, tenant_scope
from ai_api.infrastructure.sync import PostgresSyncInbox

pytestmark = pytest.mark.integration

TENANT_A = 990571
TENANT_B = 990572


def _requires_postgres() -> None:
    if os.environ.get("AI_TEST_POSTGRES", "") != "1":
        pytest.skip("set AI_TEST_POSTGRES=1 to run PostgreSQL sync tests")
    settings = get_settings()
    try:
        with socket.create_connection((settings.postgres_host, settings.postgres_port), timeout=1):
            pass
    except OSError:
        pytest.skip("PostgreSQL is not reachable")


def _event(ref: str, **overrides: object) -> dict:
    event = {
        "event_ref": ref,
        "event_type": "ChangeOrderApproved",
        "event_version": 1,
        "source_module": "change",
        "object_type": "change_order",
        "object_id": "42",
        "object_revision": None,
        "sequence_number": 3,
        "occurred_at": "2026-11-29T10:30:00Z",
        "correlation_id": "corr-1",
        "payload": {"number": "CO-42", "items": [1, 2, {"k": "v"}]},
    }
    event.update(overrides)
    return event


async def _cleanup(db: PostgresDatabase) -> None:
    with system_scope():
        await db.execute(
            "DELETE FROM ai.sync_inbox WHERE tenant_id = ANY($1::bigint[])",
            [TENANT_A, TENANT_B],
        )


@pytest.fixture()
async def inbox():
    _requires_postgres()
    db = PostgresDatabase(get_settings())
    await db.connect()
    await _cleanup(db)
    try:
        yield PostgresSyncInbox(db), db
    finally:
        await _cleanup(db)
        await db.close()


async def test_record_is_idempotent_per_tenant_and_event_ref(inbox) -> None:
    store, _db = inbox
    with tenant_scope(TENANT_A):
        assert await store.record(TENANT_A, _event("EVT-1")) is True
        assert await store.record(TENANT_A, _event("EVT-1")) is False
        assert await store.record(TENANT_A, _event("EVT-2")) is True
        assert await store.count(TENANT_A) == 2


async def test_same_event_ref_in_two_tenants_is_two_rows(inbox) -> None:
    store, _db = inbox
    with tenant_scope(TENANT_A):
        assert await store.record(TENANT_A, _event("SHARED")) is True
    with tenant_scope(TENANT_B):
        assert await store.record(TENANT_B, _event("SHARED")) is True


async def test_row_level_security_hides_other_tenants(inbox) -> None:
    store, db = inbox
    with tenant_scope(TENANT_A):
        await store.record(TENANT_A, _event("A-ONLY"))
    with tenant_scope(TENANT_B):
        assert await store.count(TENANT_A) == 0  # B cannot see A's rows even when asking for A
        assert await store.count(TENANT_B) == 0
        seen = await db.fetch("SELECT event_ref FROM ai.sync_inbox")
        assert seen == []


async def test_tenant_cannot_write_a_row_for_another_tenant(inbox) -> None:
    store, _db = inbox
    # Must be the RLS WITH CHECK violation itself, not an unrelated error (e.g. bad input).
    with tenant_scope(TENANT_B), pytest.raises(Exception, match="row-level security"):  # noqa: B017
        await store.record(TENANT_A, _event("FORGED"))


async def test_payload_and_timestamp_round_trip(inbox) -> None:
    store, db = inbox
    with tenant_scope(TENANT_A):
        await store.record(TENANT_A, _event("RT-1"))
        row = await db.fetchrow(
            "SELECT payload, status, event_type, sequence_number, occurred_at "
            "FROM ai.sync_inbox WHERE event_ref = $1",
            "RT-1",
        )
    assert row is not None
    assert row["payload"] == {"number": "CO-42", "items": [1, 2, {"k": "v"}]}
    assert row["status"] == "received"
    assert row["event_type"] == "ChangeOrderApproved"
    assert row["sequence_number"] == 3
    assert row["occurred_at"].isoformat().startswith("2026-11-29T10:30:00")


async def _row_id(db: PostgresDatabase, ref: str) -> int:
    row = await db.fetchrow("SELECT id FROM ai.sync_inbox WHERE event_ref = $1", ref)
    assert row is not None
    return int(row["id"])


async def test_snapshot_round_trips(inbox) -> None:
    store, db = inbox
    snapshot = {"item_number": "PT-1", "status": "RELEASED", "attributes": {"k": [1, 2]}}
    with tenant_scope(TENANT_A):
        await store.record(TENANT_A, _event("SNAP-1", snapshot=snapshot))
        row = await db.fetchrow("SELECT snapshot FROM ai.sync_inbox WHERE event_ref = $1", "SNAP-1")
    assert row["snapshot"] == snapshot


async def test_claim_leases_each_row_once_and_reclaims_expired_leases(inbox) -> None:
    store, _db = inbox
    with tenant_scope(TENANT_A):
        await store.record(TENANT_A, _event("C-1"))
        await store.record(TENANT_A, _event("C-2"))

    def mine(rows: list[dict]) -> list[dict]:
        return [row for row in rows if row["tenant_id"] == TENANT_A]

    with system_scope():
        first = mine(await store.claim(1000, lease_seconds=600))
        again = mine(await store.claim(1000, lease_seconds=600))
        reclaimed = mine(await store.claim(1000, lease_seconds=0))
    assert [row["event_ref"] for row in first] == ["C-1", "C-2"]  # inbox order
    assert all(row["attempts"] == 1 for row in first)
    assert again == []  # still leased
    assert [row["event_ref"] for row in reclaimed] == ["C-1", "C-2"]  # lease expired
    assert all(row["attempts"] == 2 for row in reclaimed)


async def test_finish_records_outcome_and_status_counts(inbox) -> None:
    store, db = inbox
    with tenant_scope(TENANT_A):
        await store.record(TENANT_A, _event("F-1"))
        await store.record(TENANT_A, _event("F-2", object_id="43"))
        first = await _row_id(db, "F-1")
        await store.finish(TENANT_A, first, "projected")
        await store.finish(TENANT_A, await _row_id(db, "F-2"), "skipped", "x" * 900)
        counts = await store.status_counts(TENANT_A)
        skipped = await db.fetchrow(
            "SELECT last_error, processed_at FROM ai.sync_inbox WHERE event_ref = $1", "F-2"
        )
    assert counts == {"projected": 1, "skipped": 1}
    assert len(skipped["last_error"]) == 500  # bounded
    assert skipped["processed_at"] is not None


async def test_has_newer_projected_only_counts_later_projected_rows(inbox) -> None:
    store, db = inbox
    with tenant_scope(TENANT_A):
        await store.record(TENANT_A, _event("O-1"))
        await store.record(TENANT_A, _event("O-2"))
        older, newer = await _row_id(db, "O-1"), await _row_id(db, "O-2")
        assert await store.has_newer_projected(TENANT_A, "change_order", "42", older) is False
        await store.finish(TENANT_A, newer, "projected")
        assert await store.has_newer_projected(TENANT_A, "change_order", "42", older) is True
        assert await store.has_newer_projected(TENANT_A, "change_order", "42", newer) is False
        assert await store.has_newer_projected(TENANT_A, "change_order", "other", older) is False
    with tenant_scope(TENANT_B):  # RLS: another tenant never sees these rows
        assert await store.has_newer_projected(TENANT_A, "change_order", "42", older) is False


async def test_oldest_pending_age_counts_only_unprojected_rows(inbox) -> None:
    store, db = inbox
    with tenant_scope(TENANT_A):
        assert await store.oldest_pending_seconds(TENANT_A) is None
        await store.record(TENANT_A, _event("L-1"))
        await db.execute(
            "UPDATE ai.sync_inbox SET received_at = now() - interval '10 minutes'"
            " WHERE event_ref = $1",
            "L-1",
        )
        waiting = await store.oldest_pending_seconds(TENANT_A)
        await store.finish(TENANT_A, await _row_id(db, "L-1"), "projected")
        done = await store.oldest_pending_seconds(TENANT_A)
    assert waiting is not None and 590 <= waiting <= 700
    assert done is None
