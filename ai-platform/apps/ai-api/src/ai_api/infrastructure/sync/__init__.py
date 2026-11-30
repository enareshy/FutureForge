"""Inbox for events forwarded from the enterprise backend."""

from __future__ import annotations

from typing import Any, Protocol

from ai_api.config.settings import Settings
from ai_api.infrastructure.sync.memory_inbox import InMemorySyncInbox
from ai_api.infrastructure.sync.postgres_inbox import PostgresSyncInbox


class SyncInbox(Protocol):
    async def record(self, tenant_id: int, event: dict[str, Any]) -> bool:
        """Persist the event; return False when ``event_ref`` was already recorded."""

    async def count(self, tenant_id: int) -> int: ...

    async def claim(self, limit: int, lease_seconds: float) -> list[dict[str, Any]]:
        """Lease pending rows across tenants (call inside ``system_scope()``)."""

    async def finish(
        self, tenant_id: int, row_id: int, status: str, error: str | None = None
    ) -> None: ...

    async def has_newer_projected(
        self, tenant_id: int, object_type: str, object_id: str, row_id: int
    ) -> bool: ...

    async def status_counts(self, tenant_id: int) -> dict[str, int]: ...

    async def oldest_pending_seconds(self, tenant_id: int) -> float | None:
        """Age of the oldest event not yet projected; ``None`` when nothing is waiting."""

    async def reason_counts(
        self, tenant_id: int, status: str, limit: int = 10
    ) -> list[dict[str, Any]]:
        """Most common ``last_error`` reasons among rows with ``status`` (for the drift report)."""


def build_sync_inbox(settings: Settings) -> SyncInbox:
    if settings.ai_repository == "memory":
        return InMemorySyncInbox()
    from ai_api.infrastructure.db import PostgresDatabase

    return PostgresSyncInbox(PostgresDatabase(settings))


__all__ = ["InMemorySyncInbox", "PostgresSyncInbox", "SyncInbox", "build_sync_inbox"]
