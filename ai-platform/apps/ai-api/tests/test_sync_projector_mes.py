"""Sync projector: MES core (factory nodes, resources, process plans, work orders)."""

from __future__ import annotations

from typing import Any

import pytest

from ai_api.application.services.audit_service import AuditService
from ai_api.application.services.governance_service import GovernanceService
from ai_api.application.services.graph_service import GraphService
from ai_api.application.services.product_service import ProductService
from ai_api.application.services.sync_projector import SyncProjector
from ai_api.domain.graph import ENTITY_TYPE_BY_CODE, RELATIONSHIP_TYPE_BY_CODE
from ai_api.domain.sync_projection import (
    MES_DELETED_EVENTS,
    PROJECTED_EVENTS,
    Unprojectable,
    access_owner,
    mes_agreement_fields,
    mes_deleted_ref,
    mes_dispatch_fields,
    mes_execution_fields,
    mes_lot_fields,
    mes_node_fields,
    mes_order_fields,
    mes_plan_fields,
    mes_resource_fields,
    mes_serial_fields,
    mes_service_fields,
    mes_sourcing_fields,
    mes_vendor_fields,
)
from ai_api.infrastructure.repositories import InMemoryAiRepository
from ai_api.infrastructure.sync import InMemorySyncInbox
from ai_api.security.access_control import AccessControl

TENANT = 7


def _node(
    code: str = "PLANT", node_type: str = "SITE", parent: str | None = None, **kw: Any
) -> dict:
    snapshot = {
        "id": 1,
        "organization_id": 11,
        "code": code,
        "name": f"{code} name",
        "description": "",
        "node_type": node_type,
        "status": "ACTIVE",
        "time_zone": "Asia/Kolkata",
        "parent_code": parent,
    }
    snapshot.update(kw)
    return snapshot


def _resource(code: str = "CNC-1", node: str | None = "C1", **kw: Any) -> dict:
    snapshot = {
        "id": 5,
        "organization_id": 11,
        "code": code,
        "name": "CNC 1",
        "description": "",
        "resource_type": "MACHINE",
        "status": "ACTIVE",
        "manufacturer": "Okuma",
        "model": "LB3000",
        "serial_number": "SN1",
        "capacity_per_hour": 12,
        "skills": [],
        "node_code": node,
    }
    snapshot.update(kw)
    return snapshot


def _bom(number: str, bom_type: str, bom_id: int) -> dict:
    return {
        "id": bom_id,
        "bom_ref": f"B-{bom_id}",
        "bom_number": number,
        "name": number,
        "bom_type": bom_type,
        "status": "RELEASED",
    }


def _plan(**kw: Any) -> dict:
    snapshot = {
        "id": 9,
        "organization_id": 11,
        "code": "PP-1",
        "revision": 2,
        "name": "Housing",
        "description": "",
        "status": "RELEASED",
        "mbom": {
            "bom_number": "MB-1",
            "bom_type": "MBOM",
            "revision_number": "A",
            "status": "RELEASED",
        },
        "bop": {"bom_number": "BOP-1", "bom_type": "BOP"},
        "work_centres": ["C1", "L1"],
        "resources": ["CNC-1"],
        "operations": [{"sequence": 10, "code": "OP10", "name": "Turn", "work_centre": "C1"}],
        "operations_truncated": False,
        "released_at": "2027-03-01T10:00:00Z",
    }
    snapshot.update(kw)
    return snapshot


def _order(**kw: Any) -> dict:
    snapshot = {
        "id": 21,
        "organization_id": 11,
        "number": "WO-000021",
        "name": "Lot A",
        "description": "",
        "reference": "SO-77",
        "status": "RELEASED",
        "quantity": 10,
        "uom": "EA",
        "priority": 2,
        "due_date": "2027-03-15",
        "plan": {"code": "PP-1", "revision": 2},
        "planned_minutes": 90,
        "operations": [],
        "operations_truncated": False,
        "resources": ["CNC-1"],
    }
    snapshot.update(kw)
    return snapshot


def _event(
    ref: str, event_type: str, snapshot: dict | None, object_type: str, object_id: Any
) -> dict:
    return {
        "event_ref": ref,
        "event_type": event_type,
        "event_version": 1,
        "source_module": "mes_core",
        "object_type": object_type,
        "object_id": str(object_id),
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
    projector = SyncProjector(inbox, products, repository, max_attempts=3, graph=graph)
    return projector, inbox, repository


async def _put(
    inbox: InMemorySyncInbox, ref: str, event_type: str, snapshot: dict, object_type: str
) -> None:
    await inbox.record(TENANT, _event(ref, event_type, snapshot, object_type, snapshot["id"]))


async def _entity(repository: InMemoryAiRepository, entity_type: str, key: str) -> dict[str, Any]:
    row = await repository.get_graph_entity_by_key(TENANT, entity_type, key.lower())
    assert row is not None, f"{entity_type} {key} was not projected"
    return row


async def _targets(
    repository: InMemoryAiRepository, source_id: int, relationship_type: str
) -> set[int]:
    edges, _ = await repository.list_graph_relationships(
        TENANT,
        entity_ids=[source_id],
        relationship_types=[relationship_type],
        direction="outgoing",
        include_inactive=True,
        limit=100,
        offset=0,
    )
    return {int(e["target_entity_id"]) for e in edges}


async def _seed_factory(inbox: InMemorySyncInbox) -> None:
    await _put(
        inbox, "N1", "MesFactoryNodeCreated", _node("PLANT", "SITE", id=1), "mes_factory_node"
    )
    await _put(
        inbox,
        "N2",
        "MesFactoryNodeCreated",
        _node("HALL", "AREA", "PLANT", id=2),
        "mes_factory_node",
    )
    await _put(
        inbox, "N3", "MesFactoryNodeCreated", _node("L1", "LINE", "HALL", id=3), "mes_factory_node"
    )
    await _put(
        inbox, "N4", "MesFactoryNodeCreated", _node("C1", "CELL", "L1", id=4), "mes_factory_node"
    )
    await _put(inbox, "R1", "MesResourceCreated", _resource(), "mes_resource")


async def _seed_boms(inbox: InMemorySyncInbox) -> None:
    await inbox.record(TENANT, _event("B1", "BomCreated", _bom("MB-1", "MBOM", 31), "bom", 31))
    await inbox.record(TENANT, _event("B2", "BomCreated", _bom("BOP-1", "BOP", 32), "bom", 32))


# --- the catalog and the pure mapping ---------------------------------------------------


def test_the_graph_catalog_knows_the_mes_types_and_where_edges_may_go() -> None:
    for code in ("mes_factory_node", "mes_resource", "mes_process_plan", "mes_work_order"):
        assert code in ENTITY_TYPE_BY_CODE
    contains = RELATIONSHIP_TYPE_BY_CODE["mes_contains"]
    assert (contains.source_types, contains.target_types) == (
        ("mes_factory_node",),
        ("mes_factory_node",),
    )
    assert RELATIONSHIP_TYPE_BY_CODE["mes_builds"].target_types == ("mbom",)
    assert RELATIONSHIP_TYPE_BY_CODE["mes_follows_bop"].target_types == (
        "ebom",
    )  # a BOP is held as an ebom
    assert RELATIONSHIP_TYPE_BY_CODE["mes_executes"].source_types == ("mes_work_order",)


def test_every_mes_event_the_enterprise_sends_is_projected() -> None:
    for event in (
        "MesFactoryNodeCreated",
        "MesFactoryNodeUpdated",
        "MesResourceCreated",
        "MesResourceStatusChanged",
        "MesProcessPlanReleased",
        "MesProcessPlanRevised",
        "MesOperationChanged",
        "MesWorkOrderReleased",
        "MesWorkOrderCancelled",
        "MesWorkOrderStarted",
        "MesWorkOrderCompleted",
        "MesOperationCompleted",
        "MesOperationScheduled",
        "MesOperationUnscheduled",
        *MES_DELETED_EVENTS,
    ):
        assert event in PROJECTED_EVENTS, event


def test_nodes_and_resources_map_to_entities_with_their_status_kept() -> None:
    node = mes_node_fields(_node("C1", "CELL", "L1"))
    assert (node["entity"]["entity_type"], node["entity"]["stable_key"], node["parent"]) == (
        "mes_factory_node",
        "C1",
        "L1",
    )
    assert node["entity"]["lifecycle_status"] == "active"
    assert mes_node_fields(_node(status="INACTIVE"))["entity"]["lifecycle_status"] == "inactive"
    res = mes_resource_fields(_resource())
    assert res["node"] == "C1" and res["entity"]["properties"]["manufacturer"] == "Okuma"
    cases = {
        "ACTIVE": "active",
        "MAINTENANCE": "inactive",
        "OUT_OF_SERVICE": "inactive",
        "RETIRED": "archived",
    }
    for status, lifecycle in cases.items():
        mapped = mes_resource_fields(_resource(status=status))["entity"]
        assert mapped["lifecycle_status"] == lifecycle
        assert mapped["properties"]["status"] == status


def test_plans_are_keyed_by_code_and_revision_and_name_what_they_point_at() -> None:
    mapped = mes_plan_fields(_plan())
    assert mapped["entity"]["stable_key"] == "PP-1@2"
    assert mapped["entity"]["name"] == "Housing (rev 2)"
    assert mapped["mbom"] == ("MBOM", "MB-1") and mapped["bop"] == ("BOP", "BOP-1")
    assert mapped["work_centres"] == ["C1", "L1"] and mapped["resources"] == ["CNC-1"]
    assert {
        s: mes_plan_fields(_plan(status=s))["entity"]["lifecycle_status"]
        for s in ("DRAFT", "SUPERSEDED", "OBSOLETE")
    } == {
        "DRAFT": "draft",
        "SUPERSEDED": "obsolete",
        "OBSOLETE": "obsolete",
    }
    bare = mes_plan_fields(_plan(mbom=None, bop=None, work_centres=[], resources=[]))
    assert (bare["mbom"], bare["bop"]) == (None, None)


def test_work_orders_name_the_plan_revision_they_execute() -> None:
    mapped = mes_order_fields(_order())
    assert mapped["entity"]["stable_key"] == "WO-000021"
    assert mapped["plan"] == "PP-1@2" and mapped["resources"] == ["CNC-1"]
    assert mapped["entity"]["lifecycle_status"] == "released"
    assert mes_order_fields(_order(status="CANCELLED"))["entity"]["lifecycle_status"] == "inactive"
    assert mes_order_fields(_order(status="IN_PROGRESS"))["entity"]["lifecycle_status"] == "active"


@pytest.mark.parametrize(
    ("builder", "snapshot", "message"),
    [
        (mes_node_fields, _node(code=""), "no identifier"),
        (mes_node_fields, _node(status="GONE"), "unsupported mes_factory_node status GONE"),
        (mes_resource_fields, _resource(status=""), "unsupported mes_resource status"),
        (mes_plan_fields, _plan(revision=None), "no revision"),
        (mes_plan_fields, _plan(mbom={"bom_number": "X", "bom_type": "EBOM"}), "builds an MBOM"),
        (
            mes_plan_fields,
            _plan(bop={"bom_number": "X", "bom_type": "WEIRD"}),
            "unsupported BOM type",
        ),
        (mes_order_fields, _order(number=""), "no identifier"),
        (mes_order_fields, _order(status="LOST"), "unsupported mes_work_order status"),
    ],
)
def test_unmappable_snapshots_are_unprojectable(builder: Any, snapshot: dict, message: str) -> None:
    with pytest.raises(Unprojectable, match=message):
        builder(snapshot)


def test_deletions_name_the_record_and_the_owner_comes_from_the_snapshot() -> None:
    assert mes_deleted_ref("MesFactoryNodeDeleted", {"deleted": True, "code": "C1"}) == (
        "mes_factory_node",
        "C1",
    )
    assert mes_deleted_ref(
        "MesProcessPlanDeleted", {"deleted": True, "code": "PP-1", "revision": 3}
    ) == ("mes_process_plan", "PP-1@3")
    assert mes_deleted_ref("MesWorkOrderDeleted", {"deleted": True, "number": "WO-1"}) == (
        "mes_work_order",
        "WO-1",
    )
    with pytest.raises(Unprojectable, match="no deletion snapshot"):
        mes_deleted_ref("MesResourceDeleted", {"code": "X"})
    assert access_owner("MesWorkOrderReleased", _order()) == ("mes_work_order", "21", 11)
    assert access_owner("MesProcessPlanUpdated", _plan()) == ("mes_process_plan", "9", 11)
    assert access_owner("MesFactoryNodeCreated", _node()) == ("mes_factory_node", "1", 11)
    assert access_owner("MesResourceCreated", _resource()) == ("mes_resource", "5", 11)


# --- projection -------------------------------------------------------------------------


async def test_the_factory_becomes_a_graph_with_parent_and_location_edges(stack) -> None:
    projector, inbox, repository = stack
    await _seed_factory(inbox)
    result = await projector.run_once()
    assert (result.projected, result.skipped, result.failed, result.retried) == (5, 0, 0, 0)
    site, hall = (
        await _entity(repository, "mes_factory_node", "PLANT"),
        await _entity(repository, "mes_factory_node", "HALL"),
    )
    cell, machine = (
        await _entity(repository, "mes_factory_node", "C1"),
        await _entity(repository, "mes_resource", "CNC-1"),
    )
    assert await _targets(repository, int(site["id"]), "mes_contains") == {int(hall["id"])}
    assert await _targets(repository, int(machine["id"]), "mes_located_at") == {int(cell["id"])}
    assert machine["properties"]["status"] == "ACTIVE" and machine["external_id"] == "5"
    assert site["source_system"] == "helix-enterprise"


async def test_a_plan_links_to_its_mbom_bop_work_centres_and_resources(stack) -> None:
    projector, inbox, repository = stack
    await _seed_factory(inbox)
    await _put(
        inbox, "N5", "MesFactoryNodeCreated", _node("L1b", "LINE", "HALL", id=6), "mes_factory_node"
    )
    await _seed_boms(inbox)
    await _put(
        inbox, "P1", "MesProcessPlanReleased", _plan(work_centres=["C1", "L1"]), "mes_process_plan"
    )
    result = await projector.run_once()
    assert (result.projected, result.skipped, result.failed) == (9, 0, 0), result.errors
    plan = await _entity(repository, "mes_process_plan", "PP-1@2")
    assert (
        plan["lifecycle_status"] == "released"
        and plan["properties"]["mbom"]["bom_number"] == "MB-1"
    )
    mbom = await repository.get_bom_header_by_key(TENANT, "MBOM", "mb-1")
    bop = await repository.get_bom_header_by_key(TENANT, "BOP", "bop-1")
    assert await _targets(repository, int(plan["id"]), "mes_builds") == {
        int(mbom["graph_entity_id"])
    }
    assert await _targets(repository, int(plan["id"]), "mes_follows_bop") == {
        int(bop["graph_entity_id"])
    }
    c1, l1 = (
        await _entity(repository, "mes_factory_node", "C1"),
        await _entity(repository, "mes_factory_node", "L1"),
    )
    assert await _targets(repository, int(plan["id"]), "mes_performed_at") == {
        int(c1["id"]),
        int(l1["id"]),
    }
    machine = await _entity(repository, "mes_resource", "CNC-1")
    assert await _targets(repository, int(plan["id"]), "mes_requires_resource") == {
        int(machine["id"])
    }


async def test_a_work_order_executes_its_plan_and_books_resources(stack) -> None:
    projector, inbox, repository = stack
    await _seed_factory(inbox)
    await _seed_boms(inbox)
    await _put(inbox, "P1", "MesProcessPlanReleased", _plan(), "mes_process_plan")
    await _put(inbox, "W1", "MesWorkOrderReleased", _order(), "mes_work_order")
    result = await projector.run_once()
    assert (result.failed, result.retried) == (0, 0), result.errors
    order = await _entity(repository, "mes_work_order", "WO-000021")
    plan = await _entity(repository, "mes_process_plan", "PP-1@2")
    machine = await _entity(repository, "mes_resource", "CNC-1")
    assert await _targets(repository, int(order["id"]), "mes_executes") == {int(plan["id"])}
    assert await _targets(repository, int(order["id"]), "mes_books") == {int(machine["id"])}
    assert order["properties"]["quantity"] == 10 and order["properties"]["reference"] == "SO-77"
    assert order["lifecycle_status"] == "released"


async def test_a_record_waits_for_what_it_points_at_and_is_projected_when_it_arrives(stack) -> None:
    projector, inbox, repository = stack
    await _put(inbox, "R1", "MesResourceCreated", _resource(), "mes_resource")
    first = await projector.run_once()
    assert (first.projected, first.retried) == (0, 1)  # the node it stands at has not arrived
    assert (
        await repository.get_graph_entity_by_key(TENANT, "mes_resource", "cnc-1") is None
    )  # nothing half-written
    await _put(
        inbox, "N4", "MesFactoryNodeCreated", _node("C1", "CELL", None, id=4), "mes_factory_node"
    )
    # Rows are applied in inbox order: the waiting resource is tried before the node that
    # arrived after it.
    second = await projector.run_once()
    assert (second.projected, second.retried, second.failed) == (1, 1, 0)
    third = await projector.run_once()
    assert (third.projected, third.retried, third.failed) == (1, 0, 0)
    machine, cell = (
        await _entity(repository, "mes_resource", "CNC-1"),
        await _entity(repository, "mes_factory_node", "C1"),
    )
    assert await _targets(repository, int(machine["id"]), "mes_located_at") == {int(cell["id"])}


async def test_a_changed_snapshot_makes_the_edges_equal_it(stack) -> None:
    projector, inbox, repository = stack
    await _seed_factory(inbox)
    await _seed_boms(inbox)
    await _put(
        inbox, "P1", "MesProcessPlanReleased", _plan(work_centres=["C1", "L1"]), "mes_process_plan"
    )
    await projector.run_once()
    plan = await _entity(repository, "mes_process_plan", "PP-1@2")
    c1, l1 = (
        await _entity(repository, "mes_factory_node", "C1"),
        await _entity(repository, "mes_factory_node", "L1"),
    )
    assert await _targets(repository, int(plan["id"]), "mes_performed_at") == {
        int(c1["id"]),
        int(l1["id"]),
    }
    # An operation moved off the line: the stale edge goes, the kept one stays, nothing is
    # duplicated.
    await _put(
        inbox,
        "P2",
        "MesOperationChanged",
        _plan(work_centres=["C1"], resources=[], bop=None),
        "mes_process_plan",
    )
    again = await projector.run_once()
    assert (again.projected, again.failed) == (1, 0)
    assert await _targets(repository, int(plan["id"]), "mes_performed_at") == {int(c1["id"])}
    assert await _targets(repository, int(plan["id"]), "mes_requires_resource") == set()
    assert await _targets(repository, int(plan["id"]), "mes_follows_bop") == set()
    assert len(await _targets(repository, int(plan["id"]), "mes_builds")) == 1


async def test_moving_a_node_replaces_its_parent_edge(stack) -> None:
    projector, inbox, repository = stack
    await _seed_factory(inbox)
    await _put(
        inbox,
        "N5",
        "MesFactoryNodeCreated",
        _node("HALL2", "AREA", "PLANT", id=7),
        "mes_factory_node",
    )
    await projector.run_once()
    await _put(
        inbox, "N6", "MesFactoryNodeUpdated", _node("L1", "LINE", "HALL2", id=3), "mes_factory_node"
    )
    assert (await projector.run_once()).projected == 1
    hall = await _entity(repository, "mes_factory_node", "HALL")
    hall2 = await _entity(repository, "mes_factory_node", "HALL2")
    line = await _entity(repository, "mes_factory_node", "L1")
    assert await _targets(repository, int(hall2["id"]), "mes_contains") == {int(line["id"])}
    assert await _targets(repository, int(hall["id"]), "mes_contains") == set()


async def test_status_changes_update_the_one_entity(stack) -> None:
    projector, inbox, repository = stack
    await _seed_factory(inbox)
    await projector.run_once()
    await _put(
        inbox, "R2", "MesResourceStatusChanged", _resource(status="MAINTENANCE"), "mes_resource"
    )
    await projector.run_once()
    machine = await _entity(repository, "mes_resource", "CNC-1")
    assert (machine["lifecycle_status"], machine["properties"]["status"]) == (
        "inactive",
        "MAINTENANCE",
    )
    entities, total = await repository.list_graph_entities(
        TENANT,
        entity_types=["mes_resource"],
        query=None,
        lifecycle_status=None,
        source_system=None,
        limit=50,
        offset=0,
    )
    assert total == 1 and entities[0]["id"] == machine["id"]


async def test_a_deleted_record_is_archived_not_forgotten(stack) -> None:
    projector, inbox, repository = stack
    await _seed_factory(inbox)
    await projector.run_once()
    await _put(
        inbox,
        "D1",
        "MesResourceDeleted",
        {"deleted": True, "id": 5, "code": "CNC-1"},
        "mes_resource",
    )
    ghost = {"deleted": True, "id": 99, "code": "NEVER"}
    await inbox.record(TENANT, _event("D2", "MesResourceDeleted", ghost, "mes_resource", 99))
    result = await projector.run_once()
    assert (result.projected, result.skipped) == (1, 1)
    machine = await _entity(repository, "mes_resource", "CNC-1")
    assert machine["lifecycle_status"] == "archived"
    skipped = await inbox.get(TENANT, "D2")
    assert skipped is not None and skipped["status"] == "skipped"
    assert "never projected" in str(skipped["last_error"])


async def test_the_owning_department_is_recorded_so_scope_can_be_applied(stack) -> None:
    projector, inbox, repository = stack
    await _seed_factory(inbox)
    await _seed_boms(inbox)
    await _put(inbox, "P1", "MesProcessPlanReleased", _plan(organization_id=12), "mes_process_plan")
    await _put(inbox, "W1", "MesWorkOrderReleased", _order(organization_id=13), "mes_work_order")
    await projector.run_once()
    assert repository.record_access[(TENANT, "mes_factory_node", "1")] == 11
    assert repository.record_access[(TENANT, "mes_resource", "5")] == 11
    assert repository.record_access[(TENANT, "mes_process_plan", "9")] == 12
    assert repository.record_access[(TENANT, "mes_work_order", "21")] == 13
    for object_type, object_id in (
        ("mes_process_plan", "9"),
        ("mes_work_order", "21"),
        ("mes_factory_node", "1"),
        ("mes_resource", "5"),
    ):
        assert (TENANT, object_type, object_id) in repository.graph_access_links


# --- genealogy: lots, serials, executions -----------------------------------------------


def _lot(**kw: Any) -> dict:
    snapshot = {
        "id": 31,
        "organization_id": 11,
        "item_number": "NUT",
        "lot_number": "RCV-1",
        "source": "RECEIVED",
        "status": "AVAILABLE",
        "quantity_initial": 100,
        "quantity_remaining": 96,
        "uom": "EA",
        "expires_on": None,
        "supplier_ref": "PO-9",
        "work_order": None,
        "split_from": None,
    }
    snapshot.update(kw)
    return snapshot


def _serial(**kw: Any) -> dict:
    snapshot = {
        "id": 41,
        "organization_id": 11,
        "item_number": "SUB",
        "serial_number": "SUB-001",
        "status": "IN_PROCESS",
        "work_order": "WO-000021",
    }
    snapshot.update(kw)
    return snapshot


def _execution(**kw: Any) -> dict:
    snapshot = {
        "id": 51,
        "organization_id": 11,
        "work_order": "WO-000021",
        "operation": "OP10",
        "kind": "NORMAL",
        "status": "ENDED",
        "started_at": "2027-03-15T05:00:00Z",
        "ended_at": "2027-03-15T06:00:00Z",
        "qty_accepted": 2,
        "qty_rejected": 0,
        "time_source": "SERVER",
        "signed": False,
        "consumed": [
            {
                "item_number": "NUT",
                "lot_number": "RCV-1",
                "serial_id": None,
                "quantity": 4,
                "uom": "EA",
            }
        ],
        "consumed_truncated": False,
    }
    snapshot.update(kw)
    return snapshot


def test_genealogy_types_and_events_are_known() -> None:
    for code in ("mes_lot", "mes_serial", "mes_operation_execution"):
        assert code in ENTITY_TYPE_BY_CODE
    assert RELATIONSHIP_TYPE_BY_CODE["mes_consumes"].target_types == ("mes_lot", "mes_serial")
    assert RELATIONSHIP_TYPE_BY_CODE["mes_produces"].source_types == ("mes_work_order",)
    for event in (
        "MesLotCreated", "MesLotUpdated", "MesLotSplit", "MesSerialCreated", "MesSerialUpdated",
        "MesSerialRenumbered", "MesExecutionStarted", "MesExecutionEnded", "MesExecutionSigned",
        "MesExecutionAmended", "MesMaterialConsumed",
    ):  # fmt: skip
        assert event in PROJECTED_EVENTS, event
    assert access_owner("MesLotCreated", _lot()) == ("mes_lot", "31", 11)
    assert access_owner("MesMaterialConsumed", _execution()) == (
        "mes_operation_execution",
        "51",
        11,
    )


def test_genealogy_mapping_keys_and_lifecycles() -> None:
    lot = mes_lot_fields(_lot(split_from="RCV-0"))
    assert lot["entity"]["stable_key"] == "NUT:RCV-1" and lot["split_from"] == "NUT:RCV-0"
    assert {
        s: mes_lot_fields(_lot(status=s))["entity"]["lifecycle_status"]
        for s in ("AVAILABLE", "QUARANTINED", "CONSUMED", "SCRAPPED")
    } == {
        "AVAILABLE": "active",
        "QUARANTINED": "inactive",
        "CONSUMED": "inactive",
        "SCRAPPED": "archived",
    }
    serial = mes_serial_fields(_serial(serial_number="NEW-9"))
    assert serial["entity"]["stable_key"] == "SUB#41"  # the key survives a renumber
    assert serial["entity"]["properties"]["serial_number"] == "NEW-9"
    execution = mes_execution_fields(
        _execution(
            consumed=[
                {"item_number": "SUB", "serial_id": 41, "lot_number": None},
                {"item_number": "NUT", "lot_number": "RCV-1"},
            ]
        )
    )
    assert execution["entity"]["stable_key"] == "EX-51"
    assert (execution["lots"], execution["serials"]) == (["NUT:RCV-1"], ["SUB#41"])
    with pytest.raises(Unprojectable):
        mes_lot_fields(_lot(status="LOST"))
    with pytest.raises(Unprojectable):
        mes_serial_fields(_serial(item_number=""))


async def test_lots_serials_and_executions_make_the_genealogy_graph(stack) -> None:
    projector, inbox, repository = stack
    await _seed_factory(inbox)
    await _seed_boms(inbox)
    await _put(inbox, "P1", "MesProcessPlanReleased", _plan(), "mes_process_plan")
    await _put(inbox, "W1", "MesWorkOrderReleased", _order(), "mes_work_order")
    await _put(inbox, "L1", "MesLotCreated", _lot(), "mes_lot")
    await _put(inbox, "S1", "MesSerialCreated", _serial(), "mes_serial")
    await _put(
        inbox, "L2", "MesLotCreated",
        _lot(id=32, lot_number="RCV-1-B", split_from="RCV-1", quantity_initial=10, quantity_remaining=10),  # noqa: E501
        "mes_lot",
    )  # fmt: skip
    await _put(inbox, "X1", "MesExecutionEnded", _execution(), "mes_operation_execution")
    result = await projector.run_once()
    assert (result.failed, result.retried) == (0, 0), result.errors
    order = await _entity(repository, "mes_work_order", "WO-000021")
    lot = await _entity(repository, "mes_lot", "NUT:RCV-1")
    child = await _entity(repository, "mes_lot", "NUT:RCV-1-B")
    serial = await _entity(repository, "mes_serial", "SUB#41")
    execution = await _entity(repository, "mes_operation_execution", "EX-51")
    assert await _targets(repository, int(order["id"]), "mes_produces") == {
        int(serial["id"])
    }  # the received lot has no order
    assert await _targets(repository, int(execution["id"]), "mes_performs") == {int(order["id"])}
    assert await _targets(repository, int(execution["id"]), "mes_consumes") == {int(lot["id"])}
    assert await _targets(repository, int(child["id"]), "mes_split_from") == {int(lot["id"])}
    assert lot["properties"]["quantity_remaining"] == 96
    assert execution["lifecycle_status"] == "inactive"


async def test_a_serial_is_linked_to_its_order_and_follows_its_status_and_number(stack) -> None:
    projector, inbox, repository = stack
    await _seed_factory(inbox)
    await _seed_boms(inbox)
    await _put(inbox, "P1", "MesProcessPlanReleased", _plan(), "mes_process_plan")
    await _put(inbox, "W1", "MesWorkOrderReleased", _order(), "mes_work_order")
    await _put(inbox, "S1", "MesSerialCreated", _serial(), "mes_serial")
    await projector.run_once()
    order = await _entity(repository, "mes_work_order", "WO-000021")
    serial = await _entity(repository, "mes_serial", "SUB#41")
    assert await _targets(repository, int(order["id"]), "mes_produces") == {int(serial["id"])}
    await _put(inbox, "S2", "MesSerialUpdated", _serial(status="FINISHED"), "mes_serial")
    await _put(
        inbox,
        "S3",
        "MesSerialRenumbered",
        _serial(status="FINISHED", serial_number="SUB-009"),
        "mes_serial",
    )
    result = await projector.run_once()
    assert (result.failed, result.retried) == (0, 0), result.errors
    again = await _entity(repository, "mes_serial", "SUB#41")
    assert again["id"] == serial["id"] and again["lifecycle_status"] == "released"
    assert again["properties"]["serial_number"] == "SUB-009"
    assert await _targets(repository, int(order["id"]), "mes_produces") == {int(serial["id"])}


async def test_an_execution_waits_for_the_lot_it_used(stack) -> None:
    projector, inbox, repository = stack
    await _seed_factory(inbox)
    await _seed_boms(inbox)
    await _put(inbox, "P1", "MesProcessPlanReleased", _plan(), "mes_process_plan")
    await _put(inbox, "W1", "MesWorkOrderReleased", _order(), "mes_work_order")
    await _put(inbox, "X1", "MesExecutionEnded", _execution(), "mes_operation_execution")
    first = await projector.run_once()
    assert first.retried == 1
    assert (
        await repository.get_graph_entity_by_key(TENANT, "mes_operation_execution", "ex-51") is None
    )
    await _put(inbox, "L1", "MesLotCreated", _lot(), "mes_lot")
    await projector.run_once()
    await projector.run_once()
    assert await _entity(repository, "mes_operation_execution", "EX-51")


async def test_genealogy_owner_is_recorded_for_department_scope(stack) -> None:
    projector, inbox, repository = stack
    await _seed_factory(inbox)
    await _put(inbox, "L1", "MesLotCreated", _lot(organization_id=14), "mes_lot")
    await projector.run_once()
    assert repository.record_access[(TENANT, "mes_lot", "31")] == 14
    assert (TENANT, "mes_lot", "31") in repository.graph_access_links


# --- service requests -------------------------------------------------------------------


def _service(**kw: Any) -> dict:
    snapshot = {
        "id": 61, "organization_id": 11, "number": "SVC-000001", "title": "Leaking seal",
        "status": "COMPLETED", "priority": 2,
        "serial": {"id": 41, "item_number": "SUB", "serial_number": "SUB-001"},
        "started_at": "2027-03-16T05:00:00Z", "completed_at": "2027-03-16T06:00:00Z",
        "actions": [
            {"kind": "REPLACE", "quantity": 2, "minutes": 25,
             "removed": {"item_number": "NUT", "lot_number": "RCV-1"},
             "installed": {"item_number": "NUT", "lot_number": "RCV-9"}},
        ],
        "actions_truncated": False,
    }  # fmt: skip
    snapshot.update(kw)
    return snapshot


def test_service_mapping_names_the_unit_and_the_parts() -> None:
    mapped = mes_service_fields(_service())
    assert mapped["entity"]["stable_key"] == "SVC-000001"
    assert mapped["serial"] == "SUB#41"
    assert mapped["installed"] == [("mes_lot", "NUT:RCV-9")]
    assert mapped["removed"] == [("mes_lot", "NUT:RCV-1")]
    assert {
        s: mes_service_fields(_service(status=s))["entity"]["lifecycle_status"]
        for s in ("OPEN", "IN_SERVICE", "COMPLETED", "CANCELLED")
    } == {
        "OPEN": "active",
        "IN_SERVICE": "active",
        "COMPLETED": "inactive",
        "CANCELLED": "archived",
    }
    assert access_owner("MesServiceActionRecorded", _service()) == ("mes_service_request", "61", 11)
    assert "MesServiceRequestChanged" in PROJECTED_EVENTS


def test_a_maintenance_request_for_a_machine_names_the_machine_and_no_unit() -> None:
    machine = {"id": 7, "code": "PAINT-1", "name": "Paint booth"}
    mapped = mes_service_fields(_service(serial=None, machine=machine))
    assert mapped["serial"] is None
    assert mapped["entity"]["properties"]["machine"] == machine
    assert mapped["entity"]["properties"]["serial"] is None
    assert mes_service_fields(_service())["entity"]["properties"]["machine"] is None


async def test_a_service_request_links_the_unit_and_its_parts_and_waits_for_them(stack) -> None:
    projector, inbox, repository = stack
    await _put(inbox, "X1", "MesServiceRequestChanged", _service(), "mes_service_request")
    first = await projector.run_once()
    assert first.retried == 1  # the unit has not arrived
    await _seed_factory(inbox)
    await _seed_boms(inbox)
    await _put(inbox, "P1", "MesProcessPlanReleased", _plan(), "mes_process_plan")
    await _put(inbox, "W1", "MesWorkOrderReleased", _order(), "mes_work_order")
    await _put(inbox, "S1", "MesSerialCreated", _serial(), "mes_serial")
    for i, number in enumerate(("RCV-1", "RCV-9")):
        await _put(inbox, f"L{i}", "MesLotCreated", _lot(id=70 + i, lot_number=number), "mes_lot")
    for _ in range(3):
        await projector.run_once()
    request = await _entity(repository, "mes_service_request", "SVC-000001")
    unit = await _entity(repository, "mes_serial", "SUB#41")
    fitted = await _entity(repository, "mes_lot", "NUT:RCV-9")
    taken = await _entity(repository, "mes_lot", "NUT:RCV-1")
    assert await _targets(repository, int(request["id"]), "mes_services") == {int(unit["id"])}
    assert await _targets(repository, int(request["id"]), "mes_installs") == {int(fitted["id"])}
    assert await _targets(repository, int(request["id"]), "mes_removes") == {int(taken["id"])}
    assert repository.record_access[(TENANT, "mes_service_request", "61")] == 11


# --- dispatch lists and procurement -----------------------------------------------------


def _dispatch(**kw: Any) -> dict:
    serial_line = {
        "item_number": "SUB", "serial_id": 41, "lot_number": None,
        "quantity": 1, "uom": "EA", "work_order": "WO-000021",
    }  # fmt: skip
    lot_line = {
        "item_number": "NUT", "serial_id": None, "lot_number": "RCV-1",
        "quantity": 20, "uom": "EA", "work_order": "WO-000021",
    }  # fmt: skip
    snapshot = {
        "id": 81, "organization_id": 11, "number": "DSP-000001", "customer": "Acme Rail",
        "customer_ref": "PO-1", "status": "DISPATCHED", "planned_date": "2027-04-01",
        "carrier": "Blue Dart", "dispatched_at": "2027-04-01T06:00:00Z", "delivered_at": None,
        "lines": [serial_line, lot_line], "lines_truncated": False,
    }  # fmt: skip
    snapshot.update(kw)
    return snapshot


def _vendor(**kw: Any) -> dict:
    snapshot = {
        "id": 91, "organization_id": 11, "code": "PV-A", "name": "Alpha Supplies",
        "status": "QUALIFIED", "qualified_at": "2027-01-05T00:00:00Z",
    }  # fmt: skip
    snapshot.update(kw)
    return snapshot


def _sourcing(**kw: Any) -> dict:
    bid = {
        "vendor": "PV-A", "currency": "INR", "total": 440, "lead_time_days": 21,
        "technically_acceptable": True, "commercial_reviewed": True, "recommended": True,
    }  # fmt: skip
    snapshot = {
        "id": 92, "organization_id": 11, "number": "SRC-000001", "title": "Fasteners",
        "status": "AWARDED", "work_order": "WO-000021", "bids_due": "2027-05-01T12:00:00Z",
        "lines": [{"item_number": "NUT", "quantity": 190, "uom": "EA"}],
        "bidders": [
            {"vendor": "PV-A", "status": "BID_RECEIVED"},
            {"vendor": "PV-B", "status": "DECLINED"},
        ],
        "bids": [bid],
    }  # fmt: skip
    snapshot.update(kw)
    return snapshot


def _agreement(**kw: Any) -> dict:
    line = {"item_number": "NUT", "quantity": 190, "uom": "EA", "unit_price": 2.0, "received": 190}
    snapshot = {
        "id": 93, "organization_id": 11, "number": "PA-000001", "status": "EXECUTED",
        "event": "SRC-000001", "vendor": "PV-A", "total": 440, "currency": "INR",
        "erp_reference": "ERP-77", "sent_at": "2027-05-02T00:00:00Z",
        "executed_at": "2027-05-03T00:00:00Z", "lines": [line],
        "received_lots": [{"item_number": "NUT", "lot_number": "RCV-1"}],
    }  # fmt: skip
    snapshot.update(kw)
    return snapshot


def test_dispatch_and_procurement_mappings_name_what_they_point_at() -> None:
    dispatch = mes_dispatch_fields(_dispatch())
    assert dispatch["entity"]["stable_key"] == "DSP-000001"
    assert dispatch["goods"] == [("mes_lot", "NUT:RCV-1"), ("mes_serial", "SUB#41")]
    assert dispatch["orders"] == ["WO-000021"]
    assert {
        s: mes_dispatch_fields(_dispatch(status=s))["entity"]["lifecycle_status"]
        for s in ("DRAFT", "READY", "DISPATCHED", "DELIVERED", "CANCELLED")
    } == {
        "DRAFT": "draft",
        "READY": "released",
        "DISPATCHED": "active",
        "DELIVERED": "inactive",
        "CANCELLED": "archived",
    }
    assert mes_vendor_fields(_vendor())["entity"]["name"] == "Alpha Supplies"
    assert (
        mes_vendor_fields(_vendor(status="DISQUALIFIED"))["entity"]["lifecycle_status"]
        == "archived"
    )
    sourcing = mes_sourcing_fields(_sourcing())
    assert (sourcing["order"], sourcing["vendors"]) == ("WO-000021", ["PV-A", "PV-B"])
    agreement = mes_agreement_fields(_agreement())
    assert (agreement["event"], agreement["vendor"], agreement["lots"]) == (
        "SRC-000001",
        "PV-A",
        ["NUT:RCV-1"],
    )
    assert agreement["entity"]["lifecycle_status"] == "released"
    for event, expected in (
        ("MesDispatchListChanged", ("mes_dispatch_list", "81", 11)),
        ("MesVendorChanged", ("mes_vendor", "91", 11)),
        ("MesSourcingBidReceived", ("mes_sourcing_event", "92", 11)),
        ("MesPurchaseAgreementChanged", ("mes_purchase_agreement", "93", 11)),
    ):
        assert event in PROJECTED_EVENTS
        snap = {
            "MesDispatchListChanged": _dispatch,
            "MesVendorChanged": _vendor,
            "MesSourcingBidReceived": _sourcing,
            "MesPurchaseAgreementChanged": _agreement,
        }[event]()
        assert access_owner(event, snap) == expected
    with pytest.raises(Unprojectable):
        mes_vendor_fields(_vendor(status="BOGUS"))
    assert mes_order_fields(_order(documents=[{"item_number": "DWG-1", "kind": "DRAWING"}]))[
        "entity"
    ]["properties"]["documents"] == [{"item_number": "DWG-1", "kind": "DRAWING"}]


async def test_dispatch_and_procurement_become_graph_edges_and_wait_for_what_they_point_at(
    stack,
) -> None:
    projector, inbox, repository = stack
    await _put(inbox, "DSP1", "MesDispatchListChanged", _dispatch(), "mes_dispatch_list")
    first = await projector.run_once()
    assert first.retried == 1  # nothing it points at has arrived
    await _seed_factory(inbox)
    await _seed_boms(inbox)
    await _put(inbox, "P1", "MesProcessPlanReleased", _plan(), "mes_process_plan")
    await _put(inbox, "W1", "MesWorkOrderReleased", _order(), "mes_work_order")
    await _put(inbox, "S1", "MesSerialCreated", _serial(), "mes_serial")
    await _put(inbox, "L1", "MesLotCreated", _lot(), "mes_lot")
    for i, code in enumerate(("PV-A", "PV-B")):
        await _put(
            inbox,
            f"VND{i}",
            "MesVendorChanged",
            _vendor(id=91 + 10 * i, code=code, name=f"Vendor {code}"),
            "mes_vendor",
        )
    await _put(inbox, "SRC1", "MesSourcingEventChanged", _sourcing(), "mes_sourcing_event")
    await _put(inbox, "PA1", "MesPurchaseAgreementChanged", _agreement(), "mes_purchase_agreement")
    for _ in range(4):
        await projector.run_once()
    dispatch = await _entity(repository, "mes_dispatch_list", "DSP-000001")
    unit = await _entity(repository, "mes_serial", "SUB#41")
    lot = await _entity(repository, "mes_lot", "NUT:RCV-1")
    order = await _entity(repository, "mes_work_order", "WO-000021")
    assert await _targets(repository, int(dispatch["id"]), "mes_carries") == {
        int(unit["id"]),
        int(lot["id"]),
    }
    assert await _targets(repository, int(dispatch["id"]), "mes_fulfils") == {int(order["id"])}
    event = await _entity(repository, "mes_sourcing_event", "SRC-000001")
    vendor_a = await _entity(repository, "mes_vendor", "PV-A")
    vendor_b = await _entity(repository, "mes_vendor", "PV-B")
    assert await _targets(repository, int(event["id"]), "mes_sources_for") == {int(order["id"])}
    assert await _targets(repository, int(event["id"]), "mes_invites") == {
        int(vendor_a["id"]),
        int(vendor_b["id"]),
    }
    agreement = await _entity(repository, "mes_purchase_agreement", "PA-000001")
    assert await _targets(repository, int(agreement["id"]), "mes_awards") == {int(event["id"])}
    assert await _targets(repository, int(agreement["id"]), "mes_with_vendor") == {
        int(vendor_a["id"])
    }
    assert await _targets(repository, int(agreement["id"]), "mes_received") == {int(lot["id"])}
    assert repository.record_access[(TENANT, "mes_purchase_agreement", "93")] == 11
    # A cancelled list is archived and a changed list makes its edges equal the snapshot.
    await _put(
        inbox,
        "DSP2",
        "MesDispatchListChanged",
        _dispatch(status="CANCELLED", lines=[]),
        "mes_dispatch_list",
    )
    await projector.run_once()
    again = await _entity(repository, "mes_dispatch_list", "DSP-000001")
    assert again["lifecycle_status"] == "archived"
    assert await _targets(repository, int(again["id"]), "mes_carries") == set()
