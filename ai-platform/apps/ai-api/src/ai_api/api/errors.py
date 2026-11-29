from __future__ import annotations

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from ai_api.domain.errors import DomainError
from ai_api.schemas.common import ErrorDetail, ErrorResponse
from ai_api.telemetry.logging import get_logger

_HTTP_ERROR_CODES = {
    400: "bad_request",
    401: "unauthorized",
    403: "forbidden",
    404: "not_found",
    405: "method_not_allowed",
    409: "conflict",
    413: "payload_too_large",
    415: "unsupported_media_type",
    422: "validation_error",
    429: "rate_limited",
}


# Server-side faults (5xx) must not hand upstream exception text, URLs, hosts or
# configuration values to the caller. The full detail is logged with the request id.
_SENSITIVE_DETAIL_KEYS = frozenset(
    {
        "error", "exception", "traceback", "trace", "stack", "reason", "url", "uri",
        "dsn", "path", "host", "role_profile", "password", "secret", "token", "key",
    }
)
_GENERIC_5XX_MESSAGES = {
    "configuration_error": (
        "The service is not set up to handle this request. Contact your administrator."
    ),
}


def _scrub_details(value):
    if isinstance(value, dict):
        return {
            k: _scrub_details(v)
            for k, v in value.items()
            if str(k).lower() not in _SENSITIVE_DETAIL_KEYS
        }
    if isinstance(value, list):
        return [_scrub_details(v) for v in value]
    return value


def _safe_validation_errors(errors) -> list[dict]:
    """Field, message and type only: never the submitted input or internal context."""
    return [
        {"loc": list(item.get("loc", ())), "msg": item.get("msg", ""), "type": item.get("type", "")}
        for item in errors
    ]


def _request_id(request: Request) -> str | None:
    return getattr(request.state, "request_id", None)


def _error_response(
    status_code: int,
    code: str,
    message: str,
    *,
    details: dict | None = None,
    request_id: str | None = None,
) -> JSONResponse:
    payload = ErrorResponse(
        error=ErrorDetail(
            code=code,
            message=message,
            details=details or {},
            request_id=request_id,
        )
    )
    # Set here as well: an unhandled-exception response is built outside the request
    # context middleware, which would otherwise leave this header off a 500.
    headers = {"x-request-id": request_id} if request_id else None
    return JSONResponse(status_code=status_code, content=payload.model_dump(), headers=headers)


def register_exception_handlers(app: FastAPI) -> None:
    logger = get_logger("errors")

    @app.exception_handler(StarletteHTTPException)
    async def handle_http_exception(
        _request: Request, exc: StarletteHTTPException
    ) -> JSONResponse:
        code = _HTTP_ERROR_CODES.get(exc.status_code, "http_error")
        return _error_response(
            exc.status_code,
            code,
            str(exc.detail),
            request_id=_request_id(_request),
        )

    @app.exception_handler(DomainError)
    async def handle_domain_error(_request: Request, exc: DomainError) -> JSONResponse:
        message, details = exc.message, exc.details
        if exc.http_status >= 500:
            logger.warning(
                "domain_error_5xx",
                code=exc.code,
                path=_request.url.path,
                error_message=exc.message,
                error_details=exc.details,
            )
            message = _GENERIC_5XX_MESSAGES.get(exc.code, message)
            details = _scrub_details(details)
        return _error_response(
            exc.http_status,
            exc.code,
            message,
            details=details,
            request_id=_request_id(_request),
        )

    @app.exception_handler(RequestValidationError)
    async def handle_validation_error(
        _request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        return _error_response(
            422,
            "validation_error",
            "Request validation failed",
            details={"errors": _safe_validation_errors(exc.errors())},
            request_id=_request_id(_request),
        )

    @app.exception_handler(Exception)
    async def handle_unexpected_error(_request: Request, exc: Exception) -> JSONResponse:
        logger.exception("unhandled_error", path=_request.url.path)
        return _error_response(
            500,
            "internal_error",
            "Internal server error",
            request_id=_request_id(_request),
        )
