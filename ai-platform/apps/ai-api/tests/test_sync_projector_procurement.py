"""Sync projector: purchasing (requisitions, purchase orders, vendor invoices)."""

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
    PROJECTED_EVENTS,
    Unprojectable,
    access_owner,
    proc_invoice_fields,
    proc_order_fields,
    proc_requisition_fields,
)
from ai_api.infrastructure.repositories import InMemoryAiRepository
from ai_api.infrastructure.sync import InMemorySyncInbox
from ai_api.security.access_control import AccessControl

TENANT = 7


def _vendor(**kw: Any) -> dict:
    snapshot = {
        "id": 91,
        "organization_id": 11,
        "code": "PV-A",
        "name": "Alpha Supplies",
        "status": "QUALIFIED",
        "qualified_at": "2027-01-05T00:00:00Z",
    }
    snapshot.update(kw)
    return snapshot


def _requisition(**kw: Any) -> dict:
    snapshot = {
        "id": 201,
        "organization_id": 11,
        "number": "REQ-000001",
        "title": "Bearings",
        "status": "APPROVED",
        "status_label": "Approved by lead",
        "source_kind": "REORDER",
        "source_ref": "reorder:2027-01-02",
        "work_order": None,
        "need_by": "2027-02-01",
        "currency": "INR",
        "total_minor": 120000,
        "lines": [{"item_number": "BRG-1", "quantity": 50, "uom": "EA"}],
    }
    snapshot.update(kw)
    return snapshot


def _order(**kw: Any) -> dict:
    snapshot = {
        "id": 301,
        "organization_id": 11,
        "number": "PO-000001",
        "status": "OPEN",
        "status_label": "Sent",
        "revision": 0,
        "vendor": "PV-A",
        "mode": "PLATFORM",
        "currency": "INR",
        "total_minor": 120000,
        "source_kind": "REQUISITION",
        "sent_at": "2027-01-03T10:00:00Z",
        "acknowledged_at": None,
        "requisitions": ["REQ-000001"],
        "work_orders": [],
        "received_lots": [],
        "lines": [{"item_number": "BRG-1", "quantity": 50, "received": 0}],
    }
    snapshot.update(kw)
    return snapshot


def _invoice(**kw: Any) -> dict:
    snapshot = {
        "id": 401,
        "organization_id": 11,
        "number": "INV-000001",
        "status": "OPEN",
        "status_label": "Routed",
        "vendor": "PV-A",
        "vendor_invoice_number": "A-77",
        "invoice_date": "2027-01-20",
        "due_date": "2027-02-19",
        "currency": "INR",
        "total_minor": 120000,
        "match_status": "MATCHED",
        "on_hold": False,
        "paid_on": None,
        "orders": ["PO-000001"],
    }
    snapshot.update(kw)
    return snapshot


def _event(ref: str, event_type: str, snapshot: dict, object_type: str, object_id: Any) -> dict:
    return {
        "event_ref": ref,
        "event_type": event_type,
        "event_version": 1,
        "source_module": "procurement",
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


async def _put(inbox, ref, event_type, snapshot, object_type) -> None:
    await inbox.record(TENANT, _event(ref, event_type, snapshot, object_type, snapshot["id"]))


async def _entity(repository, entity_type: str, key: str) -> dict[str, Any]:
    row = await repository.get_graph_entity_by_key(TENANT, entity_type, key.lower())
    assert row is not None, f"{entity_type} {key} was not projected"
    return row


async def _targets(repository, source_id: int, relationship_type: str) -> set[int]:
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


def test_the_graph_knows_the_purchasing_types_and_the_events_are_projected() -> None:
    for code in ("proc_requisition", "proc_order", "proc_invoice"):
        assert code in ENTITY_TYPE_BY_CODE
    for code in (
        "proc_with_vendor",
        "proc_fulfils",
        "proc_for_work_order",
        "proc_received",
        "proc_bills",
    ):
        assert code in RELATIONSHIP_TYPE_BY_CODE
    for event in (
        "ProcRequisitionApproved",
        "ProcOrderChanged",
        "ProcOrderReceived",
        "ProcInvoicePaid",
    ):
        assert event in PROJECTED_EVENTS


def test_snapshots_become_entities_with_the_customers_wording_kept_and_a_fixed_lifecycle() -> None:
    req = proc_requisition_fields(_requisition())
    assert req["entity"]["lifecycle_status"] == "released"
    assert req["entity"]["properties"]["status_label"] == "Approved by lead"
    order = proc_order_fields(_order(received_lots=[{"item_number": "BRG-1", "lot_number": "L1"}]))
    assert (order["vendor"], order["requisitions"], order["lots"]) == (
        "PV-A",
        ["REQ-000001"],
        ["BRG-1:L1"],
    )
    assert order["entity"]["lifecycle_status"] == "active"
    assert proc_order_fields(_order(status="CANCELLED"))["entity"]["lifecycle_status"] == "archived"
    invoice = proc_invoice_fields(_invoice(status="DONE", paid_on="2027-02-10"))
    assert (invoice["orders"], invoice["entity"]["lifecycle_status"]) == (["PO-000001"], "inactive")
    for event, snap, expected in (
        ("ProcRequisitionApproved", _requisition(), ("proc_requisition", "201", 11)),
        ("ProcOrderChanged", _order(), ("proc_order", "301", 11)),
        ("ProcInvoiceRouted", _invoice(), ("proc_invoice", "401", 11)),
    ):
        assert access_owner(event, snap) == expected
    with pytest.raises(Unprojectable):
        proc_order_fields(
            _order(status="Sent by lead")
        )  # the customer's own wording is never the status


async def test_orders_and_invoices_become_graph_edges_and_wait_for_what_they_point_at(
    stack,
) -> None:
    projector, inbox, repository = stack
    await _put(inbox, "PO1", "ProcOrderChanged", _order(), "proc_order")
    first = await projector.run_once()
    assert first.retried == 1  # the vendor and the requisition have not arrived
    await _put(inbox, "V1", "MesVendorChanged", _vendor(), "mes_vendor")
    await _put(inbox, "RQ1", "ProcRequisitionApproved", _requisition(), "proc_requisition")
    await _put(inbox, "IV1", "ProcInvoiceRouted", _invoice(), "proc_invoice")
    for _ in range(4):
        await projector.run_once()
    vendor = await _entity(repository, "mes_vendor", "PV-A")
    req = await _entity(repository, "proc_requisition", "REQ-000001")
    order = await _entity(repository, "proc_order", "PO-000001")
    invoice = await _entity(repository, "proc_invoice", "INV-000001")
    assert await _targets(repository, int(order["id"]), "proc_with_vendor") == {int(vendor["id"])}
    assert await _targets(repository, int(order["id"]), "proc_fulfils") == {int(req["id"])}
    assert await _targets(repository, int(invoice["id"]), "proc_with_vendor") == {int(vendor["id"])}
    assert await _targets(repository, int(invoice["id"]), "proc_bills") == {int(order["id"])}
    assert repository.record_access[(TENANT, "proc_order", "301")] == 11
    # A cancelled order is archived; an unchanged snapshot is not a problem.
    await _put(inbox, "PO2", "ProcOrderChanged", _order(status="CANCELLED"), "proc_order")
    await projector.run_once()
    assert (await _entity(repository, "proc_order", "PO-000001"))["lifecycle_status"] == "archived"
