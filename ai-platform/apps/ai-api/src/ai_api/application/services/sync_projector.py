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
from ai_api.application.services.product_service import ProductService
from ai_api.domain.product import normalise_item_key, normalise_key
from ai_api.domain.sync_projection import (
    BOM_EVENTS,
    BOM_LINE_EVENTS,
    BOM_LINE_REMOVED,
    BOM_REVISION_EVENTS,
    BOM_SUBSTITUTE_ADDED,
    BOM_SUBSTITUTE_REMOVED,
    ITEM_DELETED,
    ITEM_EVENTS,
    NOT_APPLICABLE,
    PROJECTED_EVENTS,
    REVISION_EVENTS,
    Deferred,
    Unprojectable,
    bom_header_fields,
    bom_line_fields,
    bom_number_of,
    bom_revision_fields,
    bom_substitute_fields,
    bom_type_of,
    item_fields,
    item_ref_of,
    item_type_of,
    revision_fields,
)
from ai_api.infrastructure.db.tenant_context import system_scope, tenant_scope
from ai_api.infrastructure.sync import SyncInbox
from ai_api.schemas.product import (
    BomHeaderCreate,
    BomLineCreate,
    ProductItemCreate,
    ProductRevisionCreate,
)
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
    ) -> None:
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
        elif event_type == BOM_SUBSTITUTE_ADDED:
            await self._upsert_bom_substitute(tenant_id, principal, snapshot)
        elif event_type in (BOM_LINE_REMOVED, BOM_SUBSTITUTE_REMOVED):
            await self._remove_bom_line(tenant_id, principal, snapshot)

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
