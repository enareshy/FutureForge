from __future__ import annotations

from typing import Any


class InMemorySyncInbox:
    """Test / local-dev inbox. Idempotent on ``(tenant_id, event_ref)``."""

    def __init__(self) -> None:
        self._rows: dict[tuple[int, str], dict[str, Any]] = {}

    async def record(self, tenant_id: int, event: dict[str, Any]) -> bool:
        key = (tenant_id, event["event_ref"])
        if key in self._rows:
            return False
        self._rows[key] = {**event, "tenant_id": tenant_id, "status": "received"}
        return True

    async def count(self, tenant_id: int) -> int:
        return sum(1 for (tenant, _ref) in self._rows if tenant == tenant_id)
