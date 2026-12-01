"""Against a real PostgreSQL. Runs only when HELIX_BACKUP_IT=1 and PGHOST/PGUSER/PGPASSWORD point at a server that lets the
user create databases, with the PostgreSQL 16 client tools (and gpg) on the PATH."""

from __future__ import annotations

import os
import shutil
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import helix_backup as hb

pytestmark = pytest.mark.skipif(os.environ.get("HELIX_BACKUP_IT") != "1", reason="set HELIX_BACKUP_IT=1 with a PostgreSQL server")

SOURCE = "helix_it_source"


@pytest.fixture
def source(monkeypatch, tmp_path):
    cfg = hb.Config(
        database=SOURCE,
        destination=str(tmp_path / "primary"),
        copy_destination=str(tmp_path / "second"),
        passphrase="integration passphrase" if shutil.which("gpg") else "",
        lock_dir=str(tmp_path / "locks"),
        pg_dump=os.environ.get("PG_DUMP_BIN", "pg_dump"),
        pg_restore=os.environ.get("PG_RESTORE_BIN", "pg_restore"),
        psql=os.environ.get("PSQL_BIN", "psql"),
    )
    monkeypatch.setenv("PGDATABASE", SOURCE)
    hb.psql_scalar(cfg, f"DROP DATABASE IF EXISTS {SOURCE}", database="postgres")
    hb.psql_scalar(cfg, f"CREATE DATABASE {SOURCE}", database="postgres")
    hb.psql_scalar(
        cfg,
        "CREATE TABLE schema_migrations(id serial primary key, name text);"
        "INSERT INTO schema_migrations(name) VALUES ('postgres_014'), ('postgres_015');"
        "CREATE TABLE organizations(id serial primary key, code text);"
        "INSERT INTO organizations(code) SELECT 'org' || g FROM generate_series(1, 25) g;"
        "CREATE TABLE users(id serial primary key, username text);"
        "INSERT INTO users(username) SELECT 'u' || g FROM generate_series(1, 120) g",
    )
    yield cfg
    hb.psql_scalar(cfg, f"DROP DATABASE IF EXISTS {SOURCE}", database="postgres")


def test_backup_verify_and_drill_on_a_real_database(source) -> None:
    manifest = hb.create_backup(source)
    assert manifest["table_counts"] == {"schema_migrations": 2, "organizations": 25, "users": 120}
    assert manifest["latest_migration"] == "postgres_015"
    for root in (source.destination, source.copy_destination):
        assert hb.complete_runs(hb.LocalDestination(root)) == [manifest["run_id"]]

    destination = hb.LocalDestination(source.destination)
    assert hb.verify(source, destination, manifest["run_id"])["verified"] is True

    report = hb.drill(source, destination, manifest["run_id"])
    assert report["ok"] is True and report["differences"] == {}
    left = hb.psql_scalar(source, "SELECT count(*) FROM pg_database WHERE datname LIKE 'helix_drill_%'", database="postgres")
    assert left == "0", "the scratch database is dropped"


def test_restore_refuses_the_source_and_never_overwrites(source) -> None:
    manifest = hb.create_backup(source)
    destination = hb.LocalDestination(source.destination)
    with pytest.raises(hb.BackupError, match="source or a system"):
        hb.restore(source, destination, manifest["run_id"], SOURCE, SOURCE)
    first = hb.restore(source, destination, manifest["run_id"], "helix_it_restored", "helix_it_restored")
    try:
        assert first["ok"] is True
        with pytest.raises(hb.BackupError, match="already exists"):
            hb.restore(source, destination, manifest["run_id"], "helix_it_restored", "helix_it_restored")
    finally:
        hb.psql_scalar(source, "DROP DATABASE IF EXISTS helix_it_restored", database="postgres")


def test_a_damaged_backup_is_caught(source) -> None:
    manifest = hb.create_backup(source)
    destination = hb.LocalDestination(source.destination)
    stored = next(f for f in manifest["files"] if f["plain_name"] == "database.dump")
    path = Path(source.destination) / manifest["run_id"] / stored["name"]
    path.write_bytes(path.read_bytes() + b"x")
    with pytest.raises(hb.BackupError, match="checksum"):
        hb.verify(source, destination, manifest["run_id"])
