from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from ai_api.infrastructure.db import PostgresDatabase


def parse_occurred_at(value: str | None) -> datetime | None:
    """ISO-8601 text -> aware datetime (asyncpg requires a datetime for timestamptz).

    A missing or unparseable value returns ``None`` so the column default (now) applies; the
    enterprise sender always emits UTC (`...Z`), and a naive value is treated as UTC.
    """

    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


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
                    COALESCE($10, now()), $11, $12)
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
            parse_occurred_at(event.get("occurred_at")),
            event.get("correlation_id"),
            event.get("payload") or {},
        )
        return row is not None

    async def count(self, tenant_id: int) -> int:
        value = await self._db.fetchval(
            "SELECT count(*) FROM ai.sync_inbox WHERE tenant_id = $1", tenant_id
        )
        return int(value or 0)
