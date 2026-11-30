"""Enterprise -> AI event sync: HMAC verification and the /sync/events endpoint."""

from __future__ import annotations

import json
import time
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr

from ai_api.api.deps import get_principal
from ai_api.api.v1.routes.sync import get_sync_service
from ai_api.application.services.sync_service import SyncService
from ai_api.config.settings import get_settings
from ai_api.infrastructure.sync import InMemorySyncInbox
from ai_api.infrastructure.sync.postgres_inbox import parse_occurred_at
from ai_api.main import create_app
from ai_api.security.policies import Principal
from ai_api.security.sync_signature import SIGNATURE_HEADER, SignatureError, sign, verify

SECRET = "unit-test-secret"
URL = "/api/v1/ai/sync/events"


def _event(**overrides: object) -> dict:
    event = {
        "event_ref": "EVT-1",
        "event_type": "ChangeOrderApproved",
        "event_version": 1,
        "tenant_id": 7,
        "source_module": "change",
        "object_type": "change_order",
        "object_id": "42",
        "payload": {"number": "CO-42"},
    }
    event.update(overrides)
    return event


def _body(event: dict) -> bytes:
    return json.dumps(event).encode("utf-8")


# --- signature primitives -------------------------------------------------


def test_valid_signature_verifies() -> None:
    body = b'{"a":1}'
    header = sign(SECRET, body, 1_000)
    verify([SECRET], header, body, tolerance_seconds=300, now=1_100)


def test_tampered_body_is_rejected() -> None:
    header = sign(SECRET, b'{"a":1}', 1_000)
    with pytest.raises(SignatureError) as exc:
        verify([SECRET], header, b'{"a":2}', tolerance_seconds=300, now=1_000)
    assert exc.value.reason == "signature_mismatch"


def test_wrong_secret_is_rejected() -> None:
    header = sign("other-secret", b"x", 1_000)
    with pytest.raises(SignatureError):
        verify([SECRET], header, b"x", tolerance_seconds=300, now=1_000)


@pytest.mark.parametrize("now", [1_000 + 301, 1_000 - 301])
def test_timestamp_outside_tolerance_is_rejected(now: int) -> None:
    header = sign(SECRET, b"x", 1_000)
    with pytest.raises(SignatureError) as exc:
        verify([SECRET], header, b"x", tolerance_seconds=300, now=now)
    assert exc.value.reason == "timestamp_out_of_tolerance"


def test_previous_secret_accepted_during_rotation() -> None:
    header = sign("old-secret", b"x", 1_000)
    verify([SECRET, "old-secret"], header, b"x", tolerance_seconds=300, now=1_000)


@pytest.mark.parametrize(
    ("header", "reason"),
    [
        (None, "missing_header"),
        ("", "missing_header"),
        ("v1=abc", "missing_timestamp"),
        ("t=abc,v1=abc", "malformed_timestamp"),
        ("t=1000", "missing_signature"),
    ],
)
def test_malformed_headers_are_rejected(header: str | None, reason: str) -> None:
    with pytest.raises(SignatureError) as exc:
        verify([SECRET], header, b"x", tolerance_seconds=300, now=1_000)
    assert exc.value.reason == reason


def test_no_configured_secret_fails_closed() -> None:
    header = sign(SECRET, b"x", 1_000)
    for secrets in ([], [""], ["", ""]):
        with pytest.raises(SignatureError) as exc:
            verify(secrets, header, b"x", tolerance_seconds=300, now=1_000)
        assert exc.value.reason == "not_configured"


# --- endpoint -------------------------------------------------------------


@pytest.fixture()
def inbox() -> InMemorySyncInbox:
    return InMemorySyncInbox()


_APP = create_app()  # built once: app construction dominates the runtime of these tests


def _client(inbox: InMemorySyncInbox, **settings_overrides: object) -> TestClient:
    app = _APP
    settings = get_settings().model_copy(update=settings_overrides)
    app.dependency_overrides[get_settings] = lambda: settings
    app.dependency_overrides[get_sync_service] = lambda: SyncService(inbox)
    return TestClient(app)


def _enabled(inbox: InMemorySyncInbox, **extra: object) -> TestClient:
    return _client(inbox, ai_sync_enabled=True, ai_sync_secret=SecretStr(SECRET), **extra)


def _post(client: TestClient, event: dict, *, secret: str = SECRET, when: int | None = None):
    body = _body(event)
    header = sign(secret, body, int(time.time()) if when is None else when)
    return client.post(
        URL, content=body, headers={SIGNATURE_HEADER: header, "Content-Type": "application/json"}
    )


async def test_signed_event_is_recorded(inbox: InMemorySyncInbox) -> None:
    response = _post(_enabled(inbox), _event())
    assert response.status_code == 200, response.text
    assert response.json() == {"accepted": True, "duplicate": False, "event_ref": "EVT-1"}
    assert await inbox.count(7) == 1


async def test_redelivery_is_idempotent(inbox: InMemorySyncInbox) -> None:
    client = _enabled(inbox)
    assert _post(client, _event()).json()["duplicate"] is False
    again = _post(client, _event())
    assert again.status_code == 200
    assert again.json()["duplicate"] is True
    assert await inbox.count(7) == 1


async def test_same_event_ref_in_another_tenant_is_not_a_duplicate(
    inbox: InMemorySyncInbox,
) -> None:
    client = _enabled(inbox)
    _post(client, _event(tenant_id=7))
    other = _post(client, _event(tenant_id=8))
    assert other.json()["duplicate"] is False
    assert await inbox.count(7) == 1
    assert await inbox.count(8) == 1


async def test_bad_signature_is_401_and_records_nothing(inbox: InMemorySyncInbox) -> None:
    response = _post(_enabled(inbox), _event(), secret="wrong")
    assert response.status_code == 401
    assert "signature" in response.json()["error"]["message"].lower()
    assert await inbox.count(7) == 0


async def test_replayed_old_request_is_401(inbox: InMemorySyncInbox) -> None:
    response = _post(_enabled(inbox), _event(), when=int(time.time()) - 3_600)
    assert response.status_code == 401
    assert await inbox.count(7) == 0


async def test_missing_signature_header_is_401(inbox: InMemorySyncInbox) -> None:
    response = _enabled(inbox).post(URL, content=_body(_event()))
    assert response.status_code == 401
    assert await inbox.count(7) == 0


def test_disabled_endpoint_is_503_even_with_valid_signature(inbox: InMemorySyncInbox) -> None:
    client = _client(inbox, ai_sync_enabled=False, ai_sync_secret=SecretStr(SECRET))
    assert _post(client, _event()).status_code == 503


def test_enabled_without_secret_fails_closed(inbox: InMemorySyncInbox) -> None:
    client = _client(inbox, ai_sync_enabled=True, ai_sync_secret=SecretStr(""))
    assert _post(client, _event(), secret="anything").status_code == 503


async def test_rotation_previous_secret_still_accepted(inbox: InMemorySyncInbox) -> None:
    client = _enabled(inbox, ai_sync_secret_previous=SecretStr("old-secret"))
    assert _post(client, _event(), secret="old-secret").status_code == 200
    assert await inbox.count(7) == 1


@pytest.mark.parametrize(
    "bad",
    [
        {"tenant_id": 0},
        {"tenant_id": "abc"},
        {"event_type": "bad type!"},
        {"event_ref": ""},
        {"payload": {"blob": "x" * 70_000}},
    ],
)
async def test_invalid_event_is_422_after_valid_signature(
    inbox: InMemorySyncInbox, bad: dict
) -> None:
    response = _post(_enabled(inbox), _event(**bad))
    assert response.status_code == 422
    assert await inbox.count(7) == 0


async def test_unknown_fields_are_ignored_not_stored(inbox: InMemorySyncInbox) -> None:
    response = _post(_enabled(inbox), _event(unexpected="x", is_admin=True))
    assert response.status_code == 200
    row = next(iter(inbox._rows.values()))
    assert "unexpected" not in row
    assert "is_admin" not in row


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("2026-11-29T10:30:00Z", "2026-11-29T10:30:00+00:00"),
        ("2026-11-29T10:30:00+05:30", "2026-11-29T10:30:00+05:30"),
        ("2026-11-29T10:30:00", "2026-11-29T10:30:00+00:00"),  # naive is treated as UTC
        ("not a date", None),
        ("", None),
        (None, None),
    ],
)
def test_occurred_at_parses_to_an_aware_datetime(value: str | None, expected: str | None) -> None:
    parsed = parse_occurred_at(value)
    assert (parsed.isoformat() if parsed else None) == expected


def _status_client(inbox: InMemorySyncInbox, permissions: frozenset[str]) -> TestClient:
    client = _enabled(inbox)
    principal = Principal(user_id="u", username="u", tenant_id=7, permissions=permissions)
    _APP.dependency_overrides[get_principal] = lambda: principal
    return client


async def test_status_reports_the_callers_tenant_backlog(inbox: InMemorySyncInbox) -> None:
    client = _status_client(inbox, frozenset({"*:*"}))
    try:
        _post(client, _event(event_ref="S-1"))
        _post(client, _event(event_ref="S-2"))
        _post(client, _event(event_ref="S-3", tenant_id=8))  # another tenant: not counted
        body = client.get("/api/v1/ai/sync/status").json()
    finally:
        _APP.dependency_overrides.pop(get_principal, None)
    assert body["counts"] == {"received": 2}
    assert (body["pending"], body["failed"]) == (2, 0)
    assert body["failed_reasons"] == []
    assert 0 <= body["oldest_pending_seconds"] < 60


async def test_status_shows_how_long_the_oldest_event_has_waited_and_why_rows_failed(
    inbox: InMemorySyncInbox,
) -> None:
    client = _status_client(inbox, frozenset({"*:*"}))
    try:
        assert client.get("/api/v1/ai/sync/status").json()["oldest_pending_seconds"] is None
        _post(client, _event(event_ref="W-1"))
        _post(client, _event(event_ref="W-2"))
        inbox._rows[(7, "W-1")]["received_at"] -= timedelta(minutes=10)  # noqa: SLF001
        row = inbox._rows[(7, "W-2")]  # noqa: SLF001
        await inbox.finish(7, row["id"], "failed", "schema mismatch")
        body = client.get("/api/v1/ai/sync/status").json()
    finally:
        _APP.dependency_overrides.pop(get_principal, None)
    assert 590 <= body["oldest_pending_seconds"] <= 700
    assert body["failed"] == 1
    assert body["failed_reasons"] == [{"reason": "schema mismatch", "count": 1}]


def test_status_requires_a_read_capability(inbox: InMemorySyncInbox) -> None:
    client = _status_client(inbox, frozenset())
    try:
        assert client.get("/api/v1/ai/sync/status").status_code == 403
    finally:
        _APP.dependency_overrides.pop(get_principal, None)
