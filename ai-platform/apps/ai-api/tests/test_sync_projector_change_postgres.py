"""Real PostgreSQL coverage for change-management and quality projection plus the drift counts."""

from __future__ import annotations

from typing import Any

import pytest

from ai_api.domain.quality import normalise_issue_key
from ai_api.infrastructure.db import tenant_scope
from ai_api.infrastructure.sync.drift import PostgresSyncDrift
from tests.test_sync_projector_postgres import (
    ASM,
    PART,
    TENANT,
    _event,
    _item,
    _record,
    _run,
)

pytestmark = pytest.mark.integration

ORDER: dict[str, Any] = {
    "id": 3,
    "order_ref": "ECO-3",
    "order_number": "PG-ECO-1",
    "title": "Replace part",
    "description": "",
    "status": "APPROVED",
    "request_number": "PG-ECR-1",
    "effective_strategy": "DATE",
}
REQUEST: dict[str, Any] = {
    "id": 2,
    "request_ref": "REQ-2",
    "request_number": "PG-ECR-1",
    "title": "Part cracks",
    "category": "DESIGN",
    "priority": "HIGH",
    "status": "SUBMITTED",
    "reason": "field failures",
}
AFFECTED: dict[str, Any] = {
    "removed": False,
    "order_number": "PG-ECO-1",
    "order_ref": "ECO-3",
    "order_status": "APPROVED",
    "object_type": "part",
    "object_id": "pg-part",
    "object_label": "Part",
    "disposition": "NEW_REVISION",
    "target": {"kind": "item", **PART},
}
ISSUE: dict[str, Any] = {
    "id": 4,
    "issue_ref": "QI-4",
    "code": "PG-NCR-1",
    "title": "Cracked part",
    "description": "Crack at the flange",
    "issue_type": "NONCONFORMANCE",
    "severity": "HIGH",
    "status": "OPEN",
    "disposition": "",
    "detected_at": "2026-11-20 09:30:00",
    "product_item": ASM,
    "component_item": PART,
}


def _affected_event(ref: str, event_type: str, snapshot: dict[str, Any], key: str) -> dict:
    return _event(
        ref,
        event_type,
        snapshot,
        source_module="change",
        object_type="change_affected_item",
        object_id=key,
    )


def test_change_and_quality_are_projected_and_counted_on_postgres() -> None:
    async def scenario(projector, inbox, repository, db) -> None:
        await _record(inbox, TENANT, _event("CI1", "PdmItemCreated", _item(ASM, 1)))
        await _record(inbox, TENANT, _event("CI2", "PdmItemCreated", _item(PART, 2)))
        request = _event("CR", "ChangeRequestCreated", REQUEST, source_module="change")
        await _record(inbox, TENANT, request)
        order = _event("CO", "ChangeOrderCreated", ORDER, source_module="change")
        await _record(inbox, TENANT, order)
        link = _affected_event("CA", "ChangeAffectedItemAdded", AFFECTED, "3:part:pg-part")
        await _record(inbox, TENANT, link)
        issue = _event("CQ", "QualityIssueCreated", ISSUE, source_module="manufacturing-quality")
        await _record(inbox, TENANT, issue)
        orphan = {**AFFECTED, "object_id": "nope", "target": None}
        skipped = _affected_event("CX", "ChangeAffectedItemAdded", orphan, "3:part:nope")
        await _record(inbox, TENANT, skipped)

        result = await projector.run_once(limit=200)
        assert result.failed == 0, result.errors
        with tenant_scope(TENANT):
            entity = await repository.get_graph_entity_by_key(
                TENANT, "engineering_change", "pg-eco-1"
            )
            item = await repository.get_product_item_by_key(TENANT, "part", "PG-PART")
            edges, _ = await repository.list_graph_relationships(
                TENANT,
                entity_ids=[entity["id"]],
                relationship_types=["affects"],
                direction="outgoing",
                include_inactive=True,
                limit=50,
                offset=0,
            )
            stored = await repository.get_quality_issue_by_key(
                TENANT, normalise_issue_key("PG-NCR-1")
            )
            counts = await PostgresSyncDrift(db).counts(TENANT)
            reasons = await inbox.reason_counts(TENANT, "skipped")
        assert entity["properties"]["status"] == "APPROVED"
        assert entity["lifecycle_status"] == "active"
        assert [e["target_entity_id"] for e in edges] == [item["graph_entity_id"]]
        assert stored["severity"] == "high"
        assert stored["component_item_id"] == item["id"]
        assert counts["items"] == 2
        assert counts["change_orders"] == 1
        assert counts["change_requests"] == 1
        assert counts["change_affected"] == 1
        assert counts["quality_issues"] == 1
        assert [r["count"] for r in reasons] == [1]
        assert "not a PDM item or BOM (nope)" in reasons[0]["reason"]

        # A cancelled order stays in the graph but is marked inactive (the DB constraint allows it),
        # and removing the affected item deletes its edge.
        cancelled = {**ORDER, "status": "CANCELLED"}
        await _record(
            inbox, TENANT, _event("CO2", "ChangeOrderCancelled", cancelled, source_module="change")
        )
        removal = _affected_event(
            "CD", "ChangeAffectedItemRemoved", {**AFFECTED, "removed": True}, "3:part:pg-part"
        )
        await _record(inbox, TENANT, removal)
        await projector.run_once(limit=200)
        with tenant_scope(TENANT):
            entity = await repository.get_graph_entity_by_key(
                TENANT, "engineering_change", "pg-eco-1"
            )
            counts = await PostgresSyncDrift(db).counts(TENANT)
        assert entity["lifecycle_status"] == "inactive"
        assert counts["change_orders"] == 1
        assert counts["change_affected"] == 0

    _run(scenario)


def test_quality_issue_status_update_keeps_one_issue_on_postgres() -> None:
    async def scenario(projector, inbox, repository, db) -> None:
        await _record(inbox, TENANT, _event("QI1", "PdmItemCreated", _item(ASM, 1)))
        await _record(inbox, TENANT, _event("QI2", "PdmItemCreated", _item(PART, 2)))
        created = _event("QA", "QualityIssueCreated", ISSUE, source_module="manufacturing-quality")
        await _record(inbox, TENANT, created)
        await projector.run_once(limit=200)
        update = {**ISSUE, "status": "INVESTIGATING", "disposition": "REWORK"}
        changed = _event(
            "QB", "QualityIssueStatusChanged", update, source_module="manufacturing-quality"
        )
        await _record(inbox, TENANT, changed)
        result = await projector.run_once(limit=200)
        assert result.failed == 0, result.errors
        with tenant_scope(TENANT):
            stored = await repository.get_quality_issue_by_key(
                TENANT, normalise_issue_key("PG-NCR-1")
            )
            counts = await PostgresSyncDrift(db).counts(TENANT)
        assert (stored["status"], stored["disposition"]) == ("investigating", "rework")
        assert counts["quality_issues"] == 1

    _run(scenario)
