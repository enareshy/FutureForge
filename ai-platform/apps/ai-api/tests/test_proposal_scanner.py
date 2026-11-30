"""Unprompted proposals: the scanner raises inert proposals from the synced graph."""

# ruff: noqa: F811

from __future__ import annotations

from typing import Any

import pytest

from ai_api.application.services.audit_service import AuditService
from ai_api.application.services.copilot_actions import CopilotActionService
from ai_api.application.services.enterprise_actions import EnterpriseActionExecutor
from ai_api.application.services.governance_service import GovernanceService
from ai_api.application.services.graph_query_service import GraphQueryService
from ai_api.application.services.graph_service import GraphService
from ai_api.application.services.proposal_scanner import (
    MAX_PER_ORDER,
    SCANNER_NAME,
    ProposalScanner,
    scanner_principal,
)
from ai_api.config.settings import get_settings
from ai_api.infrastructure.repositories import InMemoryAiRepository
from ai_api.schemas.graph import GraphRelationshipCreate
from ai_api.security.access_control import AccessControl
from ai_api.security.policies import Policy, Principal
from tests.test_sync_projector_change_quality import (
    HOUSING,
    TENANT,
    _affected,
    _event,
    _issue,
    _order,
    _seed_items,
    stack,  # noqa: F401 - pytest fixture
)

PRODUCT = {"item_number": "pump-prod", "item_type": "PRODUCT"}


def _scanner(repository: InMemoryAiRepository, quality=None):
    audit = AuditService(repository)
    graph = GraphService(
        repository=repository,
        audit=audit,
        access=AccessControl(),
        governance=GovernanceService(repository),
    )
    actions = CopilotActionService(
        repository=repository,
        audit=audit,
        policy=Policy(),
        settings=get_settings(),
        executor=EnterpriseActionExecutor(get_settings()),
    )
    query = GraphQueryService(repository=repository, graph=graph, audit=audit)
    return ProposalScanner(graph=graph, graph_query=query, quality=quality, actions=actions), graph


async def _project_order(stack, *, status: str = "DRAFT", consumers: bool = True):  # noqa: F811
    projector, inbox, repository = stack
    await _seed_items(inbox, HOUSING, PRODUCT)
    await inbox.record(
        TENANT,
        _event("O1", "ChangeOrderCreated", _order(status=status), "change", "change_order"),
    )
    await inbox.record(
        TENANT, _event("A1", "ChangeAffectedItemAdded", _affected(), "change", "change_order")
    )
    result = await projector.run_once()
    assert result.failed == 0, result.errors
    return repository


async def _use(graph: GraphService, repository, parent_key: str, parent_type: str) -> None:
    parent = await repository.get_product_item_by_key(TENANT, parent_type, parent_key)
    housing = await repository.get_product_item_by_key(TENANT, "part", "HOUSING")
    admin = Principal(
        user_id="t", username="t", tenant_id=TENANT, actor_id=1, permissions=frozenset({"*:*"})
    )
    await graph.create_relationship(
        admin,
        GraphRelationshipCreate(
            relationship_type="contains",
            source_entity_id=parent["graph_entity_id"],
            target_entity_id=housing["graph_entity_id"],
        ),
    )


async def _proposals(repository) -> list[dict[str, Any]]:
    rows, _ = await repository.list_copilot_actions(
        TENANT, status=None, conversation_id=None, limit=100, offset=0
    )
    return rows


async def test_an_open_order_gets_a_proposal_for_a_consumer_of_an_affected_part(stack) -> None:  # noqa: F811
    repository = await _project_order(stack)
    scanner, graph = _scanner(repository)
    await _use(graph, repository, "PUMP-PROD", "product")

    result = await scanner.scan_tenant(TENANT)
    assert (result.proposed, result.errors) == (1, [])
    (proposal,) = await _proposals(repository)
    assert proposal["action_type"] == "change.add_affected_item"
    assert proposal["target"] == "change_order:ECO-3"
    assert proposal["arguments"]["object_id"] == "PUMP-PROD"
    assert proposal["status"] == "proposed"
    assert proposal["requested_by"] is None
    assert proposal["requested_by_name"] == SCANNER_NAME


async def test_rerunning_does_not_duplicate_and_a_rejection_sticks(stack) -> None:  # noqa: F811
    repository = await _project_order(stack)
    scanner, graph = _scanner(repository)
    await _use(graph, repository, "PUMP-PROD", "product")
    await scanner.scan_tenant(TENANT)

    again = await scanner.scan_tenant(TENANT)
    assert (again.proposed, again.duplicates) == (0, 1)

    (proposal,) = await _proposals(repository)
    await repository.decide_copilot_action(
        TENANT,
        proposal["id"],
        status="rejected",
        reviewer_actor_id=9,
        reviewer_name="reviewer",
        reason="not needed",
    )
    after_reject = await scanner.scan_tenant(TENANT)
    assert (after_reject.proposed, after_reject.duplicates) == (0, 1)
    assert len(await _proposals(repository)) == 1


async def test_a_closed_order_or_an_item_already_on_the_order_gets_nothing(stack) -> None:  # noqa: F811
    repository = await _project_order(stack, status="RELEASED")
    scanner, graph = _scanner(repository)
    await _use(graph, repository, "PUMP-PROD", "product")
    assert (await scanner.scan_tenant(TENANT)).proposed == 0
    assert await _proposals(repository) == []


async def test_nothing_is_proposed_when_no_consumer_exists(stack) -> None:  # noqa: F811
    repository = await _project_order(stack)
    scanner, _ = _scanner(repository)
    assert (await scanner.scan_tenant(TENANT)).proposed == 0


async def test_a_serious_open_issue_without_actions_gets_a_corrective_action_proposal(
    stack,
) -> None:  # noqa: F811
    projector, inbox, repository = stack
    await _seed_items(inbox, HOUSING)
    await inbox.record(
        TENANT,
        _event(
            "Q1",
            "QualityIssueCreated",
            _issue(product_item=None),
            "manufacturing-quality",
            "issue",
        ),
    )
    await projector.run_once()
    quality = projector._quality  # noqa: SLF001 - the same service the projector uses
    scanner, _ = _scanner(repository, quality=quality)

    result = await scanner.scan_tenant(TENANT)
    assert result.errors == []
    proposals = [p for p in await _proposals(repository) if p["action_type"].startswith("quality.")]
    assert len(proposals) == 1
    assert proposals[0]["target"] == "quality_issue:QI-4"
    assert proposals[0]["arguments"]["issue_ref"] == "QI-4"
    assert proposals[0]["requested_by_name"] == SCANNER_NAME


async def test_the_scanner_principal_is_read_only_and_not_a_person() -> None:
    principal = scanner_principal(TENANT)
    assert principal.actor_id is None
    assert all(p.endswith(":read") for p in principal.permissions)
    assert MAX_PER_ORDER >= 1


async def test_scanner_proposals_cannot_be_approved_by_the_scanner_name() -> None:
    repository = InMemoryAiRepository()
    actions = CopilotActionService(
        repository=repository,
        audit=AuditService(repository),
        policy=Policy(),
        settings=get_settings(),
        executor=EnterpriseActionExecutor(get_settings()),
    )
    proposed = await actions.propose(
        scanner_principal(TENANT),
        action_type="change.create_request",
        target="change_requests",
        summary="x",
        arguments={"title": "t"},
        system_requester=SCANNER_NAME,
    )
    with pytest.raises(Exception):  # noqa: B017 - any refusal is the point
        await actions.approve(scanner_principal(TENANT), proposed["id"], "self-approval")


async def test_graph_tenants_are_listed_for_the_worker(stack) -> None:
    repository = await _project_order(stack)
    assert await repository.list_graph_tenant_ids(limit=10) == [TENANT]
    assert await repository.list_graph_tenant_ids(limit=10, after_tenant_id=TENANT) == []
