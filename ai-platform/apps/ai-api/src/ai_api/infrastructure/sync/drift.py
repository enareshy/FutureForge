"""Counts of AI records that originate from the enterprise sync, for the drift report.

Only records stamped with ``source_system = 'helix-enterprise'`` are counted, so anything created
directly in the AI platform never shows up as drift. Counts are per tenant and exclude deleted or
archived records, matching what the enterprise counts as "present".
"""

from __future__ import annotations

from typing import Any, Protocol

from ai_api.config.settings import Settings
from ai_api.domain.sync_projection import SOURCE_SYSTEM

KINDS = (
    "items",
    "bom_headers",
    "bom_lines",
    "bom_substitutes",
    "change_requests",
    "change_orders",
    "change_affected",
    "quality_issues",
    "quality_actions",
    "quality_inspections",
    "mes_nodes",
    "mes_resources",
    "mes_plans",
    "mes_work_orders",
    "mes_lots",
    "mes_serials",
    "mes_executions",
    "mes_service_requests",
    "mes_dispatch_lists",
    "mes_vendors",
    "mes_sourcing_events",
    "mes_purchase_agreements",
    "proc_requisitions",
    "proc_orders",
    "proc_invoices",
)

# Drift kind -> the graph entity type MES records are projected to (live ones only: a deleted or
# scrapped record is kept archived for history and is not counted, as on the enterprise side).
_MES_ENTITY_TYPES = {
    "mes_nodes": "mes_factory_node",
    "mes_resources": "mes_resource",
    "mes_plans": "mes_process_plan",
    "mes_work_orders": "mes_work_order",
    "mes_lots": "mes_lot",
    "mes_serials": "mes_serial",
    "mes_executions": "mes_operation_execution",
    "mes_service_requests": "mes_service_request",
    "mes_dispatch_lists": "mes_dispatch_list",
    "mes_vendors": "mes_vendor",
    "mes_sourcing_events": "mes_sourcing_event",
    "mes_purchase_agreements": "mes_purchase_agreement",
    "proc_requisitions": "proc_requisition",
    "proc_orders": "proc_order",
    "proc_invoices": "proc_invoice",
}


class SyncDrift(Protocol):
    async def counts(self, tenant_id: int) -> dict[str, int]: ...


class InMemorySyncDrift:
    """Test / local-dev counts, read from the in-memory repository's collections."""

    def __init__(self, repository: Any = None) -> None:
        self._repository = repository

    def _rows(self, name: str) -> list[dict[str, Any]]:
        return list(getattr(self._repository, name, []) or [])

    async def counts(self, tenant_id: int) -> dict[str, int]:
        def mine(name: str) -> list[dict[str, Any]]:
            return [
                row
                for row in self._rows(name)
                if row.get("tenant_id") == tenant_id
                and row.get("source_system") == SOURCE_SYSTEM
                and row.get("deleted_at") is None
            ]

        lines = mine("_bom_lines")
        alternates = [line for line in lines if str(line.get("line_key", "")).startswith("sub-")]
        entities = mine("_graph_entities")
        return {
            "items": sum(
                1 for r in mine("_product_items") if r.get("lifecycle_status") != "archived"
            ),
            "bom_headers": len(mine("_bom_headers")),
            "bom_lines": len(lines) - len(alternates),
            "bom_substitutes": len(alternates),
            "change_requests": sum(1 for e in entities if e.get("entity_type") == "change_request"),
            "change_orders": sum(
                1 for e in entities if e.get("entity_type") == "engineering_change"
            ),
            "change_affected": sum(
                1 for r in mine("_graph_relationships") if r.get("relationship_type") == "affects"
            ),
            "quality_issues": len(mine("_quality_issues")),
            "quality_actions": len(mine("_quality_actions")),
            "quality_inspections": len(mine("_quality_inspections")),
            **{
                kind: sum(
                    1
                    for e in entities
                    if e.get("entity_type") == entity_type
                    and e.get("lifecycle_status") != "archived"
                )
                for kind, entity_type in _MES_ENTITY_TYPES.items()
            },
        }


class PostgresSyncDrift:
    def __init__(self, db: Any) -> None:
        self._db = db

    async def counts(self, tenant_id: int) -> dict[str, int]:
        row = await self._db.fetchrow(
            """
            SELECT
              (SELECT count(*) FROM ai.product_items
                WHERE tenant_id = $1 AND source_system = $2 AND deleted_at IS NULL
                  AND lifecycle_status <> 'archived') AS items,
              (SELECT count(*) FROM ai.bom_headers
                WHERE tenant_id = $1 AND source_system = $2 AND deleted_at IS NULL) AS bom_headers,
              (SELECT count(*) FROM ai.bom_lines
                WHERE tenant_id = $1 AND source_system = $2 AND deleted_at IS NULL
                  AND line_key NOT LIKE 'sub-%') AS bom_lines,
              (SELECT count(*) FROM ai.bom_lines
                WHERE tenant_id = $1 AND source_system = $2 AND deleted_at IS NULL
                  AND line_key LIKE 'sub-%') AS bom_substitutes,
              (SELECT count(*) FROM ai.graph_entities
                WHERE tenant_id = $1 AND source_system = $2 AND deleted_at IS NULL
                  AND entity_type = 'change_request') AS change_requests,
              (SELECT count(*) FROM ai.graph_entities
                WHERE tenant_id = $1 AND source_system = $2 AND deleted_at IS NULL
                  AND entity_type = 'engineering_change') AS change_orders,
              (SELECT count(*) FROM ai.graph_relationships
                WHERE tenant_id = $1 AND source_system = $2 AND deleted_at IS NULL
                  AND relationship_type = 'affects') AS change_affected,
              (SELECT count(*) FROM ai.quality_issues
                WHERE tenant_id = $1 AND source_system = $2
                  AND deleted_at IS NULL) AS quality_issues,
              (SELECT count(*) FROM ai.quality_actions
                WHERE tenant_id = $1 AND source_system = $2
                  AND deleted_at IS NULL) AS quality_actions,
              (SELECT count(*) FROM ai.quality_inspections
                WHERE tenant_id = $1 AND source_system = $2
                  AND deleted_at IS NULL) AS quality_inspections
            """,
            tenant_id,
            SOURCE_SYSTEM,
        )
        counts = {kind: int(row[kind]) for kind in KINDS[:10]} if row else {}
        mes = await self._db.fetch(
            """
            SELECT entity_type, count(*) AS c FROM ai.graph_entities
            WHERE tenant_id = $1 AND source_system = $2 AND deleted_at IS NULL
              AND lifecycle_status <> 'archived' AND entity_type = ANY($3::text[])
            GROUP BY entity_type
            """,
            tenant_id,
            SOURCE_SYSTEM,
            list(_MES_ENTITY_TYPES.values()),
        )
        by_type = {r["entity_type"]: int(r["c"]) for r in mes}
        for kind in KINDS[:10]:
            counts.setdefault(kind, 0)
        for kind, entity_type in _MES_ENTITY_TYPES.items():
            counts[kind] = by_type.get(entity_type, 0)
        return counts


def build_sync_drift(settings: Settings) -> SyncDrift:
    if settings.ai_repository == "memory":
        return InMemorySyncDrift()
    from ai_api.infrastructure.db import PostgresDatabase

    return PostgresSyncDrift(PostgresDatabase(settings))
