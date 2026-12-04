"""Enterprise -> AI event sync endpoint (HMAC-signed, no user principal)."""

from __future__ import annotations

from functools import lru_cache
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from pydantic import ValidationError as PydanticValidationError

from ai_api.api.deps import PrincipalDep, SettingsDep, UsageServiceDep, require_capability
from ai_api.application.services.context import require_tenant
from ai_api.application.services.sync_service import SyncService
from ai_api.config.settings import Settings, get_settings
from ai_api.domain.errors import (
    AuthenticationError,
    ServiceUnavailableError,
    ValidationError,
)
from ai_api.infrastructure.db.tenant_context import tenant_scope
from ai_api.infrastructure.sync import build_sync_inbox
from ai_api.infrastructure.sync.drift import build_sync_drift
from ai_api.schemas.sync import SyncAck, SyncDriftQuery, SyncEventIn, SyncUsageQuery
from ai_api.security.permissions import CAP_AUDIT_READ
from ai_api.security.sync_signature import SIGNATURE_HEADER, SignatureError, verify
from ai_api.telemetry.logging import get_logger

router = APIRouter(tags=["sync"])
logger = get_logger("sync")


@lru_cache(maxsize=1)
def get_sync_service() -> SyncService:
    settings = get_settings()
    return SyncService(build_sync_inbox(settings), build_sync_drift(settings))


async def _authenticated_body(request: Request, settings: Settings) -> bytes:
    """The raw body of a request signed with the shared sync secret (401/503 otherwise)."""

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
    return body


@router.post("/sync/events", response_model=SyncAck)
async def receive_event(
    request: Request,
    settings: SettingsDep,
    service: Annotated[SyncService, Depends(get_sync_service)],
) -> SyncAck:
    body = await _authenticated_body(request, settings)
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


@router.post("/sync/drift")
async def drift_report(
    request: Request,
    settings: SettingsDep,
    service: Annotated[SyncService, Depends(get_sync_service)],
) -> dict[str, object]:
    """Counts the AI platform holds from the enterprise for one tenant (signed, read-only).

    Authenticated like the event endpoint (HMAC with the shared sync secret), so the enterprise can
    run a drift check without holding a user session. The tenant is taken from the signed body.
    """

    body = await _authenticated_body(request, settings)
    try:
        query = SyncDriftQuery.model_validate_json(body)
    except PydanticValidationError as exc:
        raise ValidationError("Invalid drift request.") from exc
    return await service.drift(query.tenant_id)


@router.post("/sync/usage")
async def usage_report(
    request: Request,
    settings: SettingsDep,
    usage: UsageServiceDep,
) -> dict[str, object]:
    """What one tenant used of the AI platform since a time (signed, read-only).

    Authenticated like the other sync endpoints, so the enterprise can meter AI use per customer
    without a user session. The tenant is taken from the signed body.
    """

    body = await _authenticated_body(request, settings)
    try:
        query = SyncUsageQuery.model_validate_json(body)
    except PydanticValidationError as exc:
        raise ValidationError("Invalid usage request.") from exc
    with tenant_scope(query.tenant_id):
        return await usage.summary(query.tenant_id, since=query.since)
