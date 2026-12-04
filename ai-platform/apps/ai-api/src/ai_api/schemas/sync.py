"""Wire schema for events forwarded by the enterprise backend (`ai.forward` handler)."""

from __future__ import annotations

import json
from datetime import datetime
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, field_validator

MAX_PAYLOAD_BYTES = 64 * 1024


class SyncEventIn(BaseModel):
    """One enterprise domain event. Unknown fields are ignored, never stored."""

    model_config = ConfigDict(extra="ignore")

    event_ref: str = Field(min_length=1, max_length=200)
    event_type: str = Field(min_length=1, max_length=120, pattern=r"^[A-Za-z][A-Za-z0-9_.]*$")
    event_version: int = Field(default=1, ge=1)
    tenant_id: int = Field(gt=0)
    source_module: str = Field(default="", max_length=120)
    object_type: str | None = Field(default=None, max_length=120)
    object_id: str | None = Field(default=None, max_length=200)
    object_revision: str | None = Field(default=None, max_length=120)
    sequence_number: int | None = Field(default=None, ge=0)
    occurred_at: str | None = Field(default=None, max_length=40)
    correlation_id: str | None = Field(default=None, max_length=200)
    payload: dict[str, Any] = Field(default_factory=dict)
    # Bounded object snapshot attached by the enterprise handler (see domain/sync_projection.py).
    snapshot: dict[str, Any] | None = None

    @field_validator("payload", "snapshot")
    @classmethod
    def _bounded(cls, value: dict[str, Any] | None) -> dict[str, Any] | None:
        if value is None:
            return None
        if len(json.dumps(value, default=str).encode("utf-8")) > MAX_PAYLOAD_BYTES:
            raise ValueError(f"value exceeds {MAX_PAYLOAD_BYTES} bytes")
        return value


class SyncAck(BaseModel):
    accepted: bool
    duplicate: bool
    event_ref: str


class SyncDriftQuery(BaseModel):
    """Body of the signed drift request: which tenant to report on."""

    model_config = ConfigDict(extra="forbid")

    tenant_id: int = Field(gt=0)


class SyncUsageQuery(BaseModel):
    """Body of the signed usage request: which tenant, and from when (default: everything)."""

    model_config = ConfigDict(extra="forbid")

    tenant_id: int = Field(gt=0)
    since: datetime | None = None
