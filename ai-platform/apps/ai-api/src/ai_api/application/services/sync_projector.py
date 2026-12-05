"""Applies events recorded in ``ai.sync_inbox`` to the AI product/graph tables.

Flow per claimed row: skip if a later event for the same object is already projected (ordering),
map the snapshot (pure functions in ``domain.sync_projection``), then reuse ``ProductService`` so
validation, graph linking, audit and events are the same code paths the API uses. Outcomes:

* ``projected``  applied
* ``skipped``    valid but not mapped (e.g. DOCUMENT items), or superseded by a later event
* ``received``   retry later (a prerequisite such as the parent item is not projected yet)
* ``failed``     exhausted ``max_attempts`` or hit an unexpected error repeatedly

Run a **single replica**: events for one object are applied in inbox order by one worker, and the
"later event already projected" guard only protects against late arrival, not concurrent writers.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from ai_api.application.ports import AiRepository
from ai_api.application.services.graph_service import GraphService
from ai_api.application.services.product_service import ProductService
from ai_api.application.services.quality_service import QualityService
from ai_api.domain.product import normalise_item_key, normalise_key
from ai_api.domain.quality import normalise_issue_key
from ai_api.domain.sync_projection import (
    AFFECTS,
    BOM_EVENTS,
    BOM_LINE_EVENTS,
    BOM_LINE_REMOVED,
    BOM_REVISION_EVENTS,
    BOM_SUBSTITUTE_ADDED,
    BOM_SUBSTITUTE_REMOVED,
    CHANGE_AFFECTED_EVENTS,
    CHANGE_ORDER_EVENTS,
    CHANGE_REQUEST_EVENTS,
    ITEM_DELETED,
    ITEM_EVENTS,
    MES_AGREEMENT_EVENTS,
    PROC_INVOICE,
    PROC_INVOICE_EVENTS,
    PROC_ORDER,
    PROC_ORDER_EVENTS,
    PROC_REQUISITION,
    PROC_REQUISITION_EVENTS,
    MES_DELETED_EVENTS,
    MES_DISPATCH_EVENTS,
    MES_EXECUTION_EVENTS,
    MES_LOT,
    MES_LOT_EVENTS,
    MES_NODE,
    MES_NODE_EVENTS,
    MES_ORDER,
    MES_ORDER_EVENTS,
    MES_PLAN,
    MES_PLAN_EVENTS,
    MES_RESOURCE,
    MES_RESOURCE_EVENTS,
    MES_SERIAL,
    MES_SERIAL_EVENTS,
    MES_SERVICE_EVENTS,
    MES_SOURCING,
    MES_SOURCING_EVENTS,
    MES_VENDOR,
    MES_VENDOR_EVENTS,
    NOT_APPLICABLE,
    ORDER_ENTITY_TYPE,
    PROJECTED_EVENTS,
    QUALITY_ACTION_EVENTS,
    QUALITY_INSPECTION_EVENTS,
    QUALITY_ISSUE_EVENTS,
    REVISION_EVENTS,
    SOURCE_SYSTEM,
    Deferred,
    Unprojectable,
    access_owner,
    bom_header_fields,
    bom_line_fields,
    bom_number_of,
    bom_revision_fields,
    bom_substitute_fields,
    bom_type_of,
    change_affected_fields,
    change_order_fields,
    change_request_fields,
    item_fields,
    item_ref_of,
    item_type_of,
    mes_agreement_fields,
    proc_invoice_fields,
    proc_order_fields,
    proc_requisition_fields,
    mes_deleted_ref,
    mes_dispatch_fields,
    mes_execution_fields,
    mes_lot_fields,
    mes_node_fields,
    mes_order_fields,
    mes_plan_fields,
    mes_resource_fields,
    mes_serial_fields,
    mes_service_fields,
    mes_sourcing_fields,
    mes_vendor_fields,
    quality_action_fields,
    quality_inspection_fields,
    quality_issue_fields,
    revision_fields,
)
from ai_api.infrastructure.db.tenant_context import system_scope, tenant_scope
from ai_api.infrastructure.sync import SyncInbox
from ai_api.schemas.graph import GraphEntityCreate, GraphEntityUpdate, GraphRelationshipCreate
from ai_api.schemas.product import (
    BomHeaderCreate,
    BomLineCreate,
    ProductItemCreate,
    ProductRevisionCreate,
)
from ai_api.schemas.quality import InspectionCreate, QualityActionCreate, QualityIssueCreate
from ai_api.security.policies import Principal
from ai_api.telemetry.logging import get_logger

logger = get_logger("sync.projector")

# Projection writes through ProductService/GraphService with a tenant-scoped service identity. It is
# never derived from event content and holds only the capabilities projection needs.
SYNC_PERMISSIONS = frozenset(
    {
        "iam.pdm.items:read",
        "iam.pdm.items:update",
        "iam.bom.boms:read",
        "iam.bom.boms:update",
        "iam.manufacturing-quality.quality:read",
        "iam.manufacturing-quality.quality:update",
        "iam.graph.entities:read",
        "iam.graph.entities:update",
    }
)


def sync_principal(tenant_id: int) -> Principal:
    return Principal(
        user_id="enterprise-sync",
        username="enterprise-sync",
        tenant_id=tenant_id,
        permissions=SYNC_PERMISSIONS,
        auth_source="system",
    )


@dataclass
class ProjectionResult:
    claimed: int = 0
    projected: int = 0
    skipped: int = 0
    retried: int = 0
    failed: int = 0
    errors: list[str] = field(default_factory=list)


class SyncProjector:
    def __init__(
        self,
        inbox: SyncInbox,
        products: ProductService,
        repository: AiRepository,
        *,
        max_attempts: int = 5,
        lease_seconds: float = 600.0,
        graph: GraphService | None = None,
        quality: QualityService | None = None,
    ) -> None:
        self._graph = graph
        self._quality = quality
        self._inbox = inbox
        self._products = products
        self._repository = repository
        self._max_attempts = max_attempts
        self._lease_seconds = lease_seconds

    async def run_once(self, limit: int = 100) -> ProjectionResult:
        result = ProjectionResult()
        with system_scope():
            rows = await self._inbox.claim(limit, self._lease_seconds)
        result.claimed = len(rows)
        for row in rows:
            tenant_id = int(row["tenant_id"])
            with tenant_scope(tenant_id):
                await self._process(tenant_id, row, result)
        return result

    async def _process(self, tenant_id: int, row: dict[str, Any], result: ProjectionResult) -> None:
        row_id = int(row["id"])
        try:
            if row["event_type"] in NOT_APPLICABLE:
                raise Unprojectable(f"not applicable: {NOT_APPLICABLE[row['event_type']]}")
            if row["event_type"] not in PROJECTED_EVENTS:
                raise Unprojectable(f"event type {row['event_type']} is not projected yet")
            if (
                row.get("object_type")
                and row.get("object_id")
                and await self._inbox.has_newer_projected(
                    tenant_id, row["object_type"], str(row["object_id"]), row_id
                )
            ):
                raise Unprojectable("superseded by a later event for the same object")
            await self._apply(tenant_id, row)
        except Unprojectable as reason:
            await self._inbox.finish(tenant_id, row_id, "skipped", str(reason))
            result.skipped += 1
        except Deferred as reason:
            await self._retry_or_fail(tenant_id, row, str(reason), result)
        except Exception as exc:  # noqa: BLE001 - one bad row must not stop the batch
            logger.warning(
                "sync.projection_error",
                event_type=row["event_type"],
                event_ref=row["event_ref"],
                error=str(exc)[:300],
            )
            await self._retry_or_fail(tenant_id, row, f"{type(exc).__name__}: {exc}", result)
        else:
            await self._inbox.finish(tenant_id, row_id, "projected")
            result.projected += 1

    async def _retry_or_fail(
        self, tenant_id: int, row: dict[str, Any], message: str, result: ProjectionResult
    ) -> None:
        if int(row.get("attempts") or 0) >= self._max_attempts:
            await self._inbox.finish(tenant_id, int(row["id"]), "failed", message)
            result.failed += 1
            result.errors.append(f"{row['event_ref']}: {message}"[:300])
        else:
            await self._inbox.finish(tenant_id, int(row["id"]), "received", message)
            result.retried += 1

    async def _apply(self, tenant_id: int, row: dict[str, Any]) -> None:
        event_type = row["event_type"]
        snapshot = row.get("snapshot")
        if not isinstance(snapshot, dict) or not snapshot:
            raise Unprojectable("event has no snapshot")
        principal = sync_principal(tenant_id)
        if event_type in ITEM_EVENTS:
            await self._products.create_or_update_item(
                principal, ProductItemCreate(**item_fields(snapshot))
            )
        elif event_type == ITEM_DELETED:
            await self._archive_item(tenant_id, principal, snapshot)
        elif event_type in REVISION_EVENTS:
            await self._upsert_revision(tenant_id, principal, snapshot)
        elif event_type in BOM_EVENTS:
            await self._products.create_or_update_header(
                principal, BomHeaderCreate(**bom_header_fields(snapshot))
            )
        elif event_type in BOM_REVISION_EVENTS:
            await self._upsert_bom_revision(tenant_id, principal, snapshot)
        elif event_type in BOM_LINE_EVENTS:
            await self._upsert_bom_line(tenant_id, principal, snapshot)
        elif event_type in CHANGE_REQUEST_EVENTS:
            await self._require_graph().create_or_update_entity(
                principal, GraphEntityCreate(**change_request_fields(snapshot))
            )
        elif event_type in CHANGE_ORDER_EVENTS:
            await self._require_graph().create_or_update_entity(
                principal, GraphEntityCreate(**change_order_fields(snapshot))
            )
        elif event_type in CHANGE_AFFECTED_EVENTS:
            await self._affect(tenant_id, principal, snapshot)
        elif event_type in QUALITY_ISSUE_EVENTS:
            await self._upsert_quality_issue(tenant_id, principal, snapshot)
        elif event_type in QUALITY_ACTION_EVENTS:
            await self._upsert_quality_action(tenant_id, principal, snapshot)
        elif event_type in QUALITY_INSPECTION_EVENTS:
            await self._upsert_quality_inspection(tenant_id, principal, snapshot)
        elif event_type in MES_NODE_EVENTS:
            await self._project_mes_node(tenant_id, principal, snapshot)
        elif event_type in MES_RESOURCE_EVENTS:
            await self._project_mes_resource(tenant_id, principal, snapshot)
        elif event_type in MES_PLAN_EVENTS:
            await self._project_mes_plan(tenant_id, principal, snapshot)
        elif event_type in MES_ORDER_EVENTS:
            await self._project_mes_order(tenant_id, principal, snapshot)
        elif event_type in MES_LOT_EVENTS:
            await self._project_mes_lot(tenant_id, principal, snapshot)
        elif event_type in MES_SERIAL_EVENTS:
            await self._project_mes_serial(tenant_id, principal, snapshot)
        elif event_type in MES_EXECUTION_EVENTS:
            await self._project_mes_execution(tenant_id, principal, snapshot)
        elif event_type in MES_SERVICE_EVENTS:
            await self._project_mes_service(tenant_id, principal, snapshot)
        elif event_type in MES_DISPATCH_EVENTS:
            await self._project_mes_dispatch(tenant_id, principal, snapshot)
        elif event_type in MES_VENDOR_EVENTS:
            await self._require_graph().create_or_update_entity(
                principal, GraphEntityCreate(**mes_vendor_fields(snapshot)["entity"])
            )
        elif event_type in MES_SOURCING_EVENTS:
            await self._project_mes_sourcing(tenant_id, principal, snapshot)
        elif event_type in MES_AGREEMENT_EVENTS:
            await self._project_mes_agreement(tenant_id, principal, snapshot)
        elif event_type in PROC_REQUISITION_EVENTS:
            await self._project_proc_requisition(tenant_id, principal, snapshot)
        elif event_type in PROC_ORDER_EVENTS:
            await self._project_proc_order(tenant_id, principal, snapshot)
        elif event_type in PROC_INVOICE_EVENTS:
            await self._project_proc_invoice(tenant_id, principal, snapshot)
        elif event_type in MES_DELETED_EVENTS:
            await self._archive_mes(tenant_id, principal, event_type, snapshot)
        elif event_type == BOM_SUBSTITUTE_ADDED:
            await self._upsert_bom_substitute(tenant_id, principal, snapshot)
        elif event_type in (BOM_LINE_REMOVED, BOM_SUBSTITUTE_REMOVED):
            await self._remove_bom_line(tenant_id, principal, snapshot)
        await self._record_owner(tenant_id, event_type, snapshot)

    async def _record_owner(
        self, tenant_id: int, event_type: str, snapshot: dict[str, Any]
    ) -> None:
        """Remember who owns the record, so department scope can be applied to it (0029)."""

        owner = access_owner(event_type, snapshot)
        if owner is None:
            return
        object_type, object_id, organization_id = owner
        await self._repository.record_owner(tenant_id, object_type, object_id, organization_id)
        await self._repository.link_graph_access(tenant_id, object_type, object_id)

    async def _archive_item(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        item_type = item_type_of(snapshot)
        key = str(snapshot.get("item_number") or "").strip()
        existing = await self._repository.get_product_item_by_key(
            tenant_id, item_type, " ".join(key.split()).upper()
        )
        if existing is None:
            raise Unprojectable("item was never projected")
        await self._repository.update_product_item(
            tenant_id,
            int(existing["id"]),
            {"lifecycle_status": "archived", "updated_by": principal.username},
        )

    async def _upsert_revision(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        item_type = item_type_of(snapshot)
        key = " ".join(str(snapshot.get("item_number") or "").split()).upper()
        item = await self._repository.get_product_item_by_key(tenant_id, item_type, key)
        if item is None:
            raise Deferred(f"item {key} is not projected yet")
        await self._products.create_or_update_revision(
            principal, int(item["id"]), ProductRevisionCreate(**revision_fields(snapshot))
        )

    # --- BOM -----------------------------------------------------------------------------------
    async def _item_id(self, tenant_id: int, item_type: str, item_number: str) -> int:
        """AI id of a projected item, or ``Deferred`` while the item has not arrived yet."""

        key = normalise_item_key(item_number)
        item = await self._repository.get_product_item_by_key(tenant_id, item_type, key)
        if item is None:
            raise Deferred(f"item {key} is not projected yet")
        return int(item["id"])

    async def _upsert_bom_revision(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        """A BOM revision is the structure revision of its root item (label = revision number)."""

        fields = bom_revision_fields(snapshot)
        root = snapshot.get("root_item")
        if not root:
            raise Unprojectable("BOM revision has no root item")
        item_type, item_number = item_ref_of(root, role="root item")
        item_id = await self._item_id(tenant_id, item_type, item_number)
        await self._products.create_or_update_revision(
            principal, item_id, ProductRevisionCreate(**fields)
        )

    async def _bom_header_id(self, tenant_id: int, snapshot: dict[str, Any]) -> int:
        header = await self._repository.get_bom_header_by_key(
            tenant_id, bom_type_of(snapshot), normalise_key(bom_number_of(snapshot))
        )
        if header is None:
            raise Deferred(f"BOM {bom_number_of(snapshot)} is not projected yet")
        return int(header["id"])

    async def _upsert_bom_line(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        mapped = bom_line_fields(snapshot)
        header_id = await self._bom_header_id(tenant_id, snapshot)
        parent_id = await self._item_id(tenant_id, *mapped["parent"])
        child_id = await self._item_id(tenant_id, *mapped["child"])
        parent_revision = await self._products.create_or_update_revision(
            principal,
            parent_id,
            ProductRevisionCreate(
                revision=mapped["revision"], lifecycle_status=mapped["revision_lifecycle"]
            ),
        )
        await self._products.create_line(
            principal,
            header_id,
            BomLineCreate(
                parent_revision_id=int(parent_revision["id"]),
                child_item_id=child_id,
                **mapped["line"],
            ),
        )

    async def _remove_bom_line(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        if not snapshot.get("removed"):
            raise Unprojectable("removal event has no removal snapshot")
        header = await self._repository.get_bom_header_by_key(
            tenant_id, bom_type_of(snapshot), normalise_key(bom_number_of(snapshot))
        )
        line_ref = str(snapshot.get("line_ref") or "").strip()
        if header is None or not line_ref:
            raise Unprojectable("line was never projected")
        line = await self._repository.get_bom_line_by_key(
            tenant_id, int(header["id"]), normalise_key(line_ref)
        )
        if line is None:
            raise Unprojectable("line was never projected")
        # The enterprise already removed it, so the AI immutability guard must not block the mirror.
        await self._products.delete_line(principal, int(line["id"]), enforce_immutable=False)

    async def _upsert_bom_substitute(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        mapped = bom_substitute_fields(snapshot)
        header_id = await self._bom_header_id(tenant_id, snapshot)
        parent_id = await self._item_id(tenant_id, *mapped["parent"])
        child_id = await self._item_id(tenant_id, *mapped["child"])
        primary_id = await self._item_id(tenant_id, *mapped["primary"])
        alternate_of = None
        if mapped["primary_line_ref"]:
            primary_line = await self._repository.get_bom_line_by_key(
                tenant_id, header_id, normalise_key(mapped["primary_line_ref"])
            )
            if primary_line is None:
                raise Deferred(f"primary line {mapped['primary_line_ref']} is not projected yet")
            alternate_of = int(primary_line["id"])
        parent_revision = await self._products.create_or_update_revision(
            principal,
            parent_id,
            ProductRevisionCreate(
                revision=mapped["revision"], lifecycle_status=mapped["revision_lifecycle"]
            ),
        )
        await self._products.create_line(
            principal,
            header_id,
            BomLineCreate(
                parent_revision_id=int(parent_revision["id"]),
                child_item_id=child_id,
                substitute_for_item_id=primary_id,
                alternate_of_line_id=alternate_of,
                **mapped["line"],
            ),
        )

    # --- MES core --------------------------------------------------------------------------------
    async def _mes_entity_id(self, tenant_id: int, entity_type: str, key: str, what: str) -> int:
        """AI id of a projected MES entity, or ``Deferred`` while it has not arrived yet."""

        row = await self._repository.get_graph_entity_by_key(
            tenant_id, entity_type, normalise_key(key)
        )
        if row is None:
            raise Deferred(f"{what} {key} is not projected yet")
        return int(row["id"])

    async def _mes_bom_entity_id(self, tenant_id: int, ref: tuple[str, str]) -> int:
        bom_type, number = ref
        header = await self._repository.get_bom_header_by_key(
            tenant_id, bom_type, normalise_key(number)
        )
        if header is None or not header.get("graph_entity_id"):
            raise Deferred(f"BOM {number} is not projected yet")
        return int(header["graph_entity_id"])

    async def _mes_edges(
        self,
        tenant_id: int,
        principal: Principal,
        entity_id: int,
        relationship_type: str,
        wanted: set[int],
        *,
        incoming: bool = False,
    ) -> None:
        """Make the entity's edges of one type equal ``wanted``: add the missing, remove the stale.

        ``incoming`` edges point at the entity (a node's parent); otherwise they start at it.
        Targets are resolved before anything is written, so a prerequisite that has not arrived
        defers the whole record.
        """

        graph = self._require_graph()
        edges, _ = await self._repository.list_graph_relationships(
            tenant_id,
            entity_ids=[entity_id],
            relationship_types=[relationship_type],
            direction="incoming" if incoming else "outgoing",
            include_inactive=True,
            limit=1000,
            offset=0,
        )
        end = "source_entity_id" if incoming else "target_entity_id"
        have = {int(edge[end]): edge for edge in edges}
        for other, edge in have.items():
            if other not in wanted:
                await graph.delete_relationship(principal, int(edge["id"]))
        for other in sorted(wanted - have.keys()):
            await graph.create_relationship(
                principal,
                GraphRelationshipCreate(
                    relationship_type=relationship_type,
                    source_entity_id=other if incoming else entity_id,
                    target_entity_id=entity_id if incoming else other,
                    properties={},
                    source_system=SOURCE_SYSTEM,
                    source_ref=f"{relationship_type}:{other}:{entity_id}",
                ),
            )

    async def _project_mes_node(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        mapped = mes_node_fields(snapshot)
        parents: set[int] = set()
        if mapped["parent"]:
            parent = await self._mes_entity_id(
                tenant_id, MES_NODE, mapped["parent"], "factory node"
            )
            parents.add(parent)
        entity = await self._require_graph().create_or_update_entity(
            principal, GraphEntityCreate(**mapped["entity"])
        )
        await self._mes_edges(
            tenant_id, principal, int(entity["id"]), "mes_contains", parents, incoming=True
        )

    async def _project_mes_resource(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        mapped = mes_resource_fields(snapshot)
        nodes: set[int] = set()
        if mapped["node"]:
            node = await self._mes_entity_id(tenant_id, MES_NODE, mapped["node"], "factory node")
            nodes.add(node)
        entity = await self._require_graph().create_or_update_entity(
            principal, GraphEntityCreate(**mapped["entity"])
        )
        await self._mes_edges(tenant_id, principal, int(entity["id"]), "mes_located_at", nodes)

    async def _project_mes_plan(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        mapped = mes_plan_fields(snapshot)
        builds: set[int] = set()
        if mapped["mbom"]:
            builds.add(await self._mes_bom_entity_id(tenant_id, mapped["mbom"]))
        follows: set[int] = set()
        if mapped["bop"]:
            follows.add(await self._mes_bom_entity_id(tenant_id, mapped["bop"]))
        centres = {
            await self._mes_entity_id(tenant_id, MES_NODE, code, "factory node")
            for code in mapped["work_centres"]
        }
        resources = {
            await self._mes_entity_id(tenant_id, MES_RESOURCE, code, "resource")
            for code in mapped["resources"]
        }
        entity = await self._require_graph().create_or_update_entity(
            principal, GraphEntityCreate(**mapped["entity"])
        )
        entity_id = int(entity["id"])
        await self._mes_edges(tenant_id, principal, entity_id, "mes_builds", builds)
        await self._mes_edges(tenant_id, principal, entity_id, "mes_follows_bop", follows)
        await self._mes_edges(tenant_id, principal, entity_id, "mes_performed_at", centres)
        await self._mes_edges(tenant_id, principal, entity_id, "mes_requires_resource", resources)

    async def _project_mes_order(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        mapped = mes_order_fields(snapshot)
        plans: set[int] = set()
        if mapped["plan"]:
            plan = await self._mes_entity_id(tenant_id, MES_PLAN, mapped["plan"], "process plan")
            plans.add(plan)
        resources = {
            await self._mes_entity_id(tenant_id, MES_RESOURCE, code, "resource")
            for code in mapped["resources"]
        }
        entity = await self._require_graph().create_or_update_entity(
            principal, GraphEntityCreate(**mapped["entity"])
        )
        entity_id = int(entity["id"])
        await self._mes_edges(tenant_id, principal, entity_id, "mes_executes", plans)
        await self._mes_edges(tenant_id, principal, entity_id, "mes_books", resources)

    async def _project_mes_lot(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        mapped = mes_lot_fields(snapshot)
        makers: set[int] = set()
        if mapped["work_order"]:
            makers.add(
                await self._mes_entity_id(tenant_id, MES_ORDER, mapped["work_order"], "work order")
            )
        parents: set[int] = set()
        if mapped["split_from"]:
            parents.add(await self._mes_entity_id(tenant_id, MES_LOT, mapped["split_from"], "lot"))
        entity = await self._require_graph().create_or_update_entity(
            principal, GraphEntityCreate(**mapped["entity"])
        )
        entity_id = int(entity["id"])
        await self._mes_edges(
            tenant_id, principal, entity_id, "mes_produces", makers, incoming=True
        )
        await self._mes_edges(tenant_id, principal, entity_id, "mes_split_from", parents)

    async def _project_mes_serial(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        mapped = mes_serial_fields(snapshot)
        makers: set[int] = set()
        if mapped["work_order"]:
            makers.add(
                await self._mes_entity_id(tenant_id, MES_ORDER, mapped["work_order"], "work order")
            )
        entity = await self._require_graph().create_or_update_entity(
            principal, GraphEntityCreate(**mapped["entity"])
        )
        await self._mes_edges(
            tenant_id, principal, int(entity["id"]), "mes_produces", makers, incoming=True
        )

    async def _project_mes_execution(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        mapped = mes_execution_fields(snapshot)
        orders: set[int] = set()
        if mapped["work_order"]:
            orders.add(
                await self._mes_entity_id(tenant_id, MES_ORDER, mapped["work_order"], "work order")
            )
        used = {
            await self._mes_entity_id(tenant_id, MES_LOT, key, "lot") for key in mapped["lots"]
        } | {
            await self._mes_entity_id(tenant_id, MES_SERIAL, key, "serial")
            for key in mapped["serials"]
        }
        entity = await self._require_graph().create_or_update_entity(
            principal, GraphEntityCreate(**mapped["entity"])
        )
        entity_id = int(entity["id"])
        await self._mes_edges(tenant_id, principal, entity_id, "mes_performs", orders)
        await self._mes_edges(tenant_id, principal, entity_id, "mes_consumes", used)

    async def _project_mes_service(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        mapped = mes_service_fields(snapshot)
        units: set[int] = set()
        if mapped["serial"]:
            units.add(await self._mes_entity_id(tenant_id, MES_SERIAL, mapped["serial"], "serial"))
        installs = {
            await self._mes_entity_id(tenant_id, kind, key, "part")
            for kind, key in mapped["installed"]
        }
        removes = {
            await self._mes_entity_id(tenant_id, kind, key, "part")
            for kind, key in mapped["removed"]
        }
        entity = await self._require_graph().create_or_update_entity(
            principal, GraphEntityCreate(**mapped["entity"])
        )
        entity_id = int(entity["id"])
        await self._mes_edges(tenant_id, principal, entity_id, "mes_services", units)
        await self._mes_edges(tenant_id, principal, entity_id, "mes_installs", installs)
        await self._mes_edges(tenant_id, principal, entity_id, "mes_removes", removes)

    async def _mes_entity_with_edges(
        self,
        tenant_id: int,
        principal: Principal,
        fields: dict[str, Any],
        edges: list[tuple[str, set[int]]],
    ) -> None:
        """Upsert a MES entity and make its edges equal ``edges``.

        A record that ends in an archived state (a cancelled list) is hidden from the graph
        service once it is archived, so for a record already known its edges are reconciled
        *before* the new state is written.
        """

        existing = await self._repository.get_graph_entity_by_key(
            tenant_id, fields["entity_type"], normalise_key(fields["stable_key"])
        )
        graph = self._require_graph()
        if existing is not None:
            for relationship_type, wanted in edges:
                await self._mes_edges(
                    tenant_id, principal, int(existing["id"]), relationship_type, wanted
                )
        entity = await graph.create_or_update_entity(principal, GraphEntityCreate(**fields))
        if existing is None:
            for relationship_type, wanted in edges:
                await self._mes_edges(
                    tenant_id, principal, int(entity["id"]), relationship_type, wanted
                )

    async def _project_mes_dispatch(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        mapped = mes_dispatch_fields(snapshot)
        goods = {
            await self._mes_entity_id(tenant_id, kind, key, "goods")
            for kind, key in mapped["goods"]
        }
        orders = {
            await self._mes_entity_id(tenant_id, MES_ORDER, number, "work order")
            for number in mapped["orders"]
        }
        await self._mes_entity_with_edges(
            tenant_id,
            principal,
            mapped["entity"],
            [("mes_carries", goods), ("mes_fulfils", orders)],
        )

    async def _project_mes_sourcing(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        mapped = mes_sourcing_fields(snapshot)
        orders: set[int] = set()
        if mapped["order"]:
            orders.add(
                await self._mes_entity_id(tenant_id, MES_ORDER, mapped["order"], "work order")
            )
        vendors = {
            await self._mes_entity_id(tenant_id, MES_VENDOR, code, "vendor")
            for code in mapped["vendors"]
        }
        await self._mes_entity_with_edges(
            tenant_id,
            principal,
            mapped["entity"],
            [("mes_sources_for", orders), ("mes_invites", vendors)],
        )

    async def _project_mes_agreement(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        mapped = mes_agreement_fields(snapshot)
        events: set[int] = set()
        if mapped["event"]:
            events.add(
                await self._mes_entity_id(
                    tenant_id, MES_SOURCING, mapped["event"], "sourcing event"
                )
            )
        vendors: set[int] = set()
        if mapped["vendor"]:
            vendors.add(
                await self._mes_entity_id(tenant_id, MES_VENDOR, mapped["vendor"], "vendor")
            )
        lots = {await self._mes_entity_id(tenant_id, MES_LOT, key, "lot") for key in mapped["lots"]}
        await self._mes_entity_with_edges(
            tenant_id,
            principal,
            mapped["entity"],
            [("mes_awards", events), ("mes_with_vendor", vendors), ("mes_received", lots)],
        )

    async def _project_proc_requisition(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        mapped = proc_requisition_fields(snapshot)
        orders: set[int] = set()
        if mapped["work_order"]:
            orders.add(
                await self._mes_entity_id(tenant_id, MES_ORDER, mapped["work_order"], "work order")
            )
        await self._mes_entity_with_edges(
            tenant_id, principal, mapped["entity"], [("proc_for_work_order", orders)]
        )

    async def _project_proc_order(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        mapped = proc_order_fields(snapshot)
        vendors: set[int] = set()
        if mapped["vendor"]:
            vendors.add(
                await self._mes_entity_id(tenant_id, MES_VENDOR, mapped["vendor"], "vendor")
            )
        requisitions = {
            await self._mes_entity_id(tenant_id, PROC_REQUISITION, number, "requisition")
            for number in mapped["requisitions"]
        }
        work_orders = {
            await self._mes_entity_id(tenant_id, MES_ORDER, number, "work order")
            for number in mapped["work_orders"]
        }
        lots = {await self._mes_entity_id(tenant_id, MES_LOT, key, "lot") for key in mapped["lots"]}
        await self._mes_entity_with_edges(
            tenant_id,
            principal,
            mapped["entity"],
            [
                ("proc_with_vendor", vendors),
                ("proc_fulfils", requisitions),
                ("proc_for_work_order", work_orders),
                ("proc_received", lots),
            ],
        )

    async def _project_proc_invoice(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        mapped = proc_invoice_fields(snapshot)
        vendors: set[int] = set()
        if mapped["vendor"]:
            vendors.add(
                await self._mes_entity_id(tenant_id, MES_VENDOR, mapped["vendor"], "vendor")
            )
        orders = {
            await self._mes_entity_id(tenant_id, PROC_ORDER, number, "purchase order")
            for number in mapped["orders"]
        }
        await self._mes_entity_with_edges(
            tenant_id,
            principal,
            mapped["entity"],
            [("proc_with_vendor", vendors), ("proc_bills", orders)],
        )

    async def _archive_mes(
        self, tenant_id: int, principal: Principal, event_type: str, snapshot: dict[str, Any]
    ) -> None:
        """A record deleted in the enterprise stays in the graph (history) but is archived."""

        entity_type, key = mes_deleted_ref(event_type, snapshot)
        existing = await self._repository.get_graph_entity_by_key(
            tenant_id, entity_type, normalise_key(key)
        )
        if existing is None:
            raise Unprojectable("record was never projected")
        await self._require_graph().update_entity(
            principal,
            int(existing["id"]),
            GraphEntityUpdate(
                lifecycle_status="archived", change_reason="deleted in the enterprise"
            ),
        )

    # --- Change management and quality ---------------------------------------------------------
    def _require_graph(self) -> GraphService:
        if self._graph is None:
            raise RuntimeError("graph service is not configured for the sync projector")
        return self._graph

    async def _affect(self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]) -> None:
        """Link (or unlink) a change order to the item / BOM it affects (an ``affects`` edge)."""

        graph = self._require_graph()
        mapped = change_affected_fields(snapshot)
        order = await self._repository.get_graph_entity_by_key(
            tenant_id, ORDER_ENTITY_TYPE, normalise_key(mapped["order_number"])
        )
        if order is None:
            raise Deferred(f"change order {mapped['order_number']} is not projected yet")
        target_id = await self._affect_target_entity(tenant_id, mapped["target"])
        if mapped["removed"]:
            await self._unlink_affected(tenant_id, principal, int(order["id"]), target_id)
            return
        await graph.create_relationship(
            principal,
            GraphRelationshipCreate(
                relationship_type=AFFECTS,
                source_entity_id=int(order["id"]),
                target_entity_id=target_id,
                properties={k: v for k, v in mapped["properties"].items() if v is not None},
                source_system=SOURCE_SYSTEM,
                source_ref=mapped["source_ref"],
            ),
        )

    async def _affect_target_entity(self, tenant_id: int, target: tuple[str, str, str]) -> int:
        kind, kind_type, number = target
        if kind == "bom":
            header = await self._repository.get_bom_header_by_key(
                tenant_id, kind_type, normalise_key(number)
            )
            if header is None or not header.get("graph_entity_id"):
                raise Deferred(f"BOM {number} is not projected yet")
            return int(header["graph_entity_id"])
        item = await self._repository.get_product_item_by_key(
            tenant_id, kind_type, normalise_item_key(number)
        )
        if item is None or not item.get("graph_entity_id"):
            raise Deferred(f"item {normalise_item_key(number)} is not projected yet")
        return int(item["graph_entity_id"])

    async def _unlink_affected(
        self, tenant_id: int, principal: Principal, order_id: int, target_id: int
    ) -> None:
        edges, _ = await self._repository.list_graph_relationships(
            tenant_id,
            entity_ids=[order_id],
            relationship_types=[AFFECTS],
            direction="outgoing",
            include_inactive=True,
            limit=1000,
            offset=0,
        )
        match = next((e for e in edges if int(e["target_entity_id"]) == target_id), None)
        if match is None:
            raise Unprojectable("affected-item link was never projected")
        await self._require_graph().delete_relationship(principal, int(match["id"]))

    async def _upsert_quality_issue(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        if self._quality is None:
            raise RuntimeError("quality service is not configured for the sync projector")
        mapped = quality_issue_fields(snapshot)
        fields = dict(mapped["issue"])
        for role, key in (("product", "product_item_id"), ("component", "component_item_id")):
            ref = mapped[role]
            if ref is not None:
                fields[key] = await self._item_id(tenant_id, *ref)
        await self._quality.upsert_issue(principal, QualityIssueCreate(**fields))

    async def _quality_issue_id(self, tenant_id: int, issue_code: str) -> int:
        issue = await self._repository.get_quality_issue_by_key(
            tenant_id, normalise_issue_key(issue_code)
        )
        if issue is None:
            raise Deferred(f"quality issue {issue_code} is not projected yet")
        return int(issue["id"])

    async def _upsert_quality_action(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        if self._quality is None:
            raise RuntimeError("quality service is not configured for the sync projector")
        mapped = quality_action_fields(snapshot)
        issue_id = await self._quality_issue_id(tenant_id, mapped["issue_key"])
        await self._quality.upsert_action(
            principal, QualityActionCreate(quality_issue_id=issue_id, **mapped["action"])
        )

    async def _upsert_quality_inspection(
        self, tenant_id: int, principal: Principal, snapshot: dict[str, Any]
    ) -> None:
        if self._quality is None:
            raise RuntimeError("quality service is not configured for the sync projector")
        mapped = quality_inspection_fields(snapshot)
        fields = dict(mapped["inspection"])
        if mapped["issue_key"]:
            issue_key = mapped["issue_key"]
            fields["quality_issue_id"] = await self._quality_issue_id(tenant_id, issue_key)
        for role, key in (("product", "product_item_id"), ("component", "component_item_id")):
            ref = mapped[role]
            if ref is not None:
                fields[key] = await self._item_id(tenant_id, *ref)
        await self._quality.upsert_inspection(principal, InspectionCreate(**fields))
