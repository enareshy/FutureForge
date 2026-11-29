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
