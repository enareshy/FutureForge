"""Sync drift report: signed endpoint, counts and skip/failure reasons (PR 4)."""

from __future__ import annotations

import json
import time

import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr

from ai_api.api.v1.routes.sync import get_sync_service
from ai_api.application.services.audit_service import AuditService
from ai_api.application.services.governance_service import GovernanceService
from ai_api.application.services.graph_service import GraphService
from ai_api.application.services.manufacturing_service import ManufacturingService
from ai_api.application.services.product_service import ProductService
from ai_api.application.services.quality_service import QualityService
from ai_api.application.services.sync_projector import SyncProjector
from ai_api.application.services.sync_service import SyncService
from ai_api.config.settings import get_settings
from ai_api.infrastructure.repositories import InMemoryAiRepository
from ai_api.infrastructure.sync import InMemorySyncInbox
from ai_api.infrastructure.sync.drift import KINDS, InMemorySyncDrift
from ai_api.main import create_app
from ai_api.security.access_control import AccessControl
from ai_api.security.sync_signature import SIGNATURE_HEADER, sign
from tests.test_sync_projector_change_quality import (
    ASM,
    HOUSING,
    _affected,
    _event,
    _issue,
    _order,
    _request,
)

SECRET = "drift-secret"
URL = "/api/v1/ai/sync/drift"
TENANT = 7
_APP = create_app()


def _stack():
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
    service = SyncService(inbox, InMemorySyncDrift(repository))
    return projector, inbox, service


def _client(service: SyncService, **overrides: object) -> TestClient:
    settings = get_settings().model_copy(
        update={"ai_sync_enabled": True, "ai_sync_secret": SecretStr(SECRET), **overrides}
    )
    _APP.dependency_overrides[get_settings] = lambda: settings
    _APP.dependency_overrides[get_sync_service] = lambda: service
    return TestClient(_APP)


def _post(client: TestClient, body: dict, *, secret: str = SECRET, when: int | None = None):
    raw = json.dumps(body).encode("utf-8")
    header = sign(secret, raw, int(time.time()) if when is None else when)
    return client.post(
        URL, content=raw, headers={SIGNATURE_HEADER: header, "Content-Type": "application/json"}
    )


async def _seed_part(inbox: InMemorySyncInbox) -> None:
    for index, spec in enumerate((ASM, HOUSING), start=1):
        snapshot = {
            "id": index,
            "item_ref": f"ITM-{index}",
            "item_number": spec["item_number"],
            "name": spec["item_number"],
            "item_type": spec["item_type"],
            "status": "RELEASED",
        }
        await inbox.record(
            TENANT, _event(f"ITEM-{index}", "PdmItemCreated", snapshot, "pdm", "pdm_item")
        )


async def test_drift_reports_what_the_ai_holds_and_why_the_rest_was_skipped() -> None:
    projector, inbox, service = _stack()
    await _seed_part(inbox)
    await inbox.record(
        TENANT, _event("O1", "ChangeOrderCreated", _order(), "change", "change_order")
    )
    await inbox.record(
        TENANT, _event("R1", "ChangeRequestCreated", _request(), "change", "change_request")
    )
    await inbox.record(
        TENANT, _event("A1", "ChangeAffectedItemAdded", _affected(), "change", "change_order")
    )
    orphan = _affected(object_id="9999", target=None)
    await inbox.record(
        TENANT, _event("A2", "ChangeAffectedItemAdded", orphan, "change", "change_order")
    )
    await inbox.record(
        TENANT, _event("Q1", "QualityIssueCreated", _issue(), "manufacturing-quality", "issue")
    )
    await inbox.record(TENANT, _event("Z1", "BomBaselineFrozen", {"id": 1}, "bom", "bom_baseline"))
    await projector.run_once()
    await projector.run_once()

    response = _post(_client(service), {"tenant_id": TENANT})

    assert response.status_code == 200, response.text
    body = response.json()
    assert list(body["counts"]) == list(KINDS)
    assert body["counts"]["items"] == 2
    assert body["counts"]["change_orders"] == 1
    assert body["counts"]["change_requests"] == 1
    assert body["counts"]["change_affected"] == 1
    assert body["counts"]["quality_issues"] == 1
    assert body["pending"] == 0
    reasons = {entry["reason"] for entry in body["skipped_reasons"]}
    assert "affected object is not a PDM item or BOM (9999)" in reasons
    assert any(reason.startswith("not applicable:") for reason in reasons)
    assert body["failed_reasons"] == []


async def test_drift_is_scoped_to_the_requested_tenant() -> None:
    projector, inbox, service = _stack()
    await _seed_part(inbox)
    await projector.run_once()
    other = _post(_client(service), {"tenant_id": 8})
    assert other.status_code == 200
    assert other.json()["counts"]["items"] == 0
    assert other.json()["inbox"] == {}


async def test_drift_requires_a_valid_signature() -> None:
    _, _, service = _stack()
    client = _client(service)
    assert _post(client, {"tenant_id": TENANT}, secret="wrong").status_code == 401
    assert _post(client, {"tenant_id": TENANT}, when=int(time.time()) - 3600).status_code == 401
    unsigned = client.post(URL, content=b'{"tenant_id": 7}')
    assert unsigned.status_code == 401


def test_drift_is_disabled_without_the_sync_switch() -> None:
    _, _, service = _stack()
    client = _client(service, ai_sync_enabled=False)
    assert _post(client, {"tenant_id": TENANT}).status_code == 503


@pytest.mark.parametrize(
    "body", [{}, {"tenant_id": 0}, {"tenant_id": "x"}, {"tenant_id": 7, "x": 1}]
)
def test_drift_rejects_a_malformed_query(body: dict) -> None:
    _, _, service = _stack()
    assert _post(_client(service), body).status_code == 422


async def test_late_retry_of_one_affected_item_is_not_superseded_by_another() -> None:
    """Each affected item has its own identity, so a deferred link survives a sibling's event."""

    projector, inbox, _ = _stack()
    projector._max_attempts = 10
    other = _affected(object_id="PUMP-ASM", target={"kind": "item", **ASM})
    await inbox.record(
        TENANT, _event("O1", "ChangeOrderCreated", _order(), "change", "change_order")
    )
    await inbox.record(
        TENANT,
        _event(
            "A1",
            "ChangeAffectedItemAdded",
            _affected(),
            "change",
            "change_affected_item",
        )
        | {"object_id": "3:part:HOUSING"},
    )
    await inbox.record(
        TENANT,
        _event("A2", "ChangeAffectedItemAdded", other, "change", "change_affected_item")
        | {"object_id": "3:part:PUMP-ASM"},
    )
    # Only the assembly exists yet, so A1 (housing) is deferred while A2 (assembly) is projected.
    await inbox.record(
        TENANT,
        _event(
            "ITEM-2",
            "PdmItemCreated",
            {
                "id": 2,
                "item_ref": "ITM-2",
                "item_number": "PUMP-ASM",
                "name": "PUMP-ASM",
                "item_type": "ASSEMBLY",
                "status": "RELEASED",
            },
            "pdm",
            "pdm_item",
        ),
    )
    await projector.run_once()
    await projector.run_once()
    assert (await inbox.get(TENANT, "A2"))["status"] == "projected"
    assert (await inbox.get(TENANT, "A1"))["status"] == "received"  # waiting for the housing

    await inbox.record(
        TENANT,
        _event(
            "ITEM-1",
            "PdmItemCreated",
            {
                "id": 1,
                "item_ref": "ITM-1",
                "item_number": "HOUSING",
                "name": "HOUSING",
                "item_type": "PART",
                "status": "RELEASED",
            },
            "pdm",
            "pdm_item",
        ),
    )
    await projector.run_once()
    await projector.run_once()
    assert (await inbox.get(TENANT, "A1"))["status"] == "projected"  # not "superseded"


async def test_drift_counts_live_mes_records_and_leaves_archived_ones_out() -> None:
    projector, inbox, service = _stack()
    node = {
        "id": 1, "organization_id": 11, "code": "PLANT", "name": "Plant", "description": "",
        "node_type": "SITE", "status": "ACTIVE", "time_zone": "Asia/Kolkata", "parent_code": None,
    }  # fmt: skip

    def lot(lot_id: int, status: str) -> dict:
        return {
            "id": lot_id, "organization_id": 11, "item_number": "NUT", "lot_number": f"L{lot_id}",
            "source": "RECEIVED", "status": status, "quantity_initial": 5, "quantity_remaining": 5,
            "uom": "EA", "expires_on": None, "supplier_ref": "", "work_order": None, "split_from": None,  # noqa: E501
        }  # fmt: skip

    await inbox.record(
        TENANT, _event("N1", "MesFactoryNodeCreated", node, "mes_core", "mes_factory_node")
    )
    await inbox.record(
        TENANT, _event("L1", "MesLotCreated", lot(1, "AVAILABLE"), "mes_core", "mes_lot")
    )
    await inbox.record(
        TENANT, _event("L2", "MesLotCreated", lot(2, "SCRAPPED"), "mes_core", "mes_lot")
    )
    await projector.run_once()
    body = _post(_client(service), {"tenant_id": TENANT}).json()
    assert body["counts"]["mes_nodes"] == 1
    assert body["counts"]["mes_lots"] == 1  # the scrapped lot is archived on the AI side
    assert body["counts"]["mes_serials"] == 0
