"""Unprompted proposals: the AI notices something and proposes a fix for a person to approve.

The scanner looks at what is already synced into the AI platform and raises proposals through the
same controlled lifecycle as a person would (``CopilotActionService``): inert until approved, then
applied with the executing user's own permissions. It never executes or approves anything.

Two rules, both derived from the synced graph (nothing is guessed):

* **Open change orders.** For an order still in DRAFT or IN_REVIEW, any item that uses an affected
  part (BOM where-used, one level) but is not on the order yet is proposed as an affected item.
* **Serious open quality issues.** A HIGH or CRITICAL issue that is still open and has no corrective
  action is proposed a corrective action.

Proposals are deduplicated by the operation hash, so a rule that keeps firing (or one a person
rejected) does not raise the same proposal twice. Each run is capped so a large backlog cannot flood
the approvers.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from ai_api.application.services.copilot_actions import CopilotActionService
from ai_api.application.services.enterprise_actions import (
    ACTION_CHANGE_ADD_AFFECTED_ITEM,
    ACTION_QUALITY_CREATE_CORRECTIVE_ACTION,
    change_order_target,
    quality_issue_target,
)
from ai_api.application.services.graph_query_service import GraphQueryService
from ai_api.application.services.graph_service import GraphService
from ai_api.application.services.quality_service import QualityService
from ai_api.security.policies import Principal
from ai_api.telemetry.logging import get_logger

logger = get_logger("proposal.scanner")

SCANNER_NAME = "ai-assistant"
SCANNER_PERMISSIONS = frozenset(
    {
        "iam.graph.entities:read",
        "iam.manufacturing-quality.quality:read",
        "iam.pdm.items:read",
    }
)
OPEN_ORDER_STATUSES = frozenset({"DRAFT", "IN_REVIEW"})
SERIOUS_SEVERITIES = ("high", "critical")
PART_TYPES = frozenset({"part", "assembly", "product", "component"})
MAX_PER_ORDER = 5
MAX_PER_RUN = 25


def scanner_principal(tenant_id: int) -> Principal:
    return Principal(
        user_id=SCANNER_NAME,
        username=SCANNER_NAME,
        tenant_id=tenant_id,
        permissions=SCANNER_PERMISSIONS,
        auth_source="system",
    )


@dataclass
class ScanResult:
    proposed: int = 0
    duplicates: int = 0
    errors: list[str] = field(default_factory=list)


def _access(object_type: str, record: dict[str, Any]) -> tuple[str, str] | None:
    """The (type, enterprise id) a proposal is about, so the reader's department scope applies."""

    external = record.get("external_id")
    return (object_type, str(external)) if external else None


def _item_key(entity: dict[str, Any]) -> str:
    return str((entity.get("properties") or {}).get("item_key") or "").strip()


class ProposalScanner:
    def __init__(
        self,
        *,
        graph: GraphService,
        graph_query: GraphQueryService,
        quality: QualityService | None,
        actions: CopilotActionService,
    ) -> None:
        self._graph = graph
        self._query = graph_query
        self._quality = quality
        self._actions = actions

    async def scan_tenant(self, tenant_id: int) -> ScanResult:
        principal = scanner_principal(tenant_id)
        result = ScanResult()
        for rule in (self._open_orders, self._serious_issues):
            try:
                await rule(principal, result)
            except Exception as exc:  # noqa: BLE001 - one rule failing must not stop the other
                result.errors.append(f"{rule.__name__}: {str(exc)[:200]}")
                logger.warning(
                    "proposal.scan_rule_failed", rule=rule.__name__, error=str(exc)[:300]
                )
        return result

    async def _propose(
        self,
        principal: Principal,
        result: ScanResult,
        *,
        action_type: str,
        target: str,
        summary: str,
        expected_effect: str,
        arguments: dict[str, Any],
        access: tuple[str, str] | None = None,
    ) -> None:
        if result.proposed >= MAX_PER_RUN:
            return
        outcome = await self._actions.propose(
            principal,
            action_type=action_type,
            target=target,
            summary=summary,
            expected_effect=expected_effect,
            arguments=arguments,
            system_requester=SCANNER_NAME,
            access=access,
        )
        if outcome.get("duplicate"):
            result.duplicates += 1
        else:
            result.proposed += 1

    # --- Rule 1: consumers of an affected part that are not on the open order ------------------
    async def _open_orders(self, principal: Principal, result: ScanResult) -> None:
        orders, _ = await self._graph.list_entities(
            principal,
            entity_types=["engineering_change"],
            query=None,
            lifecycle_status="active",
            source_system=None,
            limit=100,
            offset=0,
        )
        for order in orders:
            status = str((order.get("properties") or {}).get("status") or "").upper()
            order_ref = str(order.get("source_ref") or "").strip()
            if status not in OPEN_ORDER_STATUSES or not order_ref:
                continue
            impact = await self._query.change_impact(principal, order["id"], max_depth=1)
            affected = [item["entity"] for item in impact["affected"]]
            on_order = {_item_key(e).lower() for e in affected if _item_key(e)}
            raised = 0
            for part in (e for e in affected if e.get("entity_type") in PART_TYPES):
                if raised >= MAX_PER_ORDER:
                    break
                used = await self._query.where_used(principal, part["id"], max_depth=1)
                for entry in used["used_by"]:
                    consumer = entry["entity"]
                    key = _item_key(consumer)
                    if (
                        not key
                        or key.lower() in on_order
                        or consumer.get("entity_type") not in PART_TYPES
                        or raised >= MAX_PER_ORDER
                    ):
                        continue
                    via = _item_key(part) or part["stable_key"]
                    on_order.add(key.lower())
                    raised += 1
                    await self._propose(
                        principal,
                        result,
                        action_type=ACTION_CHANGE_ADD_AFFECTED_ITEM,
                        target=change_order_target(order_ref),
                        summary=f"Add {key} to {order.get('name') or order_ref} as affected",
                        expected_effect=f"{key} is listed as an affected item (new revision).",
                        arguments={
                            "order_ref": order_ref,
                            "object_type": "pdm_item",
                            "object_id": key,
                            "disposition": "NEW_REVISION",
                            "notes": f"Raised by the AI assistant: uses {via}, "
                            "which this change affects.",
                        },
                        access=_access("change_order", order),
                    )

    # --- Rule 2: serious open quality issues without a corrective action -----------------------
    async def _serious_issues(self, principal: Principal, result: ScanResult) -> None:
        if self._quality is None:
            return
        for severity in SERIOUS_SEVERITIES:
            issues, _ = await self._quality.list_issues(
                principal,
                status="open",
                severity=severity,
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
            for issue in issues:
                issue_ref = str(issue.get("source_ref") or "").strip()
                if not issue_ref:
                    continue
                existing, total = await self._quality.list_actions(
                    principal,
                    quality_issue_id=issue["id"],
                    status=None,
                    action_type=None,
                    owner_user=None,
                    limit=1,
                    offset=0,
                )
                if total or existing:
                    continue
                title = str(issue.get("title") or issue.get("issue_key") or issue_ref)
                await self._propose(
                    principal,
                    result,
                    action_type=ACTION_QUALITY_CREATE_CORRECTIVE_ACTION,
                    target=quality_issue_target(issue_ref),
                    summary=f"Open a corrective action for {severity} issue {title}",
                    expected_effect="A corrective action is opened on the quality issue.",
                    arguments={
                        "issue_ref": issue_ref,
                        "title": f"Investigate and correct: {title}"[:200],
                        "action_type": "CORRECTIVE",
                    },
                    access=_access("quality_issue", issue),
                )
