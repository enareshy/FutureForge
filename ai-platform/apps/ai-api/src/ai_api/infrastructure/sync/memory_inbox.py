from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any


class InMemorySyncInbox:
    """Test / local-dev inbox. Idempotent on ``(tenant_id, event_ref)``."""

    def __init__(self) -> None:
        self._rows: dict[tuple[int, str], dict[str, Any]] = {}
        self._next_id = 1

    async def record(self, tenant_id: int, event: dict[str, Any]) -> bool:
        key = (tenant_id, event["event_ref"])
        if key in self._rows:
            return False
        self._rows[key] = {
            **event,
            "id": self._next_id,
            "tenant_id": tenant_id,
            "status": "received",
            "attempts": 0,
            "claimed_at": None,
            "last_error": None,
            "received_at": datetime.now(UTC),
        }
        self._next_id += 1
        return True

    async def count(self, tenant_id: int) -> int:
        return sum(1 for (tenant, _ref) in self._rows if tenant == tenant_id)

    async def claim(self, limit: int, lease_seconds: float) -> list[dict[str, Any]]:
        now = datetime.now(UTC)
        stale = now - timedelta(seconds=lease_seconds)
        eligible = sorted(
            (
                row
                for row in self._rows.values()
                if row["status"] == "received"
                or (row["status"] == "processing" and row["claimed_at"] <= stale)
            ),
            key=lambda row: row["id"],
        )[:limit]
        for row in eligible:
            row["status"] = "processing"
            row["claimed_at"] = now
            row["attempts"] += 1
        return [dict(row) for row in eligible]

    async def finish(
        self, tenant_id: int, row_id: int, status: str, error: str | None = None
    ) -> None:
        for row in self._rows.values():
            if row["id"] == row_id and row["tenant_id"] == tenant_id:
                row["status"] = status
                row["last_error"] = error
                row["claimed_at"] = None
                return

    async def has_newer_projected(
        self, tenant_id: int, object_type: str, object_id: str, row_id: int
    ) -> bool:
        """True when a later-received event for the same object is already projected."""

        return any(
            row["tenant_id"] == tenant_id
            and row.get("object_type") == object_type
            and row.get("object_id") == object_id
            and row["status"] == "projected"
            and row["id"] > row_id
            for row in self._rows.values()
        )

    async def status_counts(self, tenant_id: int) -> dict[str, int]:
        counts: dict[str, int] = {}
        for (tenant, _ref), row in self._rows.items():
            if tenant == tenant_id:
                counts[row["status"]] = counts.get(row["status"], 0) + 1
        return counts

    async def oldest_pending_seconds(self, tenant_id: int) -> float | None:
        waiting = [
            row["received_at"]
            for (tenant, _ref), row in self._rows.items()
            if tenant == tenant_id and row["status"] in ("received", "processing")
        ]
        if not waiting:
            return None
        return max(0.0, (datetime.now(UTC) - min(waiting)).total_seconds())

    async def reason_counts(
        self, tenant_id: int, status: str, limit: int = 10
    ) -> list[dict[str, Any]]:
        counts: dict[str, int] = {}
        for (tenant, _ref), row in self._rows.items():
            if tenant == tenant_id and row["status"] == status:
                reason = (row.get("last_error") or "")[:160]
                counts[reason] = counts.get(reason, 0) + 1
        ranked = sorted(counts.items(), key=lambda item: (-item[1], item[0]))[:limit]
        return [{"reason": reason, "count": count} for reason, count in ranked]

    async def get(self, tenant_id: int, event_ref: str) -> dict[str, Any] | None:
        row = self._rows.get((tenant_id, event_ref))
        return dict(row) if row else None
