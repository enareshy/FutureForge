"""Sync projector: change management (graph) and quality issues (PR 4)."""

from __future__ import annotations

from typing import Any

import pytest

from ai_api.application.services.audit_service import AuditService
from ai_api.application.services.governance_service import GovernanceService
from ai_api.application.services.graph_service import GraphService
from ai_api.application.services.manufacturing_service import ManufacturingService
from ai_api.application.services.product_service import ProductService
from ai_api.application.services.quality_service import QualityService
from ai_api.application.services.sync_projector import SyncProjector
from ai_api.domain.quality import normalise_issue_key
from ai_api.domain.sync_projection import (
    Unprojectable,
    change_affected_fields,
    change_order_fields,
    change_request_fields,
    quality_issue_fields,
)
from ai_api.infrastructure.repositories import InMemoryAiRepository
from ai_api.infrastructure.sync import InMemorySyncInbox
from ai_api.security.access_control import AccessControl

TENANT = 7
HOUSING = {"item_number": "housing", "item_type": "PART"}
ASM = {"item_number": "pump-asm", "item_type": "ASSEMBLY"}


def _order(**overrides: Any) -> dict[str, Any]:
    snapshot = {
        "id": 3,
        "order_ref": "ECO-3",
        "order_number": "ECO-100",
        "title": "Replace housing",
        "description": "New casting",
        "status": "APPROVED",
        "request_number": "ECR-7",
        "effective_strategy": "DATE",
        "released_at": None,
    }
    snapshot.update(overrides)
    return snapshot


def _request(**overrides: Any) -> dict[str, Any]:
    snapshot = {
        "id": 2,
        "request_ref": "REQ-2",
        "request_number": "ECR-7",
        "title": "Housing cracks",
        "description": "",
        "category": "DESIGN",
        "priority": "HIGH",
        "status": "SUBMITTED",
        "reason": "field failures",
    }
    snapshot.update(overrides)
    return snapshot


def _affected(**overrides: Any) -> dict[str, Any]:
    snapshot = {
        "removed": False,
        "order_number": "ECO-100",
        "order_ref": "ECO-3",
        "order_status": "DRAFT",
        "object_type": "part",
        "object_id": "HOUSING",
        "object_label": "Housing",
        "disposition": "NEW_REVISION",
        "target": {"kind": "item", **HOUSING},
    }
    snapshot.update(overrides)
    return snapshot


def _issue(**overrides: Any) -> dict[str, Any]:
    snapshot = {
        "id": 4,
        "issue_ref": "QI-4",
        "code": "NCR-001",
        "title": "Cracked housing",
        "description": "Crack at the flange",
        "issue_type": "NONCONFORMANCE",
        "severity": "HIGH",
        "status": "OPEN",
        "disposition": "",
        "detected_at": "2026-11-20 09:30:00",
        "product_item": ASM,
        "component_item": HOUSING,
    }
    snapshot.update(overrides)
    return snapshot


def _event(ref: str, event_type: str, snapshot: dict | None, module: str, obj: str) -> dict:
    return {
        "event_ref": ref,
        "event_type": event_type,
        "event_version": 1,
        "source_module": module,
        "object_type": obj,
        "object_id": ref,
        "payload": {},
        "snapshot": snapshot,
    }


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
    manufacturing = ManufacturingService(
        repository=repository,
        products=products,
        audit=audit,
        access=AccessControl(),
        governance=governance,
        graph=graph,
        events=None,
    )
    quality = QualityService(
        repository=repository,
        products=products,
        manufacturing=manufacturing,
        audit=audit,
        access=AccessControl(),
        governance=governance,
        graph=graph,
        events=None,
    )
    projector = SyncProjector(
        inbox, products, repository, max_attempts=3, graph=graph, quality=quality
    )
    return projector, inbox, repository


async def _seed_items(inbox: InMemorySyncInbox, *specs: dict[str, str]) -> None:
    for index, spec in enumerate(specs, start=1):
        snapshot = {
            "id": index,
            "item_ref": f"ITM-{index}",
            "item_number": spec["item_number"],
            "name": spec["item_number"],
            "item_type": spec["item_type"],
            "status": "RELEASED",
        }
        event = _event(f"ITEM-{index}", "PdmItemCreated", snapshot, "pdm", "pdm_item")
        await inbox.record(TENANT, event)


async def _row(inbox: InMemorySyncInbox, ref: str) -> dict[str, Any]:
    row = await inbox.get(TENANT, ref)
    assert row is not None
    return row


async def _edges(repository: InMemoryAiRepository, source_id: int) -> list[dict[str, Any]]:
    edges, _ = await repository.list_graph_relationships(
        TENANT,
        entity_ids=[source_id],
        relationship_types=["affects"],
        direction="outgoing",
        include_inactive=True,
        limit=100,
        offset=0,
    )
    return edges


# --- pure mapping ---------------------------------------------------------


def test_change_order_and_request_map_to_graph_entities() -> None:
    order = change_order_fields(_order())
    assert (order["entity_type"], order["stable_key"]) == ("engineering_change", "ECO-100")
    assert order["lifecycle_status"] == "active"
    assert order["properties"]["status"] == "APPROVED"
    assert order["properties"]["request_number"] == "ECR-7"
    request = change_request_fields(_request())
    assert (request["entity_type"], request["stable_key"]) == ("change_request", "ECR-7")
    assert request["properties"]["priority"] == "HIGH"


@pytest.mark.parametrize("status", ["REJECTED", "WITHDRAWN", "CANCELLED"])
def test_terminated_changes_are_inactive_but_keep_their_status(status: str) -> None:
    fields = change_order_fields(_order(status=status))
    assert fields["lifecycle_status"] == "inactive"
    assert fields["properties"]["status"] == status


def test_change_without_a_number_is_unprojectable() -> None:
    with pytest.raises(Unprojectable, match="no order_number"):
        change_order_fields(_order(order_number=""))
    with pytest.raises(Unprojectable, match="no request_number"):
        change_request_fields(_request(request_number=""))


def test_affected_item_resolves_item_and_bom_targets() -> None:
    item = change_affected_fields(_affected())
    assert item["target"] == ("item", "part", "housing")
    assert item["properties"]["disposition"] == "NEW_REVISION"
    bom = change_affected_fields(
        _affected(target={"kind": "bom", "bom_number": "EBOM-PUMP", "bom_type": "EBOM"})
    )
    assert bom["target"] == ("bom", "EBOM", "EBOM-PUMP")
    assert change_affected_fields(_affected(removed=True))["removed"] is True


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"target": None, "object_id": "9999"}, r"not a PDM item or BOM \(9999\)"),
        ({"order_number": ""}, "no order_number"),
        ({"target": {"kind": "bom", "bom_number": "X", "bom_type": "WEIRD"}}, "incomplete"),
        ({"target": {"kind": "item", "item_number": "d", "item_type": "DOCUMENT"}}, "document"),
    ],
)
def test_unresolvable_affected_items_are_unprojectable(overrides: dict, message: str) -> None:
    with pytest.raises(Unprojectable, match=message):
        change_affected_fields(_affected(**overrides))


def test_quality_issue_maps_enums_and_defaults() -> None:
    mapped = quality_issue_fields(_issue())
    assert mapped["issue"]["issue_key"] == "NCR-001"
    assert mapped["issue"]["issue_type"] == "nonconformance"
    assert mapped["issue"]["severity"] == "high"
    assert mapped["issue"]["status"] == "open"
    assert mapped["issue"]["disposition"] == "none"  # '' in the enterprise
    assert mapped["issue"]["detected_at"].isoformat() == "2026-11-20T09:30:00+00:00"
    assert mapped["product"] == ("assembly", "pump-asm")
    assert mapped["component"] == ("part", "housing")
    bare = quality_issue_fields(_issue(product_item=None, component_item=None))
    assert (bare["product"], bare["component"]) == (None, None)


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"severity": "EXTREME"}, "unsupported quality severity extreme"),
        ({"status": "REOPENED"}, "unsupported quality status reopened"),
        ({"issue_type": "WIDGET"}, "unsupported quality issue_type widget"),
        ({"code": ""}, "no code"),
    ],
)
def test_unsupported_quality_values_are_unprojectable(overrides: dict, message: str) -> None:
    with pytest.raises(Unprojectable, match=message):
        quality_issue_fields(_issue(**overrides))


# --- projection: change management ------------------------------------------------


async def test_change_order_and_request_become_graph_entities(stack) -> None:
    projector, inbox, repository = stack
    await inbox.record(
        TENANT, _event("O1", "ChangeOrderCreated", _order(), "change", "change_order")
    )
    await inbox.record(
        TENANT, _event("R1", "ChangeRequestSubmitted", _request(), "change", "change_request")
    )
    result = await projector.run_once()
    assert (result.projected, result.skipped, result.failed) == (2, 0, 0)
    order = await repository.get_graph_entity_by_key(TENANT, "engineering_change", "eco-100")
    request = await repository.get_graph_entity_by_key(TENANT, "change_request", "ecr-7")
    assert order["name"] == "Replace housing"
    assert order["source_system"] == "helix-enterprise"
    assert order["properties"]["status"] == "APPROVED"
    assert request["properties"]["category"] == "DESIGN"


async def test_change_status_update_upserts_one_entity_and_deactivates_when_cancelled(
    stack,
) -> None:
    projector, inbox, repository = stack
    await inbox.record(
        TENANT, _event("O1", "ChangeOrderCreated", _order(), "change", "change_order")
    )
    cancelled = _order(status="CANCELLED")
    await inbox.record(
        TENANT, _event("O2", "ChangeOrderCancelled", cancelled, "change", "change_order")
    )
    await projector.run_once()
    entities, total = await repository.list_graph_entities(
        TENANT,
        entity_types=["engineering_change"],
        query=None,
        lifecycle_status=None,
        source_system=None,
        limit=50,
        offset=0,
    )
    assert total == 1
    assert entities[0]["lifecycle_status"] == "inactive"
    assert entities[0]["properties"]["status"] == "CANCELLED"


async def test_affected_item_links_the_order_to_the_item(stack) -> None:
    projector, inbox, repository = stack
    await _seed_items(inbox, HOUSING)
    await inbox.record(
        TENANT, _event("O1", "ChangeOrderCreated", _order(), "change", "change_order")
    )
    await inbox.record(
        TENANT,
        _event("A1", "ChangeAffectedItemAdded", _affected(), "change", "change_order"),
    )
    result = await projector.run_once()
    assert (result.projected, result.skipped, result.failed) == (3, 0, 0)

    order = await repository.get_graph_entity_by_key(TENANT, "engineering_change", "eco-100")
    item = await repository.get_product_item_by_key(TENANT, "part", "HOUSING")
    edges = await _edges(repository, order["id"])
    assert [(e["relationship_type"], e["target_entity_id"]) for e in edges] == [
        ("affects", item["graph_entity_id"])
    ]
    assert edges[0]["properties"]["disposition"] == "NEW_REVISION"


async def test_re_adding_an_affected_item_keeps_a_single_edge(stack) -> None:
    projector, inbox, repository = stack
    await _seed_items(inbox, HOUSING)
    await inbox.record(
        TENANT, _event("O1", "ChangeOrderCreated", _order(), "change", "change_order")
    )
    for ref, disposition in (("A1", "NEW_REVISION"), ("A2", "OBSOLETE")):
        snapshot = _affected(disposition=disposition)
        await inbox.record(
            TENANT, _event(ref, "ChangeAffectedItemAdded", snapshot, "change", "change_order")
        )
    await projector.run_once()
    order = await repository.get_graph_entity_by_key(TENANT, "engineering_change", "eco-100")
    edges = await _edges(repository, order["id"])
    assert len(edges) == 1
    assert edges[0]["properties"]["disposition"] == "OBSOLETE"


async def test_affected_item_waits_for_its_order_and_item(stack) -> None:
    projector, inbox, repository = stack
    projector._max_attempts = 10  # this scenario deliberately takes several passes to converge
    await inbox.record(
        TENANT, _event("A1", "ChangeAffectedItemAdded", _affected(), "change", "change_order")
    )
    first = await projector.run_once()
    assert first.retried == 1
    assert "change order ECO-100 is not projected yet" in (await _row(inbox, "A1"))["last_error"]

    await inbox.record(
        TENANT, _event("O1", "ChangeOrderCreated", _order(), "change", "change_order")
    )
    await projector.run_once()  # the order is projected after A1 in this pass, so A1 waits again
    await projector.run_once()  # now the order exists; the affected item still waits for the part
    assert "item HOUSING is not projected yet" in (await _row(inbox, "A1"))["last_error"]
    await _seed_items(inbox, HOUSING)
    await projector.run_once()
    await projector.run_once()
    assert (await _row(inbox, "A1"))["status"] == "projected"


async def test_affected_bom_links_to_the_bom_entity(stack) -> None:
    projector, inbox, repository = stack
    bom = {
        "id": 5,
        "bom_ref": "BOM-5",
        "bom_number": "EBOM-PUMP",
        "name": "Pump",
        "bom_type": "EBOM",
        "status": "RELEASED",
    }
    await inbox.record(TENANT, _event("B1", "BomCreated", bom, "bom", "bom"))
    await inbox.record(
        TENANT, _event("O1", "ChangeOrderCreated", _order(), "change", "change_order")
    )
    target = {"kind": "bom", "bom_number": "EBOM-PUMP", "bom_type": "EBOM"}
    snapshot = _affected(object_type="bom", object_id="EBOM-PUMP", target=target)
    await inbox.record(
        TENANT, _event("A1", "ChangeAffectedItemAdded", snapshot, "change", "change_order")
    )
    await projector.run_once()
    order = await repository.get_graph_entity_by_key(TENANT, "engineering_change", "eco-100")
    header = await repository.get_bom_header_by_key(TENANT, "EBOM", "ebom-pump")
    edges = await _edges(repository, order["id"])
    assert [e["target_entity_id"] for e in edges] == [header["graph_entity_id"]]


async def test_affected_object_that_is_not_a_pdm_item_is_skipped_with_a_reason(stack) -> None:
    projector, inbox, _ = stack
    snapshot = _affected(target=None, object_id="NOT-A-PART")
    await inbox.record(
        TENANT, _event("A1", "ChangeAffectedItemAdded", snapshot, "change", "change_order")
    )
    assert (await projector.run_once()).skipped == 1
    assert "not a PDM item or BOM (NOT-A-PART)" in (await _row(inbox, "A1"))["last_error"]


async def test_removed_affected_item_deletes_only_that_edge(stack) -> None:
    projector, inbox, repository = stack
    await _seed_items(inbox, HOUSING, ASM)
    await inbox.record(
        TENANT, _event("O1", "ChangeOrderCreated", _order(), "change", "change_order")
    )
    asm = _affected(object_id="PUMP-ASM", target={"kind": "item", **ASM})
    for ref, snapshot in (("A1", _affected()), ("A2", asm)):
        await inbox.record(
            TENANT, _event(ref, "ChangeAffectedItemAdded", snapshot, "change", "change_order")
        )
    await projector.run_once()
    order = await repository.get_graph_entity_by_key(TENANT, "engineering_change", "eco-100")
    assert len(await _edges(repository, order["id"])) == 2

    await inbox.record(
        TENANT,
        _event(
            "X1", "ChangeAffectedItemRemoved", _affected(removed=True), "change", "change_order"
        ),
    )
    await projector.run_once()
    remaining = await _edges(repository, order["id"])
    asm_item = await repository.get_product_item_by_key(TENANT, "assembly", "PUMP-ASM")
    assert [e["target_entity_id"] for e in remaining if e["lifecycle_status"] == "active"] == [
        asm_item["graph_entity_id"]
    ]

    again = _event(
        "X2", "ChangeAffectedItemRemoved", _affected(removed=True), "change", "change_order"
    )
    await inbox.record(TENANT, again)
    await projector.run_once()
    assert "never projected" in (await _row(inbox, "X2"))["last_error"]


# --- projection: quality issues ---------------------------------------------------


async def test_quality_issue_is_projected_with_its_product_and_component(stack) -> None:
    projector, inbox, repository = stack
    await _seed_items(inbox, ASM, HOUSING)
    await inbox.record(
        TENANT, _event("Q1", "QualityIssueCreated", _issue(), "manufacturing-quality", "issue")
    )
    result = await projector.run_once()
    assert (result.projected, result.skipped, result.failed) == (3, 0, 0)
    issue = await repository.get_quality_issue_by_key(TENANT, normalise_issue_key("NCR-001"))
    asm = await repository.get_product_item_by_key(TENANT, "assembly", "PUMP-ASM")
    housing = await repository.get_product_item_by_key(TENANT, "part", "HOUSING")
    assert issue["severity"] == "high"
    assert issue["status"] == "open"
    assert issue["product_item_id"] == asm["id"]
    assert issue["component_item_id"] == housing["id"]
    assert issue["source_system"] == "helix-enterprise"
    assert issue["graph_entity_id"] is not None


async def test_quality_issue_status_change_updates_the_same_issue(stack) -> None:
    projector, inbox, repository = stack
    await _seed_items(inbox, ASM, HOUSING)
    await inbox.record(
        TENANT, _event("Q1", "QualityIssueCreated", _issue(), "manufacturing-quality", "issue")
    )
    await projector.run_once()
    update = _issue(status="INVESTIGATING", disposition="REWORK")
    await inbox.record(
        TENANT,
        _event("Q2", "QualityIssueStatusChanged", update, "manufacturing-quality", "issue"),
    )
    await projector.run_once()
    issues, total = await repository.list_quality_issues(
        TENANT,
        status=None,
        severity=None,
        issue_type=None,
        component_item_id=None,
        product_item_id=None,
        supplier_ref=None,
        plant_id=None,
        operation_id=None,
        query=None,
        limit=50,
        offset=0,
    )
    assert total == 1
    assert (issues[0]["status"], issues[0]["disposition"]) == ("investigating", "rework")


async def test_quality_issue_waits_for_its_product_item(stack) -> None:
    projector, inbox, repository = stack
    await inbox.record(
        TENANT, _event("Q1", "QualityIssueCreated", _issue(), "manufacturing-quality", "issue")
    )
    first = await projector.run_once()
    assert first.retried == 1
    assert "not projected yet" in (await _row(inbox, "Q1"))["last_error"]
    await _seed_items(inbox, ASM, HOUSING)
    await projector.run_once()
    await projector.run_once()
    assert (await _row(inbox, "Q1"))["status"] == "projected"


async def test_quality_issue_without_item_references_is_projected(stack) -> None:
    projector, inbox, repository = stack
    snapshot = _issue(product_item=None, component_item=None)
    await inbox.record(
        TENANT, _event("Q1", "QualityIssueCreated", snapshot, "manufacturing-quality", "issue")
    )
    assert (await projector.run_once()).projected == 1
    issue = await repository.get_quality_issue_by_key(TENANT, normalise_issue_key("NCR-001"))
    assert (issue.get("product_item_id"), issue.get("component_item_id")) == (None, None)


async def test_quality_issue_with_an_unsupported_value_is_skipped(stack) -> None:
    projector, inbox, _ = stack
    await inbox.record(
        TENANT,
        _event(
            "Q1",
            "QualityIssueCreated",
            _issue(severity="EXTREME"),
            "manufacturing-quality",
            "issue",
        ),
    )
    assert (await projector.run_once()).skipped == 1
    assert "unsupported quality severity extreme" in (await _row(inbox, "Q1"))["last_error"]


async def test_corrective_actions_and_inspections_are_not_projected_yet(stack) -> None:
    projector, inbox, _ = stack
    for ref, event_type in (("C1", "CorrectiveActionChanged"), ("I1", "QualityInspectionRecorded")):
        await inbox.record(
            TENANT, _event(ref, event_type, {"id": 1}, "manufacturing-quality", "action")
        )
    result = await projector.run_once()
    assert (result.skipped, result.failed) == (2, 0)
    assert "not projected yet" in (await _row(inbox, "C1"))["last_error"]
