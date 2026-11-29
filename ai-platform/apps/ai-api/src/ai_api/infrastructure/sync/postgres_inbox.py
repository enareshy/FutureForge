from __future__ import annotations

from typing import Any

from ai_api.infrastructure.db import PostgresDatabase


class PostgresSyncInbox:
    """`ai.sync_inbox`: tenant-scoped (RLS) and idempotent on ``(tenant_id, event_ref)``."""

    def __init__(self, db: PostgresDatabase) -> None:
        self._db = db

    async def record(self, tenant_id: int, event: dict[str, Any]) -> bool:
        row = await self._db.fetchrow(
            """
            INSERT INTO ai.sync_inbox
                (tenant_id, event_ref, event_type, event_version, source_module,
                 object_type, object_id, object_revision, sequence_number,
                 occurred_at, correlation_id, payload)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
                    COALESCE($10::timestamptz, now()), $11, $12)
            ON CONFLICT (tenant_id, event_ref) DO NOTHING
            RETURNING id
            """,
            tenant_id,
            event["event_ref"],
            event["event_type"],
            event["event_version"],
            event.get("source_module") or "",
            event.get("object_type"),
            event.get("object_id"),
            event.get("object_revision"),
            event.get("sequence_number"),
            event.get("occurred_at"),
            event.get("correlation_id"),
            event.get("payload") or {},
        )
        return row is not None

    async def count(self, tenant_id: int) -> int:
        value = await self._db.fetchval(
            "SELECT count(*) FROM ai.sync_inbox WHERE tenant_id = $1", tenant_id
        )
        return int(value or 0)
