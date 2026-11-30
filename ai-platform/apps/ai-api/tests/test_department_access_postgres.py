# ruff: noqa: E501 - SQL literals are kept on one line for readability
"""Real PostgreSQL coverage for department access on synced enterprise records (migration 0029).

AI_TEST_POSTGRES=1 pytest -o addopts="" tests/test_department_access_postgres.py
"""

from __future__ import annotations

import json
import os
import socket

import pytest

from ai_api.config.settings import get_settings
from ai_api.infrastructure.db import PostgresDatabase, system_scope, tenant_scope

pytestmark = pytest.mark.integration

TENANT = 990581
OTHER_TENANT = 990582
ENG, DESIGN, MFG = 14, 15, 16
SOURCE = "helix-enterprise"


def _requires_postgres() -> None:
    if os.environ.get("AI_TEST_POSTGRES", "") != "1":
        pytest.skip("set AI_TEST_POSTGRES=1 to run PostgreSQL department-access tests")
    settings = get_settings()
    try:
        with socket.create_connection((settings.postgres_host, settings.postgres_port), timeout=1):
            pass
    except OSError:
        pytest.skip("PostgreSQL is not reachable")


def _scope(**types: dict) -> str:
    full = {
        "allow_all": False,
        "allow_orgs": [],
        "deny_orgs": [],
        "allow_ids": [],
        "deny_ids": [],
        "truncated": False,
    }
    return json.dumps({"types": {name: {**full, **spec} for name, spec in types.items()}})


async def _cleanup(db: PostgresDatabase) -> None:
    with system_scope():
        for table in (
            "graph_relationships",
            "graph_entities",
            "product_revisions",
            "product_items",
            "record_access",
        ):
            await db.execute(
                f"DELETE FROM ai.{table} WHERE tenant_id = ANY($1::bigint[])",
                [TENANT, OTHER_TENANT],
            )


async def _seed(db: PostgresDatabase) -> dict[str, int]:
    ids: dict[str, int] = {}
    with system_scope():
        for key, ext, org, source in (
            ("eng", "501", ENG, SOURCE),
            ("design", "502", DESIGN, SOURCE),
            ("mfg", "503", MFG, SOURCE),
            ("native", None, None, None),
        ):
            row = await db.fetchrow(
                "INSERT INTO ai.product_items (tenant_id, item_type, item_key, name, external_id, source_system) "
                "VALUES ($1, 'part', $2, $2, $3, $4) RETURNING id",
                TENANT,
                f"DA-{key}",
                ext,
                source,
            )
            ids[key] = row["id"]
            if ext:
                await db.execute(
                    "INSERT INTO ai.record_access (tenant_id, object_type, object_id, organization_id) VALUES ($1, 'pdm_item', $2, $3)",
                    TENANT,
                    ext,
                    org,
                )
            await db.execute(
                "INSERT INTO ai.product_revisions (tenant_id, item_id, revision) VALUES ($1, $2, 'A')",
                TENANT,
                row["id"],
            )
        for key in ("eng", "mfg"):
            ent = await db.fetchrow(
                "INSERT INTO ai.graph_entities (tenant_id, entity_type, stable_key, name, access_type, access_id) "
                "VALUES ($1, 'part', $2, $2, 'pdm_item', $3) RETURNING id",
                TENANT,
                f"da-{key}",
                "501" if key == "eng" else "503",
            )
            ids[f"entity_{key}"] = ent["id"]
        await db.execute(
            "INSERT INTO ai.graph_relationships (tenant_id, relationship_type, source_entity_id, target_entity_id) "
            "VALUES ($1, 'related_to', $2, $3)",
            TENANT,
            ids["entity_eng"],
            ids["entity_mfg"],
        )
    return ids


@pytest.fixture()
async def db():
    _requires_postgres()
    database = PostgresDatabase(get_settings())
    await database.connect()
    await _cleanup(database)
    ids = await _seed(database)
    try:
        yield database, ids
    finally:
        await _cleanup(database)
        await database.close()


async def _items(db: PostgresDatabase, scope: str | None) -> list[str]:
    with tenant_scope(TENANT, access_scope=scope):
        return sorted(
            r["item_key"]
            for r in await db.fetch(
                "SELECT item_key FROM ai.product_items WHERE tenant_id = $1", TENANT
            )
        )


async def test_unscoped_work_sees_everything(db) -> None:
    database, _ = db
    assert await _items(database, None) == ["DA-design", "DA-eng", "DA-mfg", "DA-native"]


async def test_a_department_sees_its_own_records_and_ai_native_ones(db) -> None:
    database, _ = db
    scope = _scope(pdm_item={"allow_orgs": [ENG, DESIGN]})
    assert await _items(database, scope) == ["DA-design", "DA-eng", "DA-native"]
    assert await _items(database, _scope(pdm_item={"allow_orgs": [MFG]})) == ["DA-mfg", "DA-native"]


async def test_everywhere_and_no_permission(db) -> None:
    database, _ = db
    assert await _items(database, _scope(pdm_item={"allow_all": True})) == [
        "DA-design",
        "DA-eng",
        "DA-mfg",
        "DA-native",
    ]
    assert await _items(database, json.dumps({"types": {}})) == ["DA-native"], (
        "no permission on the type shows no synced items"
    )


async def test_shares_and_hides_are_per_record(db) -> None:
    database, _ = db
    shared = _scope(pdm_item={"allow_orgs": [MFG], "allow_ids": [501]})
    assert await _items(database, shared) == ["DA-eng", "DA-mfg", "DA-native"]
    hidden = _scope(pdm_item={"allow_all": True, "deny_ids": [503]})
    assert await _items(database, hidden) == ["DA-design", "DA-eng", "DA-native"]
    denied_dept = _scope(pdm_item={"allow_all": True, "deny_orgs": [DESIGN]})
    assert await _items(database, denied_dept) == ["DA-eng", "DA-mfg", "DA-native"]


async def test_children_follow_their_parent(db) -> None:
    database, _ = db
    with tenant_scope(TENANT, access_scope=_scope(pdm_item={"allow_orgs": [ENG]})):
        rows = await database.fetch(
            "SELECT i.item_key FROM ai.product_revisions r JOIN ai.product_items i ON i.id = r.item_id WHERE r.tenant_id = $1",
            TENANT,
        )
        assert sorted(r["item_key"] for r in rows) == ["DA-eng", "DA-native"]
        count = await database.fetchrow(
            "SELECT count(*) AS c FROM ai.product_revisions WHERE tenant_id = $1", TENANT
        )
        assert count["c"] == 2, "revisions of hidden items are hidden even when counted directly"


async def test_graph_entities_and_edges_follow_the_record(db) -> None:
    database, _ = db
    with tenant_scope(TENANT, access_scope=_scope(pdm_item={"allow_orgs": [ENG]})):
        entities = await database.fetch(
            "SELECT stable_key FROM ai.graph_entities WHERE tenant_id = $1", TENANT
        )
        assert [e["stable_key"] for e in entities] == ["da-eng"]
        edges = await database.fetch(
            "SELECT id FROM ai.graph_relationships WHERE tenant_id = $1", TENANT
        )
        assert edges == [], "an edge to a hidden record is not shown"
    with tenant_scope(TENANT, access_scope=_scope(pdm_item={"allow_orgs": [ENG, MFG]})):
        assert (
            len(
                await database.fetch(
                    "SELECT id FROM ai.graph_relationships WHERE tenant_id = $1", TENANT
                )
            )
            == 1
        )


async def test_another_tenants_scope_never_widens_access(db) -> None:
    database, _ = db
    with tenant_scope(OTHER_TENANT, access_scope=_scope(pdm_item={"allow_all": True})):
        assert (
            await database.fetch("SELECT id FROM ai.product_items WHERE tenant_id = $1", TENANT)
            == []
        )


async def test_proposals_about_hidden_records_are_hidden(db) -> None:
    database, _ = db
    with system_scope():
        for ref, access_id in (("A", "501"), ("B", "503"), ("C", None)):
            await database.execute(
                "INSERT INTO ai.copilot_actions (tenant_id, action_type, target, summary, operation_hash, "
                "access_type, access_id) VALUES ($1, 'x', 't', $2, $3, $4, $5)",
                TENANT,
                f"proposal {ref}",
                f"da-hash-{ref}",
                "pdm_item" if access_id else None,
                access_id,
            )
    try:
        scope = _scope(pdm_item={"allow_orgs": [ENG]})
        with tenant_scope(TENANT, access_scope=scope):
            seen = await database.fetch(
                "SELECT summary FROM ai.copilot_actions WHERE tenant_id = $1", TENANT
            )
        assert sorted(r["summary"] for r in seen) == ["proposal A", "proposal C"]
        with tenant_scope(TENANT):
            assert (
                len(
                    await database.fetch(
                        "SELECT id FROM ai.copilot_actions WHERE tenant_id = $1", TENANT
                    )
                )
                == 3
            )
    finally:
        with system_scope():
            await database.execute("DELETE FROM ai.copilot_actions WHERE tenant_id = $1", TENANT)
