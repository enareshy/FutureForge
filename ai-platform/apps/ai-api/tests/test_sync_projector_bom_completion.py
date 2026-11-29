"""Sync projector: BOM substitutes, revision labels, immutable removals, not-applicable."""

from __future__ import annotations

from typing import Any

import pytest

from ai_api.domain.errors import ValidationError
from ai_api.domain.sync_projection import (
    Unprojectable,
    bom_substitute_fields,
    structure_revision_label,
)
from ai_api.infrastructure.repositories import InMemoryAiRepository
from ai_api.infrastructure.sync import InMemorySyncInbox
from ai_api.security.policies import Principal
from tests.test_sync_projector_bom import (  # noqa: F401 - `stack` is a fixture
    ASM,
    HOUSING,
    SHAFT,
    TENANT,
    _bom,
    _event,
    _line,
    _row,
    _seed_items,
    stack,
)

# --- structure revision labels -------------------------------------------


def test_structure_revision_label_is_namespaced_by_bom() -> None:
    assert structure_revision_label("EBOM-PUMP", "A1") == "EBOM-PUMP/A1"
    assert structure_revision_label("EBOM-PUMP", "A1") != structure_revision_label("EBOM-FAN", "A1")


def test_long_structure_revision_labels_are_bounded_and_stay_unique() -> None:
    first = structure_revision_label("B" * 80 + "-ONE", "A1")
    second = structure_revision_label("B" * 80 + "-TWO", "A1")
    assert len(first) <= 64
    assert len(second) <= 64
    assert first != second  # differ only in the cut-off tail, so the digest must tell them apart
    assert first == structure_revision_label("B" * 80 + "-ONE", "A1")  # deterministic


# --- substitutes -----------------------------------------------------------


def _substitute(**overrides: Any) -> dict[str, Any]:
    snapshot = {
        "id": 9,
        "bom_number": "EBOM-PUMP",
        "bom_type": "EBOM",
        "revision_number": "a1",
        "revision_status": "RELEASED",
        "root_item": ASM,
        "parent_item": None,
        "primary_item": HOUSING,
        "primary_line_ref": "LN-31",
        "primary_ref": "housing",
        "substitute_item": SHAFT,
        "substitute_ref": "shaft",
        "substitute_group": "HG1",
        "priority": 2,
        "ratio": 1.5,
        "status": "ACTIVE",
    }
    snapshot.update(overrides)
    return snapshot


def test_substitute_fields_describe_an_alternate_line() -> None:
    mapped = bom_substitute_fields(_substitute())
    assert mapped["parent"] == ("assembly", "pump-asm")
    assert mapped["child"] == ("part", "shaft")
    assert mapped["primary"] == ("part", "housing")
    assert mapped["primary_line_ref"] == "LN-31"
    assert mapped["line"]["line_key"] == "SUB-9"
    assert mapped["line"]["quantity"] == 1.5
    assert mapped["line"]["attributes"] == {"substitute_group": "HG1", "priority": 2, "ratio": 1.5}
    inactive = bom_substitute_fields(_substitute(status="INACTIVE"))
    assert inactive["line"]["line_status"] == "inactive"
    assert bom_substitute_fields(_substitute(ratio="x"))["line"]["quantity"] == 1.0


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"substitute_item": None}, "substitute is not a PDM item"),
        ({"primary_item": None}, "no resolvable primary item"),
        ({"parent_item": None, "root_item": None}, "no resolvable parent"),
        ({"id": None}, "no id"),
        ({"revision_number": ""}, "no revision_number"),
    ],
)
def test_unresolvable_substitutes_are_unprojectable(overrides: dict, message: str) -> None:
    with pytest.raises(Unprojectable, match=message):
        bom_substitute_fields(_substitute(**overrides))


async def _lines(repository: InMemoryAiRepository, header_id: int) -> list[dict[str, Any]]:
    lines, _ = await repository.list_bom_lines(
        TENANT,
        header_id=header_id,
        parent_revision_id=None,
        child_item_id=None,
        active_only=False,
        limit=50,
        offset=0,
    )
    return lines


async def _seed_structure(inbox: InMemorySyncInbox) -> None:
    await _seed_items(inbox, ASM, HOUSING, SHAFT)
    await inbox.record(TENANT, _event("B1", "BomCreated", _bom(), object_type="bom"))
    await inbox.record(TENANT, _event("L1", "BomLineAdded", _line()))


def _sub_event(ref: str, event_type: str, snapshot: dict) -> dict[str, Any]:
    return _event(ref, event_type, snapshot, object_type="bom_substitute", object_id="9")


async def test_substitute_becomes_an_alternate_line_of_the_primary(stack) -> None:  # noqa: F811
    projector, inbox, repository = stack
    await _seed_structure(inbox)
    await inbox.record(TENANT, _sub_event("S1", "BomSubstituteAdded", _substitute()))
    result = await projector.run_once()
    assert (result.projected, result.skipped, result.failed) == (6, 0, 0)

    header = await repository.get_bom_header_by_key(TENANT, "EBOM", "ebom-pump")
    primary = await repository.get_bom_line_by_key(TENANT, header["id"], "ln-31")
    alternate = await repository.get_bom_line_by_key(TENANT, header["id"], "sub-9")
    housing = await repository.get_product_item_by_key(TENANT, "part", "HOUSING")
    shaft = await repository.get_product_item_by_key(TENANT, "part", "SHAFT")
    assert alternate["child_item_id"] == shaft["id"]
    assert alternate["substitute_for_item_id"] == housing["id"]
    assert alternate["alternate_of_line_id"] == primary["id"]
    assert alternate["parent_revision_id"] == primary["parent_revision_id"]
    assert alternate["attributes"]["substitute_group"] == "HG1"
    assert len(await _lines(repository, header["id"])) == 2


async def test_substitute_waits_for_its_primary_line(stack) -> None:  # noqa: F811
    projector, inbox, repository = stack
    await _seed_items(inbox, ASM, HOUSING, SHAFT)
    await inbox.record(TENANT, _event("B1", "BomCreated", _bom(), object_type="bom"))
    await inbox.record(TENANT, _sub_event("S1", "BomSubstituteAdded", _substitute()))
    first = await projector.run_once()
    assert first.retried == 1
    assert "primary line LN-31 is not projected yet" in (await _row(inbox, "S1"))["last_error"]

    await inbox.record(TENANT, _event("L1", "BomLineAdded", _line()))
    await projector.run_once()  # projects the primary line; the substitute is still waiting
    await projector.run_once()  # now it converges
    assert (await _row(inbox, "S1"))["status"] == "projected"
    header = await repository.get_bom_header_by_key(TENANT, "EBOM", "ebom-pump")
    assert await repository.get_bom_line_by_key(TENANT, header["id"], "sub-9") is not None


async def test_revision_level_substitute_has_no_alternate_link(stack) -> None:  # noqa: F811
    projector, inbox, repository = stack
    await _seed_items(inbox, ASM, HOUSING, SHAFT)
    await inbox.record(TENANT, _event("B1", "BomCreated", _bom(), object_type="bom"))
    snapshot = _substitute(primary_line_ref=None)
    await inbox.record(TENANT, _sub_event("S1", "BomSubstituteAdded", snapshot))
    await projector.run_once()
    header = await repository.get_bom_header_by_key(TENANT, "EBOM", "ebom-pump")
    alternate = await repository.get_bom_line_by_key(TENANT, header["id"], "sub-9")
    assert alternate["alternate_of_line_id"] is None
    assert alternate["substitute_for_item_id"] is not None


async def test_removed_substitute_deletes_the_alternate_line(stack) -> None:  # noqa: F811
    projector, inbox, repository = stack
    await _seed_structure(inbox)
    await inbox.record(TENANT, _sub_event("S1", "BomSubstituteAdded", _substitute()))
    await projector.run_once()
    removal = {"removed": True, "line_ref": "SUB-9", "bom_number": "EBOM-PUMP", "bom_type": "EBOM"}
    await inbox.record(TENANT, _sub_event("S2", "BomSubstituteRemoved", removal))
    assert (await projector.run_once()).projected == 1
    header = await repository.get_bom_header_by_key(TENANT, "EBOM", "ebom-pump")
    assert await repository.get_bom_line_by_key(TENANT, header["id"], "sub-9") is None
    assert await repository.get_bom_line_by_key(TENANT, header["id"], "ln-31") is not None


# --- removal under an immutable header --------------------------------------


async def _obsolete_bom_with_line(stack):  # noqa: F811
    projector, inbox, repository = stack
    await _seed_items(inbox, ASM, HOUSING)
    obsolete = _bom(status="OBSOLETE")
    await inbox.record(TENANT, _event("B1", "BomCreated", obsolete, object_type="bom"))
    await inbox.record(TENANT, _event("L1", "BomLineAdded", _line()))
    await projector.run_once()
    header = await repository.get_bom_header_by_key(TENANT, "EBOM", "ebom-pump")
    assert header["lifecycle_status"] == "obsolete"
    assert await repository.get_bom_line_by_key(TENANT, header["id"], "ln-31") is not None
    return header


async def test_removal_is_mirrored_even_when_the_ai_header_is_immutable(stack) -> None:  # noqa: F811
    projector, inbox, repository = stack
    header = await _obsolete_bom_with_line(stack)
    removal = {"removed": True, "line_ref": "LN-31", "bom_number": "EBOM-PUMP", "bom_type": "EBOM"}
    await inbox.record(TENANT, _event("X1", "BomLineRemoved", removal, object_id="31x"))
    result = await projector.run_once()
    assert (result.projected, result.failed) == (1, 0)
    assert await repository.get_bom_line_by_key(TENANT, header["id"], "ln-31") is None


async def test_the_api_service_still_enforces_the_immutability_guard(stack) -> None:  # noqa: F811
    projector, _inbox, repository = stack
    header = await _obsolete_bom_with_line(stack)
    line = await repository.get_bom_line_by_key(TENANT, header["id"], "ln-31")
    user = Principal(
        user_id="u", username="u", tenant_id=TENANT, permissions=frozenset({"*:*"}), actor_id=1
    )
    with pytest.raises(ValidationError, match="immutable"):
        await projector._products.delete_line(user, int(line["id"]))  # default keeps the guard


# --- explicitly not applicable ---------------------------------------------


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
    stack,  # noqa: F811
    event_type: str,
    reason: str,
) -> None:
    projector, inbox, _ = stack
    await inbox.record(TENANT, _event("N1", event_type, {"id": 1}, object_type="bom_baseline"))
    result = await projector.run_once()
    assert (result.skipped, result.failed, result.retried) == (1, 0, 0)
    row = await _row(inbox, "N1")
    assert row["status"] == "skipped"
    assert row["last_error"].startswith("not applicable:")
    assert reason in row["last_error"]
