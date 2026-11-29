"""Receives events forwarded from the enterprise backend (PR 1: record only).

The service authenticates nothing itself: the route verifies the HMAC signature
before the body is parsed. Here the tenant comes from the *signed* event and is
the only scope under which the inbox row is written (row-level security applies).
Projection into the graph / product / BOM / quality tables is a later slice.
"""

from __future__ import annotations

from ai_api.infrastructure.db.tenant_context import tenant_scope
from ai_api.infrastructure.sync import SyncInbox
from ai_api.schemas.sync import SyncAck, SyncEventIn
from ai_api.telemetry.logging import get_logger

logger = get_logger("sync")


class SyncService:
    def __init__(self, inbox: SyncInbox) -> None:
        self._inbox = inbox

    async def ingest(self, event: SyncEventIn) -> SyncAck:
        record = event.model_dump()
        with tenant_scope(event.tenant_id):
            created = await self._inbox.record(event.tenant_id, record)
        logger.info(
            "sync.event_received",
            event_type=event.event_type,
            tenant_id=event.tenant_id,
            duplicate=not created,
        )
        return SyncAck(accepted=True, duplicate=not created, event_ref=event.event_ref)

    async def status(self, tenant_id: int) -> dict[str, object]:
        """Inbox backlog for one tenant: counts by status and how much is still unprojected."""

        with tenant_scope(tenant_id):
            counts = await self._inbox.status_counts(tenant_id)
        pending = counts.get("received", 0) + counts.get("processing", 0)
        return {"counts": counts, "pending": pending, "failed": counts.get("failed", 0)}
