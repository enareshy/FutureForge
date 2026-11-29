"""Sync projector: corrective actions and inspections (PR 4b)."""

from __future__ import annotations

from typing import Any

import pytest

from ai_api.domain.quality import normalise_issue_key
from ai_api.domain.sync_projection import (
    Unprojectable,
    quality_action_fields,
    quality_inspection_fields,
)
from ai_api.infrastructure.sync.drift import InMemorySyncDrift
from tests.test_sync_projector_change_quality import (
    ASM,
    HOUSING,
    TENANT,
    _event,
    _issue,
    _row,
    _seed_items,
    stack,  # noqa: F401 - pytest fixture
)

MODULE = "manufacturing-quality"


def _action(**overrides: Any) -> dict[str, Any]:
    snapshot = {
        "id": 5,
        "action_ref": "CA-5",
        "code": "CAPA-001",
        "title": "Re-cast housing",
        "description": "Switch foundry",
        "action_type": "CORRECTIVE",
        "status": "IN_PROGRESS",
        "effectiveness": "",
        "due_at": "2026-12-15 00:00:00",
        "owner": "qa.lead",
        "issue_code": "NCR-001",
        "evidence": [{"name": "8D report"}, "not-a-dict", {"name": "photo"}],
    }
    snapshot.update(overrides)
    return snapshot


def _inspection(**overrides: Any) -> dict[str, Any]:
    snapshot = {
        "id": 6,
        "inspection_ref": "QN-6",
        "code": "INSP-001",
        "title": "Flange crack check",
        "requirement_text": "No cracks over 0.5 mm",
        "inspection_type": "FINAL",
        "status": "FAILED",
        "characteristic": "flange integrity",
        "sample_size": 20,
        "passed_count": 17,
        "failed_count": 3,
        "performed_at": "2026-11-21 08:00:00",
        "performed_by": "inspector.one",
        "result": {"max_crack_mm": 0.9},
        "product_item": ASM,
        "component_item": HOUSING,
        "issue_code": "NCR-001",
    }
    snapshot.update(overrides)
    return snapshot


# --- pure mapping ---------------------------------------------------------


def test_action_maps_enums_owner_and_evidence() -> None:
    mapped = quality_action_fields(_action())
    action = mapped["action"]
    assert mapped["issue_key"] == "NCR-001"
    assert (action["action_key"], action["action_type"], action["status"]) == (
        "CAPA-001",
        "corrective",
        "in_progress",
    )
    assert action["effectiveness"] == "pending"  # '' in the enterprise
    assert action["owner_user"] == "qa.lead"
    assert action["due_at"].isoformat() == "2026-12-15T00:00:00+00:00"
    assert action["evidence"] == [{"name": "8D report"}, {"name": "photo"}]
    assert action["source_ref"] == "CA-5"


def test_action_effectiveness_values_are_mapped() -> None:
    assert quality_action_fields(_action(effectiveness="NOT_EFFECTIVE"))["action"][
        "effectiveness"
    ] == ("not_effective")
    assert quality_action_fields(_action(evidence=None))["action"]["evidence"] == []


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"issue_code": None}, "no quality issue"),
        ({"code": ""}, "no code"),
        ({"status": "REOPENED"}, "unsupported quality status reopened"),
        ({"action_type": "WIDGET"}, "unsupported quality action_type widget"),
        ({"effectiveness": "MAYBE"}, "unsupported quality effectiveness maybe"),
    ],
)
def test_unprojectable_actions(overrides: dict, message: str) -> None:
    with pytest.raises(Unprojectable, match=message):
        quality_action_fields(_action(**overrides))


def test_inspection_maps_counts_result_and_references() -> None:
    mapped = quality_inspection_fields(_inspection())
    inspection = mapped["inspection"]
    assert mapped["issue_key"] == "NCR-001"
    assert mapped["product"] == ("assembly", "pump-asm")
    assert mapped["component"] == ("part", "housing")
    assert (inspection["inspection_type"], inspection["status"]) == ("final", "failed")
    assert inspection["description"] == "No cracks over 0.5 mm"
    assert (inspection["sample_size"], inspection["passed_count"], inspection["failed_count"]) == (
        20,
        17,
        3,
    )
    assert inspection["result"] == {"max_crack_mm": 0.9}
    assert inspection["performed_by"] == "inspector.one"


def test_inspection_tolerates_missing_references_and_bad_counts() -> None:
    mapped = quality_inspection_fields(
        _inspection(
            product_item=None,
            component_item=None,
            issue_code=None,
            sample_size=-1,
            passed_count="x",
            result="nope",
        )
    )
    assert (mapped["product"], mapped["component"], mapped["issue_key"]) == (None, None, None)
    inspection = mapped["inspection"]
    assert (inspection["sample_size"], inspection["passed_count"]) == (None, None)
    assert inspection["result"] == {}


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"code": ""}, "no code"),
        ({"inspection_type": "WIDGET"}, "unsupported quality inspection_type widget"),
        ({"status": "DONE"}, "unsupported quality status done"),
    ],
)
def test_unprojectable_inspections(overrides: dict, message: str) -> None:
    with pytest.raises(Unprojectable, match=message):
        quality_inspection_fields(_inspection(**overrides))


# --- projection: corrective actions -----------------------------------------------------


async def _issue_event(inbox, ref: str = "Q1", **overrides: Any) -> None:
    snapshot = _issue(**overrides)
    await inbox.record(TENANT, _event(ref, "QualityIssueCreated", snapshot, MODULE, "issue"))


async def test_corrective_action_is_linked_to_its_issue(stack) -> None:  # noqa: F811
    projector, inbox, repository = stack
    await _seed_items(inbox, ASM, HOUSING)
    await _issue_event(inbox)
    await inbox.record(TENANT, _event("C1", "CorrectiveActionChanged", _action(), MODULE, "action"))
    result = await projector.run_once()
    assert (result.projected, result.skipped, result.failed) == (4, 0, 0)

    issue = await repository.get_quality_issue_by_key(TENANT, normalise_issue_key("NCR-001"))
    action = await repository.get_quality_action_by_key(TENANT, normalise_issue_key("CAPA-001"))
    assert action["quality_issue_id"] == issue["id"]
    assert (action["action_type"], action["status"]) == ("corrective", "in_progress")
    assert action["effectiveness"] == "pending"
    assert action["owner_user"] == "qa.lead"
    assert action["source_system"] == "helix-enterprise"
    assert len(action["evidence"]) == 2
    # The quality service also links the action to its issue in the graph (`resolves`).
    edges, _ = await repository.list_graph_relationships(
        TENANT,
        entity_ids=[action["graph_entity_id"]],
        relationship_types=["resolves"],
        direction="outgoing",
        include_inactive=True,
        limit=10,
        offset=0,
    )
    assert [e["target_entity_id"] for e in edges] == [issue["graph_entity_id"]]


async def test_corrective_action_status_update_keeps_one_action(stack) -> None:  # noqa: F811
    projector, inbox, repository = stack
    await _seed_items(inbox, ASM, HOUSING)
    await _issue_event(inbox)
    first = _event("C1", "CorrectiveActionChanged", _action(), MODULE, "action")
    await inbox.record(TENANT, first)
    done = _action(status="VERIFIED", effectiveness="EFFECTIVE")
    await inbox.record(
        TENANT,
        _event("C2", "CorrectiveActionChanged", done, MODULE, "action") | {"object_id": "C1"},
    )
    await projector.run_once()
    actions, total = await repository.list_quality_actions(
        TENANT,
        quality_issue_id=None,
        status=None,
        action_type=None,
        owner_user=None,
        limit=50,
        offset=0,
    )
    assert total == 1
    assert (actions[0]["status"], actions[0]["effectiveness"]) == ("verified", "effective")


async def test_corrective_action_waits_for_its_issue(stack) -> None:  # noqa: F811
    projector, inbox, repository = stack
    projector._max_attempts = 10
    await inbox.record(TENANT, _event("C1", "CorrectiveActionChanged", _action(), MODULE, "action"))
    first = await projector.run_once()
    assert first.retried == 1
    assert "quality issue NCR-001 is not projected yet" in (await _row(inbox, "C1"))["last_error"]
    await _seed_items(inbox, ASM, HOUSING)
    await _issue_event(inbox)
    await projector.run_once()  # the issue; the action (received first) waits once more
    await projector.run_once()
    assert (await _row(inbox, "C1"))["status"] == "projected"


async def test_corrective_action_without_an_issue_is_skipped(stack) -> None:  # noqa: F811
    projector, inbox, _ = stack
    await inbox.record(
        TENANT,
        _event("C1", "CorrectiveActionChanged", _action(issue_code=None), MODULE, "action"),
    )
    assert (await projector.run_once()).skipped == 1
    assert "no quality issue" in (await _row(inbox, "C1"))["last_error"]


# --- projection: inspections -----------------------------------------------------------


async def test_inspection_is_projected_with_issue_and_items(stack) -> None:  # noqa: F811
    projector, inbox, repository = stack
    await _seed_items(inbox, ASM, HOUSING)
    await _issue_event(inbox)
    await inbox.record(
        TENANT,
        _event("I1", "QualityInspectionStatusChanged", _inspection(), MODULE, "inspection"),
    )
    result = await projector.run_once()
    assert (result.projected, result.skipped, result.failed) == (4, 0, 0)

    issue = await repository.get_quality_issue_by_key(TENANT, normalise_issue_key("NCR-001"))
    asm = await repository.get_product_item_by_key(TENANT, "assembly", "PUMP-ASM")
    housing = await repository.get_product_item_by_key(TENANT, "part", "HOUSING")
    inspection = await repository.get_quality_inspection_by_key(
        TENANT, normalise_issue_key("INSP-001")
    )
    assert inspection["quality_issue_id"] == issue["id"]
    assert (inspection["product_item_id"], inspection["component_item_id"]) == (
        asm["id"],
        housing["id"],
    )
    assert (inspection["inspection_type"], inspection["status"]) == ("final", "failed")
    assert (inspection["sample_size"], inspection["failed_count"]) == (20, 3)
    assert inspection["result"] == {"max_crack_mm": 0.9}
    assert inspection["source_system"] == "helix-enterprise"


async def test_inspection_without_issue_or_items_is_projected(stack) -> None:  # noqa: F811
    projector, inbox, repository = stack
    bare = _inspection(product_item=None, component_item=None, issue_code=None)
    await inbox.record(
        TENANT, _event("I1", "QualityInspectionRecorded", bare, MODULE, "inspection")
    )
    assert (await projector.run_once()).projected == 1
    stored = await repository.get_quality_inspection_by_key(TENANT, normalise_issue_key("INSP-001"))
    assert stored.get("quality_issue_id") is None


async def test_inspection_waits_for_its_issue_and_items(stack) -> None:  # noqa: F811
    projector, inbox, _ = stack
    projector._max_attempts = 10
    await inbox.record(
        TENANT,
        _event("I1", "QualityInspectionStatusChanged", _inspection(), MODULE, "inspection"),
    )
    await projector.run_once()
    assert "not projected yet" in (await _row(inbox, "I1"))["last_error"]
    await _seed_items(inbox, ASM, HOUSING)
    await _issue_event(inbox)
    for _ in range(3):
        await projector.run_once()
    assert (await _row(inbox, "I1"))["status"] == "projected"


async def test_inspection_with_an_unsupported_type_is_skipped(stack) -> None:  # noqa: F811
    projector, inbox, _ = stack
    bad = _inspection(inspection_type="WIDGET")
    await inbox.record(
        TENANT, _event("I1", "QualityInspectionStatusChanged", bad, MODULE, "inspection")
    )
    assert (await projector.run_once()).skipped == 1
    assert "unsupported quality inspection_type widget" in (await _row(inbox, "I1"))["last_error"]


async def test_drift_counts_include_actions_and_inspections(stack) -> None:  # noqa: F811
    projector, inbox, repository = stack
    await _seed_items(inbox, ASM, HOUSING)
    await _issue_event(inbox)
    await inbox.record(TENANT, _event("C1", "CorrectiveActionChanged", _action(), MODULE, "action"))
    await inbox.record(
        TENANT,
        _event("I1", "QualityInspectionStatusChanged", _inspection(), MODULE, "inspection"),
    )
    await projector.run_once()
    counts = await InMemorySyncDrift(repository).counts(TENANT)
    assert (counts["quality_issues"], counts["quality_actions"], counts["quality_inspections"]) == (
        1,
        1,
        1,
    )
