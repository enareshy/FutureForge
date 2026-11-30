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


_CLAIM_COLUMNS = (
    "id, tenant_id, event_ref, event_type, event_version, source_module, object_type, "
    "object_id, object_revision, sequence_number, occurred_at, correlation_id, payload, "
    "snapshot, attempts"
)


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
                 occurred_at, correlation_id, payload, snapshot)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
                    COALESCE($10, now()), $11, $12, $13)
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
            event.get("snapshot"),
        )
        return row is not None

    async def count(self, tenant_id: int) -> int:
        value = await self._db.fetchval(
            "SELECT count(*) FROM ai.sync_inbox WHERE tenant_id = $1", tenant_id
        )
        return int(value or 0)

    async def claim(self, limit: int, lease_seconds: float) -> list[dict[str, Any]]:
        """Lease up to ``limit`` pending rows across tenants. Call inside ``system_scope()``.

        A row is eligible when ``received`` or when its ``processing`` lease has expired (the
        claiming worker died). ``FOR UPDATE SKIP LOCKED`` keeps concurrent workers apart.
        """

        rows = await self._db.fetch(
            f"""
            UPDATE ai.sync_inbox
               SET status = 'processing', claimed_at = now(), attempts = attempts + 1
             WHERE id IN (
                   SELECT id FROM ai.sync_inbox
                    WHERE status = 'received'
                       OR (status = 'processing'
                           AND claimed_at < now() - make_interval(secs => $2))
                    ORDER BY id
                    FOR UPDATE SKIP LOCKED
                    LIMIT $1)
            RETURNING {_CLAIM_COLUMNS}
            """,
            limit,
            float(lease_seconds),
        )
        return sorted(rows, key=lambda row: row["id"])

    async def finish(
        self, tenant_id: int, row_id: int, status: str, error: str | None = None
    ) -> None:
        await self._db.execute(
            """
            UPDATE ai.sync_inbox
               SET status = $3, last_error = $4, claimed_at = NULL,
                   processed_at = CASE WHEN $3 IN ('projected', 'skipped', 'failed')
                                       THEN now() ELSE processed_at END
             WHERE tenant_id = $1 AND id = $2
            """,
            tenant_id,
            row_id,
            status,
            error[:500] if error else None,
        )

    async def has_newer_projected(
        self, tenant_id: int, object_type: str, object_id: str, row_id: int
    ) -> bool:
        value = await self._db.fetchval(
            """
            SELECT EXISTS (
              SELECT 1 FROM ai.sync_inbox
               WHERE tenant_id = $1 AND object_type = $2 AND object_id = $3
                 AND status = 'projected' AND id > $4)
            """,
            tenant_id,
            object_type,
            object_id,
            row_id,
        )
        return bool(value)

    async def reason_counts(
        self, tenant_id: int, status: str, limit: int = 10
    ) -> list[dict[str, Any]]:
        rows = await self._db.fetch(
            """
            SELECT COALESCE(left(last_error, 160), '') AS reason, count(*) AS n
              FROM ai.sync_inbox
             WHERE tenant_id = $1 AND status = $2
             GROUP BY 1
             ORDER BY n DESC, reason
             LIMIT $3
            """,
            tenant_id,
            status,
            limit,
        )
        return [{"reason": row["reason"], "count": int(row["n"])} for row in rows]

    async def oldest_pending_seconds(self, tenant_id: int) -> float | None:
        value = await self._db.fetchval(
            """
            SELECT EXTRACT(EPOCH FROM (now() - min(received_at)))::float8
              FROM ai.sync_inbox
             WHERE tenant_id = $1 AND status IN ('received', 'processing')
            """,
            tenant_id,
        )
        return None if value is None else float(value)

    async def status_counts(self, tenant_id: int) -> dict[str, int]:
        rows = await self._db.fetch(
            "SELECT status, count(*) AS n FROM ai.sync_inbox WHERE tenant_id = $1 GROUP BY status",
            tenant_id,
        )
        return {row["status"]: int(row["n"]) for row in rows}
