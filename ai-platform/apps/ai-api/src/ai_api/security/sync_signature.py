"""HMAC-SHA256 request signatures for the enterprise -> AI event sync.

Header format (``X-Helix-Signature``)::

    t=<unix seconds>,v1=<hex hmac>

The signed message is ``"<t>.<raw request body>"``. The receiver recomputes the
HMAC with each configured secret (current, then previous during rotation) and
compares in constant time. A timestamp outside the tolerance window is rejected
so a captured request cannot be replayed later.

Pure functions only: no I/O, no settings access, so they are trivially testable
and the verifier can be swapped for mTLS later without touching the endpoint.
"""

from __future__ import annotations

import hashlib
import hmac
import time

SIGNATURE_HEADER = "X-Helix-Signature"
_SCHEME = "v1"


class SignatureError(Exception):
    """The request is not authentic. ``reason`` is safe to log, never to echo."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def sign(secret: str, body: bytes, timestamp: int) -> str:
    """Return the header value for ``body`` signed at ``timestamp``."""

    digest = hmac.new(
        secret.encode("utf-8"), f"{timestamp}.".encode() + body, hashlib.sha256
    ).hexdigest()
    return f"t={timestamp},{_SCHEME}={digest}"


def _parse(header: str) -> tuple[int, list[str]]:
    timestamp: int | None = None
    candidates: list[str] = []
    for part in header.split(","):
        key, _, value = part.strip().partition("=")
        if key == "t":
            try:
                timestamp = int(value)
            except ValueError as exc:
                raise SignatureError("malformed_timestamp") from exc
        elif key == _SCHEME and value:
            candidates.append(value.lower())
    if timestamp is None:
        raise SignatureError("missing_timestamp")
    if not candidates:
        raise SignatureError("missing_signature")
    return timestamp, candidates


def verify(
    secrets: list[str],
    header: str | None,
    body: bytes,
    *,
    tolerance_seconds: int,
    now: float | None = None,
) -> None:
    """Raise :class:`SignatureError` unless the request is authentic and fresh."""

    usable = [secret for secret in secrets if secret]
    if not usable:
        raise SignatureError("not_configured")
    if not header:
        raise SignatureError("missing_header")
    timestamp, candidates = _parse(header)
    current = time.time() if now is None else now
    if abs(current - timestamp) > tolerance_seconds:
        raise SignatureError("timestamp_out_of_tolerance")
    message = f"{timestamp}.".encode() + body
    for secret in usable:
        expected = hmac.new(secret.encode("utf-8"), message, hashlib.sha256).hexdigest()
        for candidate in candidates:
            if hmac.compare_digest(expected, candidate):
                return
    raise SignatureError("signature_mismatch")


__all__ = ["SIGNATURE_HEADER", "SignatureError", "sign", "verify"]
