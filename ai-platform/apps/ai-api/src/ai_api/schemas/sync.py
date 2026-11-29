"""Wire schema for events forwarded by the enterprise backend (`ai.forward` handler)."""

from __future__ import annotations

import json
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

    @field_validator("payload")
    @classmethod
    def _bounded_payload(cls, value: dict[str, Any]) -> dict[str, Any]:
        if len(json.dumps(value, default=str).encode("utf-8")) > MAX_PAYLOAD_BYTES:
            raise ValueError(f"payload exceeds {MAX_PAYLOAD_BYTES} bytes")
        return value


class SyncAck(BaseModel):
    accepted: bool
    duplicate: bool
    event_ref: str
