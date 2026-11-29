"""Sync projector: inbox events -> AI product items / revisions (PDM slice)."""

from __future__ import annotations

from typing import Any

import pytest

from ai_api.application.services.audit_service import AuditService
from ai_api.application.services.governance_service import GovernanceService
from ai_api.application.services.graph_service import GraphService
from ai_api.application.services.product_service import ProductService
from ai_api.application.services.sync_projector import SyncProjector
from ai_api.domain.sync_projection import (
    STATUS_MAP,
    Unprojectable,
    item_fields,
    parse_timestamp,
    revision_fields,
)
from ai_api.infrastructure.repositories import InMemoryAiRepository
from ai_api.infrastructure.sync import InMemorySyncInbox
from ai_api.security.access_control import AccessControl

TENANT = 7
OTHER_TENANT = 8


def _item_snapshot(number: str = "pt-100", **overrides: Any) -> dict[str, Any]:
    snapshot = {
        "id": 11,
        "item_ref": "ITM-11",
        "item_number": number,
        "name": "Pump housing",
        "description": "Cast housing",
        "item_type": "PART",
        "status": "DRAFT",
    }
    snapshot.update(overrides)
    return snapshot


def _revision_snapshot(**overrides: Any) -> dict[str, Any]:
    snapshot = {
        "id": 21,
        "revision_ref": "REV-21",
        "item_ref": "ITM-11",
        "item_number": "pt-100",
        "item_type": "PART",
        "revision_number": "a",
        "status": "RELEASED",
        "valid_from": "2026-01-01 00:00:00",
        "valid_to": None,
    }
    snapshot.update(overrides)
    return snapshot


def _event(ref: str, event_type: str, snapshot: dict | None, **overrides: Any) -> dict[str, Any]:
    event = {
        "event_ref": ref,
        "event_type": event_type,
        "event_version": 1,
        "source_module": "pdm",
        "object_type": "pdm_item",
        "object_id": "11",
        "payload": {},
        "snapshot": snapshot,
    }
    event.update(overrides)
    return event


@pytest.fixture()
def stack():
    repository = InMemoryAiRepository()
    inbox = InMemorySyncInbox()
    audit = AuditService(repository)
    governance = GovernanceService(repository)
    graph = GraphService(
        repository=repository, audit=audit, access=AccessControl(), governance=governance
    )
    products = ProductService(
        repository=repository,
        audit=audit,
        access=AccessControl(),
        governance=governance,
        graph=graph,
        events=None,
    )
    projector = SyncProjector(inbox, products, repository, max_attempts=3)
    return projector, inbox, repository


async def _put(inbox: InMemorySyncInbox, event: dict, tenant: int = TENANT) -> None:
    assert await inbox.record(tenant, event) is True


async def _state(inbox: InMemorySyncInbox, ref: str, tenant: int = TENANT) -> dict:
    row = await inbox.get(tenant, ref)
    assert row is not None
    return row


# --- pure mapping ---------------------------------------------------------


def test_item_fields_map_type_status_and_provenance() -> None:
    fields = item_fields(_item_snapshot(item_type="ASSEMBLY", status="IN_REVIEW"))
    assert fields["item_type"] == "assembly"
    assert fields["lifecycle_status"] == "active"
    assert fields["item_key"] == "pt-100"
    assert fields["source_system"] == "helix-enterprise"
    assert fields["source_ref"] == "ITM-11"
    assert fields["external_id"] == "11"


@pytest.mark.parametrize(("status", "expected"), sorted(STATUS_MAP.items()))
def test_every_enterprise_status_maps_to_a_valid_ai_state(status: str, expected: str) -> None:
    assert item_fields(_item_snapshot(status=status))["lifecycle_status"] == expected


def test_document_items_are_unprojectable() -> None:
    with pytest.raises(Unprojectable, match="document"):
        item_fields(_item_snapshot(item_type="DOCUMENT"))


@pytest.mark.parametrize("bad", [{"item_number": ""}, {"item_type": "WIDGET"}])
def test_incomplete_snapshots_are_unprojectable(bad: dict) -> None:
    with pytest.raises(Unprojectable):
        item_fields(_item_snapshot(**bad))


def test_revision_fields_parse_validity_window() -> None:
    fields = revision_fields(_revision_snapshot(valid_to="2027-01-01T00:00:00Z"))
    assert fields["revision"] == "a"
    assert fields["lifecycle_status"] == "released"
    assert fields["effectivity_from"].isoformat() == "2026-01-01T00:00:00+00:00"
    assert fields["effectivity_to"].isoformat() == "2027-01-01T00:00:00+00:00"


@pytest.mark.parametrize("value", [None, "", "garbage"])
def test_parse_timestamp_tolerates_missing_or_bad_values(value: object) -> None:
    assert parse_timestamp(value) is None


# --- projection -----------------------------------------------------------


async def test_item_created_is_projected_with_normalised_key(stack) -> None:
    projector, inbox, repository = stack
    await _put(inbox, _event("E1", "PdmItemCreated", _item_snapshot()))

    result = await projector.run_once()

    assert (result.claimed, result.projected) == (1, 1)
    item = await repository.get_product_item_by_key(TENANT, "part", "PT-100")
    assert item is not None
    assert item["name"] == "Pump housing"
    assert item["lifecycle_status"] == "draft"
    assert item["source_system"] == "helix-enterprise"
    assert (await _state(inbox, "E1"))["status"] == "projected"


async def test_item_update_overwrites_and_is_idempotent(stack) -> None:
    projector, inbox, repository = stack
    await _put(inbox, _event("E1", "PdmItemCreated", _item_snapshot()))
    await _put(
        inbox,
        _event(
            "E2", "PdmItemStatusChanged", _item_snapshot(name="Pump housing v2", status="RELEASED")
        ),
    )
    await projector.run_once()
    item = await repository.get_product_item_by_key(TENANT, "part", "PT-100")
    assert item["name"] == "Pump housing v2"
    assert item["lifecycle_status"] == "released"
    items, total = await repository.list_product_items(
        TENANT, item_types=None, query=None, lifecycle_status=None, limit=50, offset=0
    )
    assert total == 1


async def test_same_item_number_in_two_tenants_stays_separate(stack) -> None:
    projector, inbox, repository = stack
    await _put(inbox, _event("E1", "PdmItemCreated", _item_snapshot(name="A")), TENANT)
    await _put(inbox, _event("E1", "PdmItemCreated", _item_snapshot(name="B")), OTHER_TENANT)
    await projector.run_once()
    assert (await repository.get_product_item_by_key(TENANT, "part", "PT-100"))["name"] == "A"
    assert (await repository.get_product_item_by_key(OTHER_TENANT, "part", "PT-100"))["name"] == "B"


async def test_document_item_is_skipped_with_reason(stack) -> None:
    projector, inbox, _ = stack
    await _put(inbox, _event("E1", "PdmItemCreated", _item_snapshot(item_type="DOCUMENT")))
    result = await projector.run_once()
    assert result.skipped == 1
    row = await _state(inbox, "E1")
    assert row["status"] == "skipped"
    assert "document" in row["last_error"]


async def test_event_types_not_projected_yet_are_skipped_not_failed(stack) -> None:
    projector, inbox, _ = stack
    await _put(inbox, _event("E1", "ChangeOrderApproved", {"id": 1}, object_type="change_order"))
    result = await projector.run_once()
    assert (result.skipped, result.failed) == (1, 0)
    assert "not projected yet" in (await _state(inbox, "E1"))["last_error"]


async def test_event_without_snapshot_is_skipped(stack) -> None:
    projector, inbox, _ = stack
    await _put(inbox, _event("E1", "PdmItemUpdated", None))
    assert (await projector.run_once()).skipped == 1
    assert "no snapshot" in (await _state(inbox, "E1"))["last_error"]


async def test_revision_waits_for_its_item_then_projects(stack) -> None:
    projector, inbox, repository = stack
    await _put(
        inbox,
        _event(
            "R1",
            "PdmRevisionReleased",
            _revision_snapshot(),
            object_type="pdm_item_revision",
            object_id="21",
        ),
    )
    first = await projector.run_once()
    assert (first.retried, first.projected) == (1, 0)
    row = await _state(inbox, "R1")
    assert row["status"] == "received"
    assert "not projected yet" in row["last_error"]

    await _put(inbox, _event("E1", "PdmItemCreated", _item_snapshot()))
    second = await projector.run_once()
    # Rows are applied in inbox order, so the revision (received first) is deferred once more in
    # the same pass in which its item is projected; the next pass converges.
    assert second.projected == 1
    third = await projector.run_once()
    assert third.projected == 1
    item = await repository.get_product_item_by_key(TENANT, "part", "PT-100")
    revision = await repository.get_product_revision_by_key(TENANT, item["id"], "A")
    assert revision is not None
    assert revision["lifecycle_status"] == "released"


async def test_revision_gives_up_after_max_attempts(stack) -> None:
    projector, inbox, _ = stack
    await _put(
        inbox,
        _event(
            "R1",
            "PdmRevisionCreated",
            _revision_snapshot(),
            object_type="pdm_item_revision",
            object_id="21",
        ),
    )
    for _ in range(3):  # max_attempts = 3
        await projector.run_once()
    row = await _state(inbox, "R1")
    assert row["status"] == "failed"
    assert row["attempts"] == 3
    assert (await projector.run_once()).claimed == 0  # parked, not retried forever


async def test_deleted_item_is_archived_and_unknown_delete_is_skipped(stack) -> None:
    projector, inbox, repository = stack
    await _put(inbox, _event("E1", "PdmItemCreated", _item_snapshot()))
    await projector.run_once()
    await _put(
        inbox,
        _event(
            "E2",
            "PdmItemDeleted",
            {"item_ref": "ITM-11", "item_number": "pt-100", "item_type": "PART"},
        ),
    )
    await _put(
        inbox,
        _event(
            "E3",
            "PdmItemDeleted",
            {"item_ref": "X", "item_number": "never-seen", "item_type": "PART"},
            object_id="99",
        ),
    )
    result = await projector.run_once()
    assert (result.projected, result.skipped) == (1, 1)
    assert (await repository.get_product_item_by_key(TENANT, "part", "PT-100"))[
        "lifecycle_status"
    ] == "archived"
    assert "never projected" in (await _state(inbox, "E3"))["last_error"]


async def test_late_older_event_does_not_overwrite_a_newer_projection(stack) -> None:
    projector, inbox, repository = stack
    await _put(inbox, _event("OLD", "PdmItemUpdated", _item_snapshot(name="old name")))
    await _put(inbox, _event("NEW", "PdmItemUpdated", _item_snapshot(name="new name")))
    # The newer event is projected first (e.g. the older one was stuck behind a lease).
    new_row = await _state(inbox, "NEW")
    await inbox.finish(TENANT, new_row["id"], "projected")
    await projector.run_once()
    assert (await _state(inbox, "OLD"))["status"] == "skipped"
    assert "superseded" in (await _state(inbox, "OLD"))["last_error"]
    assert (
        await repository.get_product_item_by_key(TENANT, "part", "PT-100") is None
    )  # old never applied


async def test_one_bad_row_does_not_block_the_batch(stack) -> None:
    projector, inbox, repository = stack
    await _put(
        inbox,
        _event("BAD", "PdmItemCreated", _item_snapshot("bad-1", name="x" * 600), object_id="1"),
    )
    await _put(inbox, _event("GOOD", "PdmItemCreated", _item_snapshot("good-1"), object_id="2"))
    result = await projector.run_once()
    assert (result.projected, result.retried) == (1, 1)
    assert (await _state(inbox, "BAD"))[
        "status"
    ] == "received"  # will retry, bounded by max_attempts
    assert await repository.get_product_item_by_key(TENANT, "part", "GOOD-1") is not None


async def test_claimed_rows_are_not_handed_out_twice(stack) -> None:
    _, inbox, _ = stack
    await _put(inbox, _event("E1", "PdmItemCreated", _item_snapshot()))
    assert len(await inbox.claim(10, lease_seconds=600)) == 1
    assert await inbox.claim(10, lease_seconds=600) == []  # leased
    assert len(await inbox.claim(10, lease_seconds=0)) == 1  # expired lease is reclaimed
