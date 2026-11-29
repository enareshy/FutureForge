"""INC-04: knowledge source/document deletion is authorized, tenant-scoped, permanent, audited."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import pytest
from fastapi.testclient import TestClient

from ai_api.api import deps as deps_module
from ai_api.api.deps import get_ai_repository, get_principal
from ai_api.infrastructure.repositories import InMemoryAiRepository
from ai_api.main import create_app
from ai_api.security.policies import Principal

POWER_USER = frozenset({"*:*"})
READ_ONLY = frozenset({"ai.knowledge:read", "ai.retrieval:execute"})


@contextmanager
def _client(
    repository: InMemoryAiRepository, principal: Principal
) -> Iterator[TestClient]:
    deps_module._rate_limiters.clear()
    app = create_app()
    app.dependency_overrides[get_ai_repository] = lambda: repository
    app.dependency_overrides[get_principal] = lambda: principal
    try:
        with TestClient(app) as client:
            yield client
    finally:
        app.dependency_overrides.clear()


def _principal(name: str = "admin", permissions: frozenset[str] = POWER_USER, tenant_id: int = 1):
    return Principal(
        user_id=name, username=name, tenant_id=tenant_id, actor_id=7, permissions=permissions
    )


@pytest.fixture()
def repository() -> InMemoryAiRepository:
    return InMemoryAiRepository()


def _seed(client: TestClient, code: str = "ops") -> tuple[dict[str, Any], dict[str, Any]]:
    source = client.post(
        "/api/v1/ai/knowledge/sources",
        json={"code": code, "name": "Operations manuals", "kind": "manual"},
    ).json()
    response = client.post(
        f"/api/v1/ai/knowledge/sources/{source['id']}/ingest",
        json={
            "documents": [
                {"external_id": "pump", "title": "Pump guide", "text": "Pump lubrication."}
            ]
        },
    )
    assert response.status_code == 202, response.text
    documents = client.get(f"/api/v1/ai/knowledge/sources/{source['id']}/documents").json()["items"]
    return source, documents[0]


def _audit(repository: InMemoryAiRepository, action: str) -> list[dict[str, Any]]:
    return [event for event in repository._audit if event["action"] == action]


def test_deleting_a_source_requires_the_write_capability(repository) -> None:
    with _client(repository, _principal()) as admin:
        source, _doc = _seed(admin)
    with _client(repository, _principal("reader", READ_ONLY)) as reader:
        response = reader.delete(f"/api/v1/ai/knowledge/sources/{source['id']}")
        assert response.status_code == 403
        doc_response = reader.delete("/api/v1/ai/knowledge/documents/1")
        assert doc_response.status_code == 403
    with _client(repository, _principal()) as admin:
        assert admin.get(f"/api/v1/ai/knowledge/sources/{source['id']}").status_code == 200
    assert _audit(repository, "ai.knowledge_source.delete") == []


def test_another_tenant_cannot_delete_a_source_or_document(repository) -> None:
    with _client(repository, _principal(tenant_id=1)) as tenant1:
        source, document = _seed(tenant1)
    with _client(repository, _principal("intruder", tenant_id=2)) as tenant2:
        assert tenant2.delete(f"/api/v1/ai/knowledge/sources/{source['id']}").status_code == 404
        assert tenant2.delete(f"/api/v1/ai/knowledge/documents/{document['id']}").status_code == 404
    with _client(repository, _principal(tenant_id=1)) as tenant1:
        assert tenant1.get(f"/api/v1/ai/knowledge/sources/{source['id']}").status_code == 200
        listed = tenant1.get(f"/api/v1/ai/knowledge/sources/{source['id']}/documents").json()
        assert listed["meta"]["total"] == 1
    assert _audit(repository, "ai.knowledge_source.delete") == []
    assert _audit(repository, "ai.document.delete") == []


def test_source_delete_is_permanent_and_audited_with_what_was_deleted(repository) -> None:
    with _client(repository, _principal()) as client:
        source, _document = _seed(client)
        response = client.delete(f"/api/v1/ai/knowledge/sources/{source['id']}")
        assert response.status_code == 204
        assert client.get(f"/api/v1/ai/knowledge/sources/{source['id']}").status_code == 404
        # There is no restore operation to call.
        for path in ("restore", "undelete", "recover"):
            attempt = client.post(f"/api/v1/ai/knowledge/sources/{source['id']}/{path}")
            assert attempt.status_code in (404, 405)
        # Deleting again is a clean 404, not a second destructive act.
        assert client.delete(f"/api/v1/ai/knowledge/sources/{source['id']}").status_code == 404

    events = _audit(repository, "ai.knowledge_source.delete")
    assert len(events) == 1
    event = events[0]
    assert event["tenant_id"] == 1
    assert event["actor_id"] == 7
    assert event["resource_id"] == str(source["id"])
    assert event["detail"]["code"] == "ops"
    assert event["detail"]["name"] == "Operations manuals"
    assert event["detail"]["reversible"] is False


def test_document_delete_is_permanent_and_audited_with_what_was_deleted(repository) -> None:
    with _client(repository, _principal()) as client:
        source, document = _seed(client)
        response = client.delete(f"/api/v1/ai/knowledge/documents/{document['id']}")
        assert response.status_code == 204
        listed = client.get(f"/api/v1/ai/knowledge/sources/{source['id']}/documents").json()
        assert listed["meta"]["total"] == 0
        assert client.delete(f"/api/v1/ai/knowledge/documents/{document['id']}").status_code == 404

    events = _audit(repository, "ai.document.delete")
    assert len(events) == 1
    detail = events[0]["detail"]
    assert detail["external_id"] == "pump"
    assert detail["title"] == "Pump guide"
    assert detail["source_id"] == source["id"]
    assert detail["reversible"] is False
    assert events[0]["actor_id"] == 7
