"""Real PostgreSQL coverage for the sync projector (migrations 0027-0028).

Runs the projector over the actual SQL repositories and inbox: tenant scoping/RLS, the claim queue,
PDM + BOM projection, upserts and removals.

    AI_TEST_POSTGRES=1 \\
    POSTGRES_HOST=127.0.0.1 POSTGRES_PORT=55432 \\
    POSTGRES_USER=postgres POSTGRES_PASSWORD=test POSTGRES_DB=helix \\
    pytest -o addopts="" tests/test_sync_projector_postgres.py
"""

from __future__ import annotations

import asyncio
import os
import socket
from typing import Any

import pytest

from ai_api.application.services.audit_service import AuditService
from ai_api.application.services.event_service import EventPublisher
from ai_api.application.services.governance_service import GovernanceService
from ai_api.application.services.graph_service import GraphService
from ai_api.application.services.manufacturing_service import ManufacturingService
from ai_api.application.services.product_service import ProductService
from ai_api.application.services.quality_service import QualityService
from ai_api.application.services.sync_projector import SyncProjector
from ai_api.config.settings import get_settings
from ai_api.infrastructure.db import PostgresDatabase, system_scope, tenant_scope
from ai_api.infrastructure.repositories.postgres_ai_repository import PostgresAiRepository
from ai_api.infrastructure.sync import PostgresSyncInbox
from ai_api.security.access_control import AccessControl

pytestmark = pytest.mark.integration

TENANT = 990821
OTHER_TENANT = 990822
ASM = {"item_number": "pg-asm", "item_type": "ASSEMBLY"}
PART = {"item_number": "pg-part", "item_type": "PART"}
ALT = {"item_number": "pg-alt", "item_type": "PART"}


def _requires_postgres() -> None:
    if os.environ.get("AI_TEST_POSTGRES", "") != "1":
        pytest.skip("set AI_TEST_POSTGRES=1 to run PostgreSQL sync projector tests")
    settings = get_settings()
    try:
        with socket.create_connection((settings.postgres_host, settings.postgres_port), timeout=1):
            pass
    except OSError:
        pytest.skip("PostgreSQL is not reachable")


async def _cleanup(db: PostgresDatabase) -> None:
    with system_scope():
        for tenant in (TENANT, OTHER_TENANT):
            for table in (
                "sync_inbox",
                "quality_inspections",
                "quality_actions",
                "quality_issues",
                "bom_lines",
                "bom_headers",
                "product_revisions",
                "product_items",
                "graph_relationship_versions",
                "graph_relationships",
                "graph_entity_versions",
                "graph_entities",
            ):
                await db.execute(f"DELETE FROM ai.{table} WHERE tenant_id = $1", tenant)


def _event(ref: str, event_type: str, snapshot: dict[str, Any], **extra: Any) -> dict[str, Any]:
    event = {
        "event_ref": ref,
        "event_type": event_type,
        "event_version": 1,
        "source_module": "pdm",
        "object_type": "pdm_item",
        "object_id": ref,
        "occurred_at": "2026-11-29T10:00:00Z",
        "payload": {},
        "snapshot": snapshot,
    }
    event.update(extra)
    return event


def _item(spec: dict[str, str], item_id: int) -> dict[str, Any]:
    return {
        "id": item_id,
        "item_ref": f"ITM-{item_id}",
        "item_number": spec["item_number"],
        "name": spec["item_number"],
        "item_type": spec["item_type"],
        "status": "RELEASED",
    }


BOM = {
    "id": 5,
    "bom_ref": "BOM-5",
    "bom_number": "PG-EBOM",
    "name": "PG BOM",
    "bom_type": "EBOM",
    "status": "RELEASED",
}
LINE = {
    "id": 31,
    "line_ref": "PG-LN-1",
    "bom_number": "PG-EBOM",
    "bom_type": "EBOM",
    "revision_number": "a1",
    "revision_status": "RELEASED",
    "root_item": ASM,
    "parent_item": None,
    "child_item": PART,
    "child_ref": "pg-part",
    "quantity": 4,
    "uom": "EA",
    "find_number": "10",
    "usage": "DESIGN",
    "line_status": "ACTIVE",
}


def _run(scenario) -> None:
    _requires_postgres()

    async def wrapper() -> None:
        db = PostgresDatabase(get_settings())
        await db.connect()
        try:
            await _cleanup(db)
            repository = PostgresAiRepository(db)
            inbox = PostgresSyncInbox(db)
            audit = AuditService(repository)
            governance = GovernanceService(repository)
            graph = GraphService(
                repository=repository,
                audit=audit,
                access=AccessControl(),
                governance=governance,
                events=EventPublisher(sinks=()),
            )
            products = ProductService(
                repository=repository,
                audit=audit,
                access=AccessControl(),
                governance=governance,
                graph=graph,
                events=EventPublisher(sinks=()),
            )
            manufacturing = ManufacturingService(
                repository=repository,
                products=products,
                audit=audit,
                access=AccessControl(),
                governance=governance,
                graph=graph,
                events=EventPublisher(sinks=()),
            )
            quality = QualityService(
                repository=repository,
                products=products,
                manufacturing=manufacturing,
                audit=audit,
                access=AccessControl(),
                governance=governance,
                graph=graph,
                events=EventPublisher(sinks=()),
            )
            projector = SyncProjector(
                inbox, products, repository, max_attempts=3, graph=graph, quality=quality
            )
            await scenario(projector, inbox, repository, db)
        finally:
            await _cleanup(db)
            await db.close()

    asyncio.run(wrapper())


def _record(inbox: PostgresSyncInbox, tenant: int, event: dict[str, Any]):
    async def go() -> bool:
        with tenant_scope(tenant):
            return await inbox.record(tenant, event)

    return go()


def test_pdm_and_bom_structure_is_projected_on_postgres() -> None:
    async def scenario(projector, inbox, repository, db) -> None:
        await _record(inbox, TENANT, _event("I1", "PdmItemCreated", _item(ASM, 1)))
        await _record(inbox, TENANT, _event("I2", "PdmItemCreated", _item(PART, 2)))
        await _record(inbox, TENANT, _event("B1", "BomCreated", BOM, source_module="bom"))
        await _record(
            inbox,
            TENANT,
            _event("L1", "BomLineAdded", LINE, source_module="bom", object_type="bom_line"),
        )

        result = await projector.run_once(limit=200)
        # Other tests' rows may share the database; this tenant's four events must all be done.
        assert result.failed == 0, result.errors
        with tenant_scope(TENANT):
            counts = await inbox.status_counts(TENANT)
            asm = await repository.get_product_item_by_key(TENANT, "assembly", "PG-ASM")
            part = await repository.get_product_item_by_key(TENANT, "part", "PG-PART")
            header = await repository.get_bom_header_by_key(TENANT, "EBOM", "pg-ebom")
            line = await repository.get_bom_line_by_key(TENANT, header["id"], "pg-ln-1")
            revision = await repository.get_product_revision(TENANT, line["parent_revision_id"])
        assert counts == {"projected": 4}
        assert line["child_item_id"] == part["id"]
        assert line["quantity"] == 4
        assert revision["item_id"] == asm["id"]
        assert revision["revision"] == "PG-EBOM/A1"

        # Update then remove: upsert on the line key, then soft delete.
        updated = {**LINE, "quantity": 9}
        await _record(inbox, TENANT, _event("L2", "BomLineUpdated", updated, source_module="bom"))
        removal = {
            "removed": True,
            "line_ref": "PG-LN-1",
            "bom_number": "PG-EBOM",
            "bom_type": "EBOM",
        }
        await _record(inbox, TENANT, _event("L3", "BomLineRemoved", removal, source_module="bom"))
        await projector.run_once(limit=200)
        with tenant_scope(TENANT):
            gone = await repository.get_bom_line_by_key(TENANT, header["id"], "pg-ln-1")
            counts = await inbox.status_counts(TENANT)
        assert gone is None
        assert counts == {"projected": 6}

    _run(scenario)


def test_tenants_are_projected_independently_on_postgres() -> None:
    async def scenario(projector, inbox, repository, db) -> None:
        await _record(inbox, TENANT, _event("T1", "PdmItemCreated", _item(PART, 1)))
        await _record(inbox, OTHER_TENANT, _event("T1", "PdmItemCreated", _item(PART, 2)))
        await projector.run_once(limit=200)
        with tenant_scope(TENANT):
            mine = await repository.get_product_item_by_key(TENANT, "part", "PG-PART")
            hidden = await repository.get_product_item_by_key(OTHER_TENANT, "part", "PG-PART")
        with tenant_scope(OTHER_TENANT):
            theirs = await repository.get_product_item_by_key(OTHER_TENANT, "part", "PG-PART")
        assert mine is not None
        assert hidden is None  # RLS: this tenant's session cannot read the other tenant's row
        assert theirs is not None
        assert mine["id"] != theirs["id"]

    _run(scenario)


def test_unmappable_line_is_skipped_with_a_reason_on_postgres() -> None:
    async def scenario(projector, inbox, repository, db) -> None:
        orphan = {**LINE, "line_ref": "PG-LN-X", "child_item": None, "child_ref": "no-such-part"}
        await _record(inbox, TENANT, _event("S1", "PdmItemCreated", _item(ASM, 1)))
        await _record(inbox, TENANT, _event("S2", "BomCreated", BOM, source_module="bom"))
        await _record(inbox, TENANT, _event("S3", "BomLineAdded", orphan, source_module="bom"))
        await projector.run_once(limit=200)
        with tenant_scope(TENANT):
            row = await db.fetchrow(
                "SELECT status, last_error FROM ai.sync_inbox WHERE event_ref = $1", "S3"
            )
        assert row["status"] == "skipped"
        assert "child is not a PDM item" in row["last_error"]

    _run(scenario)


SUBSTITUTE = {
    "id": 9,
    "bom_number": "PG-EBOM",
    "bom_type": "EBOM",
    "revision_number": "a1",
    "revision_status": "RELEASED",
    "root_item": ASM,
    "parent_item": None,
    "primary_item": PART,
    "primary_line_ref": "PG-LN-1",
    "primary_ref": "pg-part",
    "substitute_item": ALT,
    "substitute_ref": "pg-alt",
    "substitute_group": "G1",
    "priority": 1,
    "ratio": 1.0,
    "status": "ACTIVE",
}


def test_substitute_is_projected_as_an_alternate_line_and_removed_on_postgres() -> None:
    async def scenario(projector, inbox, repository, db) -> None:
        for number, spec in enumerate((ASM, PART, ALT), start=1):
            await _record(
                inbox, TENANT, _event(f"A{number}", "PdmItemCreated", _item(spec, number))
            )
        await _record(inbox, TENANT, _event("AB", "BomCreated", BOM, source_module="bom"))
        await _record(inbox, TENANT, _event("AL", "BomLineAdded", LINE, source_module="bom"))
        await _record(
            inbox,
            TENANT,
            _event("AS", "BomSubstituteAdded", SUBSTITUTE, source_module="bom", object_id="9"),
        )

        result = await projector.run_once(limit=200)
        assert result.failed == 0, result.errors
        with tenant_scope(TENANT):
            header = await repository.get_bom_header_by_key(TENANT, "EBOM", "pg-ebom")
            primary = await repository.get_bom_line_by_key(TENANT, header["id"], "pg-ln-1")
            alternate = await repository.get_bom_line_by_key(TENANT, header["id"], "sub-9")
            part = await repository.get_product_item_by_key(TENANT, "part", "PG-PART")
            alt = await repository.get_product_item_by_key(TENANT, "part", "PG-ALT")
        assert alternate is not None
        assert alternate["child_item_id"] == alt["id"]
        assert alternate["substitute_for_item_id"] == part["id"]
        assert alternate["alternate_of_line_id"] == primary["id"]
        assert alternate["attributes"]["substitute_group"] == "G1"

        removal = {
            "removed": True,
            "line_ref": "SUB-9",
            "bom_number": "PG-EBOM",
            "bom_type": "EBOM",
        }
        await _record(
            inbox,
            TENANT,
            _event("AR", "BomSubstituteRemoved", removal, source_module="bom", object_id="9"),
        )
        await projector.run_once(limit=200)
        with tenant_scope(TENANT):
            gone = await repository.get_bom_line_by_key(TENANT, header["id"], "sub-9")
            kept = await repository.get_bom_line_by_key(TENANT, header["id"], "pg-ln-1")
        assert gone is None
        assert kept is not None

    _run(scenario)


def test_removal_is_mirrored_for_an_obsolete_bom_on_postgres() -> None:
    async def scenario(projector, inbox, repository, db) -> None:
        obsolete = {**BOM, "status": "OBSOLETE"}
        await _record(inbox, TENANT, _event("OI1", "PdmItemCreated", _item(ASM, 1)))
        await _record(inbox, TENANT, _event("OI2", "PdmItemCreated", _item(PART, 2)))
        await _record(inbox, TENANT, _event("OB", "BomCreated", obsolete, source_module="bom"))
        await _record(inbox, TENANT, _event("OL", "BomLineAdded", LINE, source_module="bom"))
        await projector.run_once(limit=200)
        removal = {
            "removed": True,
            "line_ref": "PG-LN-1",
            "bom_number": "PG-EBOM",
            "bom_type": "EBOM",
        }
        await _record(inbox, TENANT, _event("OX", "BomLineRemoved", removal, source_module="bom"))
        result = await projector.run_once(limit=200)
        assert result.failed == 0, result.errors
        with tenant_scope(TENANT):
            header = await repository.get_bom_header_by_key(TENANT, "EBOM", "pg-ebom")
            line = await repository.get_bom_line_by_key(TENANT, header["id"], "pg-ln-1")
        assert header["lifecycle_status"] == "obsolete"
        assert line is None

    _run(scenario)
