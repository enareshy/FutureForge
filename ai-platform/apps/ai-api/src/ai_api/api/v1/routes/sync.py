"""Enterprise -> AI event sync endpoint (HMAC-signed, no user principal)."""

from __future__ import annotations

from functools import lru_cache
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from pydantic import ValidationError as PydanticValidationError

from ai_api.api.deps import PrincipalDep, SettingsDep, require_capability
from ai_api.application.services.context import require_tenant
from ai_api.application.services.sync_service import SyncService
from ai_api.config.settings import get_settings
from ai_api.domain.errors import (
    AuthenticationError,
    ServiceUnavailableError,
    ValidationError,
)
from ai_api.infrastructure.sync import build_sync_inbox
from ai_api.schemas.sync import SyncAck, SyncEventIn
from ai_api.security.permissions import CAP_AUDIT_READ
from ai_api.security.sync_signature import SIGNATURE_HEADER, SignatureError, verify
from ai_api.telemetry.logging import get_logger

router = APIRouter(tags=["sync"])
logger = get_logger("sync")


@lru_cache(maxsize=1)
def get_sync_service() -> SyncService:
    return SyncService(build_sync_inbox(get_settings()))


@router.post("/sync/events", response_model=SyncAck)
async def receive_event(
    request: Request,
    settings: SettingsDep,
    service: Annotated[SyncService, Depends(get_sync_service)],
) -> SyncAck:
    if not settings.ai_sync_enabled:
        raise ServiceUnavailableError("Enterprise event sync is not enabled.")
    secrets = [
        settings.ai_sync_secret.get_secret_value(),
        settings.ai_sync_secret_previous.get_secret_value(),
    ]
    body = await request.body()
    try:
        verify(
            secrets,
            request.headers.get(SIGNATURE_HEADER),
            body,
            tolerance_seconds=settings.ai_sync_tolerance_seconds,
        )
    except SignatureError as exc:
        # The reason is logged for operators; the caller only learns "unauthorized".
        logger.warning("sync.signature_rejected", reason=exc.reason)
        if exc.reason == "not_configured":
            raise ServiceUnavailableError("Enterprise event sync is not configured.") from exc
        raise AuthenticationError("Invalid signature.") from exc
    try:
        event = SyncEventIn.model_validate_json(body)
    except PydanticValidationError as exc:
        raise ValidationError(
            "Invalid sync event.",
            details={"errors": [{"loc": list(e["loc"]), "msg": e["msg"]} for e in exc.errors()]},
        ) from exc
    return await service.ingest(event)


@router.get(
    "/sync/status",
    dependencies=[Depends(require_capability(CAP_AUDIT_READ))],
)
async def sync_status(
    principal: PrincipalDep,
    service: Annotated[SyncService, Depends(get_sync_service)],
) -> dict[str, object]:
    """Backlog of events received from the enterprise backend for the caller's tenant."""

    return await service.status(require_tenant(principal))
