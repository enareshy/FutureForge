"""Sync projector: BOM headers, revisions and lines (PR 3)."""

from __future__ import annotations

from typing import Any

import pytest

from ai_api.application.services.audit_service import AuditService
from ai_api.application.services.governance_service import GovernanceService
from ai_api.application.services.graph_service import GraphService
from ai_api.application.services.product_service import ProductService
from ai_api.application.services.sync_projector import SyncProjector
from ai_api.domain.sync_projection import Unprojectable, bom_line_fields, bom_revision_fields
from ai_api.infrastructure.repositories import InMemoryAiRepository
from ai_api.infrastructure.sync import InMemorySyncInbox
from ai_api.security.access_control import AccessControl

TENANT = 7
ASM = {"item_number": "pump-asm", "item_type": "ASSEMBLY"}
HOUSING = {"item_number": "housing", "item_type": "PART"}
SHAFT = {"item_number": "shaft", "item_type": "PART"}


def _item(number: str, item_type: str = "PART", item_id: int = 1) -> dict[str, Any]:
    return {
        "id": item_id,
        "item_ref": f"ITM-{item_id}",
        "item_number": number,
        "name": number,
        "item_type": item_type,
        "status": "RELEASED",
    }


def _bom(**overrides: Any) -> dict[str, Any]:
    snapshot = {
        "id": 5,
        "bom_ref": "BOM-5",
        "bom_number": "EBOM-PUMP",
        "name": "Pump",
        "description": "",
        "bom_type": "EBOM",
        "status": "RELEASED",
    }
    snapshot.update(overrides)
    return snapshot


def _bom_revision(**overrides: Any) -> dict[str, Any]:
    snapshot = {
        "id": 6,
        "revision_ref": "BR-6",
        "bom_number": "EBOM-PUMP",
        "bom_type": "EBOM",
        "revision_number": "a1",
        "status": "RELEASED",
        "valid_from": None,
        "valid_to": None,
        "root_item": ASM,
    }
    snapshot.update(overrides)
    return snapshot


def _line(ref: str = "LN-31", **overrides: Any) -> dict[str, Any]:
    snapshot = {
        "id": 31,
        "line_ref": ref,
        "bom_number": "EBOM-PUMP",
        "bom_type": "EBOM",
        "revision_number": "a1",
        "revision_status": "RELEASED",
        "root_item": ASM,
        "parent_item": None,
        "child_item": HOUSING,
        "child_ref": "901",
        "quantity": 2,
        "uom": "EA",
        "find_number": "10",
        "sequence": 10,
        "usage": "DESIGN",
        "line_status": "ACTIVE",
    }
    snapshot.update(overrides)
    return snapshot


def _event(ref: str, event_type: str, snapshot: dict | None, **overrides: Any) -> dict[str, Any]:
    event = {
        "event_ref": ref,
        "event_type": event_type,
        "event_version": 1,
        "source_module": "bom",
        "object_type": "bom_line",
        "object_id": ref,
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
    return SyncProjector(inbox, products, repository, max_attempts=3), inbox, repository


async def _seed_items(inbox: InMemorySyncInbox, *items: dict[str, Any]) -> None:
    for index, item in enumerate(items, start=1):
        snapshot = _item(item["item_number"], item["item_type"], item_id=index)
        await inbox.record(
            TENANT,
            _event(
                f"ITEM-{index}",
                "PdmItemCreated",
                snapshot,
                source_module="pdm",
                object_type="pdm_item",
                object_id=str(index),
            ),
        )


async def _row(inbox: InMemorySyncInbox, ref: str) -> dict[str, Any]:
    row = await inbox.get(TENANT, ref)
    assert row is not None
    return row


# --- pure mapping ---------------------------------------------------------


def test_line_fields_use_the_root_item_when_the_line_has_no_parent() -> None:
    mapped = bom_line_fields(_line())
    assert mapped["parent"] == ("assembly", "pump-asm")
    assert mapped["child"] == ("part", "housing")
    assert mapped["revision"] == "EBOM-PUMP/a1"
    assert mapped["line"]["line_key"] == "LN-31"
    assert mapped["line"]["unit_of_measure"] == "EA"


def test_line_fields_prefer_an_explicit_parent_and_normalise_odd_values() -> None:
    mapped = bom_line_fields(
        _line(parent_item=SHAFT, usage="weird", quantity="x", line_status="OBSOLETE", sequence=-4)
    )
    assert mapped["parent"] == ("part", "shaft")
    assert mapped["line"]["usage"] == "DESIGN"
    assert mapped["line"]["quantity"] == 1.0
    assert mapped["line"]["line_status"] == "obsolete"
    assert mapped["line"]["sequence"] == 0


def test_reference_usage_marks_the_line_as_reference() -> None:
    assert bom_line_fields(_line(usage="REFERENCE"))["line"]["is_reference"] is True


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"child_item": None}, "child is not a PDM item"),
        ({"parent_item": None, "root_item": None}, "no resolvable parent"),
        ({"line_ref": ""}, "no line_ref"),
        ({"revision_number": ""}, "no revision_number"),
        ({"child_item": {"item_number": "doc", "item_type": "DOCUMENT"}}, "document"),
    ],
)
def test_unresolvable_lines_are_unprojectable(overrides: dict, message: str) -> None:
    with pytest.raises(Unprojectable, match=message):
        bom_line_fields(_line(**overrides))


def test_bom_revision_fields_map_status_to_item_revision_lifecycle() -> None:
    assert bom_revision_fields(_bom_revision(status="SUPERSEDED"))["lifecycle_status"] == "obsolete"
    assert bom_revision_fields(_bom_revision(status="IN_REVIEW"))["lifecycle_status"] == "active"


# --- projection -----------------------------------------------------------


async def test_header_is_projected(stack) -> None:
    projector, inbox, repository = stack
    await inbox.record(TENANT, _event("B1", "BomCreated", _bom(), object_type="bom", object_id="5"))
    assert (await projector.run_once()).projected == 1
    header = await repository.get_bom_header_by_key(TENANT, "EBOM", "ebom-pump")
    assert header is not None
    assert header["lifecycle_status"] == "released"
    assert header["source_system"] == "helix-enterprise"
    assert header["source_ref"] == "BOM-5"


async def test_full_structure_is_projected_in_order(stack) -> None:
    projector, inbox, repository = stack
    await _seed_items(inbox, ASM, HOUSING)
    await inbox.record(TENANT, _event("B1", "BomCreated", _bom(), object_type="bom"))
    await inbox.record(
        TENANT, _event("BR1", "BomRevisionReleased", _bom_revision(), object_type="bom_revision")
    )
    await inbox.record(TENANT, _event("L1", "BomLineAdded", _line()))

    result = await projector.run_once()

    assert (result.projected, result.skipped, result.failed) == (5, 0, 0)
    header = await repository.get_bom_header_by_key(TENANT, "EBOM", "ebom-pump")
    asm = await repository.get_product_item_by_key(TENANT, "assembly", "PUMP-ASM")
    housing = await repository.get_product_item_by_key(TENANT, "part", "HOUSING")
    revision = await repository.get_product_revision_by_key(TENANT, asm["id"], "EBOM-PUMP/A1")
    assert revision["lifecycle_status"] == "released"
    line = await repository.get_bom_line_by_key(TENANT, header["id"], "ln-31")
    assert line is not None
    assert line["child_item_id"] == housing["id"]
    assert line["parent_revision_id"] == revision["id"]
    assert line["quantity"] == 2
    assert line["find_number"] == "10"
    assert line["usage"] == "DESIGN"


async def test_line_waits_for_its_header_and_items_then_converges(stack) -> None:
    projector, inbox, repository = stack
    await inbox.record(TENANT, _event("L1", "BomLineAdded", _line()))
    first = await projector.run_once()
    assert (first.retried, first.projected) == (1, 0)
    assert "not projected yet" in (await _row(inbox, "L1"))["last_error"]

    await _seed_items(inbox, ASM, HOUSING)
    await inbox.record(TENANT, _event("B1", "BomCreated", _bom(), object_type="bom"))
    await projector.run_once()  # items + header; the deferred line is retried again
    await projector.run_once()
    assert (await _row(inbox, "L1"))["status"] == "projected"
    header = await repository.get_bom_header_by_key(TENANT, "EBOM", "ebom-pump")
    assert await repository.get_bom_line_by_key(TENANT, header["id"], "ln-31") is not None


async def test_nested_line_hangs_off_its_own_parent_revision(stack) -> None:
    projector, inbox, repository = stack
    await _seed_items(inbox, ASM, SHAFT, HOUSING)
    await inbox.record(TENANT, _event("B1", "BomCreated", _bom(), object_type="bom"))
    await inbox.record(
        TENANT,
        _event("L2", "BomLineAdded", _line("LN-32", parent_item=SHAFT, child_item=HOUSING)),
    )
    await projector.run_once()
    shaft = await repository.get_product_item_by_key(TENANT, "part", "SHAFT")
    header = await repository.get_bom_header_by_key(TENANT, "EBOM", "ebom-pump")
    line = await repository.get_bom_line_by_key(TENANT, header["id"], "ln-32")
    revision = await repository.get_product_revision(TENANT, line["parent_revision_id"])
    assert revision["item_id"] == shaft["id"]
    assert revision["revision"] == "EBOM-PUMP/A1"


async def test_line_update_is_an_upsert_on_the_line_ref(stack) -> None:
    projector, inbox, repository = stack
    await _seed_items(inbox, ASM, HOUSING)
    await inbox.record(TENANT, _event("B1", "BomCreated", _bom(), object_type="bom"))
    await inbox.record(TENANT, _event("L1", "BomLineAdded", _line(quantity=2)))
    await inbox.record(TENANT, _event("L1b", "BomLineUpdated", _line(quantity=5)))
    await projector.run_once()
    header = await repository.get_bom_header_by_key(TENANT, "EBOM", "ebom-pump")
    lines, total = await repository.list_bom_lines(
        TENANT,
        header_id=header["id"],
        parent_revision_id=None,
        child_item_id=None,
        active_only=False,
        limit=50,
        offset=0,
    )
    assert total == 1
    assert lines[0]["quantity"] == 5


async def test_unresolvable_child_is_skipped_with_a_reason(stack) -> None:
    projector, inbox, _ = stack
    await _seed_items(inbox, ASM)
    await inbox.record(TENANT, _event("B1", "BomCreated", _bom(), object_type="bom"))
    await inbox.record(TENANT, _event("L1", "BomLineAdded", _line(child_item=None)))
    result = await projector.run_once()
    assert result.skipped == 1
    row = await _row(inbox, "L1")
    assert row["status"] == "skipped"
    assert "child is not a PDM item (901)" in row["last_error"]


async def test_removed_line_is_deleted_and_unknown_removal_is_skipped(stack) -> None:
    projector, inbox, repository = stack
    await _seed_items(inbox, ASM, HOUSING)
    await inbox.record(TENANT, _event("B1", "BomCreated", _bom(), object_type="bom"))
    await inbox.record(TENANT, _event("L1", "BomLineAdded", _line()))
    await projector.run_once()

    removal = {"removed": True, "line_ref": "LN-31", "bom_number": "EBOM-PUMP", "bom_type": "EBOM"}
    await inbox.record(TENANT, _event("X1", "BomLineRemoved", removal, object_id="31x"))
    unknown = {**removal, "line_ref": "LN-NEVER"}
    await inbox.record(TENANT, _event("X2", "BomLineRemoved", unknown, object_id="32x"))
    result = await projector.run_once()

    assert (result.projected, result.skipped) == (1, 1)
    header = await repository.get_bom_header_by_key(TENANT, "EBOM", "ebom-pump")
    assert await repository.get_bom_line_by_key(TENANT, header["id"], "ln-31") is None
    assert "never projected" in (await _row(inbox, "X2"))["last_error"]


async def test_bom_revision_without_a_root_item_is_skipped(stack) -> None:
    projector, inbox, _ = stack
    await inbox.record(
        TENANT,
        _event(
            "BR1", "BomRevisionCreated", _bom_revision(root_item=None), object_type="bom_revision"
        ),
    )
    assert (await projector.run_once()).skipped == 1
    assert "no root item" in (await _row(inbox, "BR1"))["last_error"]


@pytest.mark.parametrize(
    ("event_type", "reason"),
    [
        ("BomBaselineCreated", "no baselines"),
        ("BomBaselineFrozen", "no baselines"),
        ("BomTransformed", "its own EBOM->MBOM transformation"),
        ("BomValidationCompleted", "its own BOM quality checks"),
        ("BomCompared", "computes BOM comparisons itself"),
        ("BomRollupCompleted", "computes roll-ups itself"),
        ("BomBulkCompleted", "bulk-operation summary"),
    ],
)
async def test_derived_and_baseline_events_are_explicitly_not_applicable(
    stack, event_type: str, reason: str
) -> None:
    projector, inbox, _ = stack
    await inbox.record(TENANT, _event("N1", event_type, {"id": 1}, object_type="bom_baseline"))
    result = await projector.run_once()
    assert (result.skipped, result.failed, result.retried) == (1, 0, 0)
    row = await _row(inbox, "N1")
    assert row["status"] == "skipped"
    assert row["last_error"].startswith("not applicable:")
    assert reason in row["last_error"]
