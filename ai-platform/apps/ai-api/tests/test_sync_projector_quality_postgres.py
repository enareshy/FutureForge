"""Real PostgreSQL coverage for corrective-action and inspection projection (PR 4b)."""

from __future__ import annotations

from typing import Any

import pytest

from ai_api.domain.quality import normalise_issue_key
from ai_api.infrastructure.db import tenant_scope
from ai_api.infrastructure.sync.drift import PostgresSyncDrift
from tests.test_sync_projector_change_postgres import ISSUE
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

ACTION: dict[str, Any] = {
    "id": 5,
    "action_ref": "CA-5",
    "code": "PG-CAPA-1",
    "title": "Re-cast part",
    "description": "Switch foundry",
    "action_type": "CORRECTIVE",
    "status": "IN_PROGRESS",
    "effectiveness": "",
    "due_at": "2026-12-15 00:00:00",
    "owner": "qa.lead",
    "issue_code": "PG-NCR-1",
    "evidence": [{"name": "8D report"}],
}
INSPECTION: dict[str, Any] = {
    "id": 6,
    "inspection_ref": "QN-6",
    "code": "PG-INSP-1",
    "title": "Flange check",
    "requirement_text": "No cracks over 0.5 mm",
    "inspection_type": "FINAL",
    "status": "FAILED",
    "characteristic": "flange",
    "sample_size": 20,
    "passed_count": 17,
    "failed_count": 3,
    "performed_at": "2026-11-21 08:00:00",
    "performed_by": "inspector.one",
    "result": {"max_crack_mm": 0.9},
    "product_item": ASM,
    "component_item": PART,
    "issue_code": "PG-NCR-1",
}
MODULE = "manufacturing-quality"


def test_actions_and_inspections_are_projected_and_counted_on_postgres() -> None:
    async def scenario(projector, inbox, repository, db) -> None:
        await _record(inbox, TENANT, _event("QI1", "PdmItemCreated", _item(ASM, 1)))
        await _record(inbox, TENANT, _event("QI2", "PdmItemCreated", _item(PART, 2)))
        issue = _event("QIS", "QualityIssueCreated", ISSUE, source_module=MODULE)
        await _record(inbox, TENANT, issue)
        action = _event("QAC", "CorrectiveActionChanged", ACTION, source_module=MODULE)
        await _record(inbox, TENANT, action)
        inspection = _event(
            "QIN", "QualityInspectionStatusChanged", INSPECTION, source_module=MODULE
        )
        await _record(inbox, TENANT, inspection)
        # An action whose issue never arrives must wait, not fail the batch.
        orphan = {**ACTION, "code": "PG-CAPA-2", "issue_code": "PG-NO-SUCH-ISSUE"}
        await _record(
            inbox, TENANT, _event("QOR", "CorrectiveActionChanged", orphan, source_module=MODULE)
        )

        result = await projector.run_once(limit=200)
        assert result.failed == 0, result.errors
        assert result.retried == 1
        with tenant_scope(TENANT):
            issue_row = await repository.get_quality_issue_by_key(
                TENANT, normalise_issue_key("PG-NCR-1")
            )
            action_row = await repository.get_quality_action_by_key(
                TENANT, normalise_issue_key("PG-CAPA-1")
            )
            inspection_row = await repository.get_quality_inspection_by_key(
                TENANT, normalise_issue_key("PG-INSP-1")
            )
            part = await repository.get_product_item_by_key(TENANT, "part", "PG-PART")
            counts = await PostgresSyncDrift(db).counts(TENANT)
        assert action_row["quality_issue_id"] == issue_row["id"]
        assert (action_row["action_type"], action_row["status"]) == ("corrective", "in_progress")
        assert action_row["effectiveness"] == "pending"
        assert action_row["owner_user"] == "qa.lead"
        assert inspection_row["quality_issue_id"] == issue_row["id"]
        assert inspection_row["component_item_id"] == part["id"]
        assert (inspection_row["inspection_type"], inspection_row["status"]) == ("final", "failed")
        assert inspection_row["result"] == {"max_crack_mm": 0.9}
        assert counts["quality_issues"] == 1
        assert counts["quality_actions"] == 1
        assert counts["quality_inspections"] == 1

        # A status update upserts the same records.
        done = {**ACTION, "status": "VERIFIED", "effectiveness": "EFFECTIVE"}
        await _record(
            inbox, TENANT, _event("QAD", "CorrectiveActionChanged", done, source_module=MODULE)
        )
        passed = {**INSPECTION, "status": "PASSED", "failed_count": 0, "passed_count": 20}
        await _record(
            inbox,
            TENANT,
            _event("QIP", "QualityInspectionStatusChanged", passed, source_module=MODULE),
        )
        await projector.run_once(limit=200)
        with tenant_scope(TENANT):
            action_row = await repository.get_quality_action_by_key(
                TENANT, normalise_issue_key("PG-CAPA-1")
            )
            inspection_row = await repository.get_quality_inspection_by_key(
                TENANT, normalise_issue_key("PG-INSP-1")
            )
            counts = await PostgresSyncDrift(db).counts(TENANT)
        assert (action_row["status"], action_row["effectiveness"]) == ("verified", "effective")
        assert (inspection_row["status"], inspection_row["failed_count"]) == ("passed", 0)
        assert counts["quality_actions"] == 1
        assert counts["quality_inspections"] == 1

    _run(scenario)
