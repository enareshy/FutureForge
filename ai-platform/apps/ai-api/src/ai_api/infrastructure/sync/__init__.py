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


def build_sync_inbox(settings: Settings) -> SyncInbox:
    if settings.ai_repository == "memory":
        return InMemorySyncInbox()
    from ai_api.infrastructure.db import PostgresDatabase

    return PostgresSyncInbox(PostgresDatabase(settings))


__all__ = ["InMemorySyncInbox", "PostgresSyncInbox", "SyncInbox", "build_sync_inbox"]
