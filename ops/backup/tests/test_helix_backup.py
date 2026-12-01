from __future__ import annotations

import json
import os
import shutil
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import helix_backup as hb


def make_cfg(tmp_path: Path, **overrides) -> hb.Config:
    values = {"database": "helix", "destination": str(tmp_path / "dest"), "lock_dir": str(tmp_path / "locks")}
    values.update(overrides)
    return hb.Config(**values)


def fake_run(files: dict[str, bytes] | None = None):
    """Stands in for the PostgreSQL client tools: pg_dump writes a payload to its stdout handle."""

    def runner(cmd, *, env, stdin=None, stdout=None, what, timeout=None):
        class Result:
            returncode = 0
            stderr = b""

        result = Result()
        if "--version" in cmd:
            result.stdout = b"pg_dump (PostgreSQL) 16.4 (Debian 16.4-1)"
        elif cmd[0].endswith("pg_dump") or cmd[0] == "pg_dump":
            stdout.write(b"PGDMP-fake-dump-" + os.urandom(16))
            result.stdout = b""
        elif "pg_restore" in cmd[0] and "--list" in cmd:
            result.stdout = b"; Archive created\n123; 1259 16384 TABLE public organizations helix\n"
        else:
            result.stdout = b""
        return result

    return runner


@pytest.fixture
def patched(monkeypatch):
    state = {"counts": {"schema_migrations": 3, "organizations": 4, "users": 9}, "queries": []}
    monkeypatch.setattr(hb, "run", fake_run())

    def scalar(cfg, sql, *, database=None):
        state["queries"].append(sql)
        if "SHOW server_version" in sql:
            return "16.4"
        if "schema_migrations ORDER BY" in sql:
            return "postgres_015"
        return ""

    monkeypatch.setattr(hb, "psql_scalar", scalar)
    monkeypatch.setattr(hb, "table_counts", lambda cfg, database=None: dict(state["counts"]))
    return state


# ── destinations ─────────────────────────────────────────────────────────────────────────────────────────────────────────


def test_local_destination_round_trip_and_key_safety(tmp_path: Path) -> None:
    dest = hb.LocalDestination(tmp_path / "d")
    src = tmp_path / "a.bin"
    src.write_bytes(b"hello")
    dest.put_file("20260101T000000Z-aaaaaa/a.bin", src)
    assert dest.size("20260101T000000Z-aaaaaa/a.bin") == 5
    assert dest.size("20260101T000000Z-aaaaaa/missing") is None
    assert dest.get_bytes("20260101T000000Z-aaaaaa/a.bin") == b"hello"
    assert dest.runs() == ["20260101T000000Z-aaaaaa"]
    with pytest.raises(hb.BackupError):
        dest.put_file("../escape", src)
    dest.delete_run("20260101T000000Z-aaaaaa")
    assert dest.runs() == []


class FakeS3:
    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.extra: dict[str, dict] = {}

    def upload_file(self, path, bucket, key, ExtraArgs=None):
        self.objects[key] = Path(path).read_bytes()
        self.extra[key] = ExtraArgs or {}

    def download_file(self, bucket, key, path):
        Path(path).write_bytes(self.objects[key])

    def head_object(self, Bucket, Key):
        if Key not in self.objects:
            error = Exception("missing")
            error.response = {"Error": {"Code": "404"}}
            raise error
        return {"ContentLength": len(self.objects[Key])}

    def get_paginator(self, name):
        outer = self

        class Paginator:
            def paginate(self, Bucket, Prefix, Delimiter=None):
                keys = sorted(k for k in outer.objects if k.startswith(Prefix))
                if Delimiter:
                    prefixes = sorted({Prefix + k[len(Prefix) :].split("/")[0] + "/" for k in keys if "/" in k[len(Prefix) :]})
                    return [{"CommonPrefixes": [{"Prefix": p} for p in prefixes]}]
                return [{"Contents": [{"Key": k} for k in keys]}]

        return Paginator()

    def delete_objects(self, Bucket, Delete):
        for item in Delete["Objects"]:
            self.objects.pop(item["Key"], None)


def test_s3_destination_prefix_encryption_listing_and_delete(tmp_path: Path) -> None:
    client = FakeS3()
    dest = hb.S3Destination("bkt", "cell-1/db", sse="aws:kms", kms_key_id="alias/b", client=client)
    src = tmp_path / "a"
    src.write_bytes(b"x")
    dest.put_file("20260101T000000Z-aaaaaa/database.dump", src)
    dest.put_bytes("20260101T000000Z-aaaaaa/manifest.json", b"{}")
    assert "cell-1/db/20260101T000000Z-aaaaaa/database.dump" in client.objects
    assert client.extra["cell-1/db/20260101T000000Z-aaaaaa/database.dump"] == {"ServerSideEncryption": "aws:kms", "SSEKMSKeyId": "alias/b"}
    assert dest.size("20260101T000000Z-aaaaaa/manifest.json") == 2
    assert dest.size("nothing") is None
    assert dest.runs() == ["20260101T000000Z-aaaaaa"]
    dest.delete_run("20260101T000000Z-aaaaaa")
    assert client.objects == {}


def test_open_destination_kinds(tmp_path: Path) -> None:
    assert isinstance(hb.open_destination(str(tmp_path / "x")), hb.LocalDestination)
    assert isinstance(hb.open_destination("dir:" + str(tmp_path / "y")), hb.LocalDestination)
    with pytest.raises(hb.BackupError):
        hb.open_destination("s3:///no-bucket")


# ── the backup flow ──────────────────────────────────────────────────────────────────────────────────────────────────────


def test_backup_stores_dump_and_manifest_with_checksums(tmp_path: Path, patched) -> None:
    cfg = make_cfg(tmp_path)
    manifest = hb.create_backup(cfg)
    dest = hb.LocalDestination(cfg.destination)
    assert hb.complete_runs(dest) == [manifest["run_id"]]
    stored = json.loads(dest.get_bytes(f"{manifest['run_id']}/manifest.json"))
    entry = stored["files"][0]
    assert entry["plain_name"] == "database.dump" and not stored["encrypted"]
    checksum, size = hb.sha256_file(Path(cfg.destination) / manifest["run_id"] / entry["name"])
    assert (checksum, size) == (entry["sha256"], entry["size"])
    assert stored["table_counts"] == patched["counts"]
    assert stored["latest_migration"] == "postgres_015" and stored["server_version"] == "16.4"
    assert "PGPASSWORD" not in json.dumps(stored)


def test_backup_copies_to_a_second_site_and_both_are_complete(tmp_path: Path, patched) -> None:
    cfg = make_cfg(tmp_path, copy_destination=str(tmp_path / "second"))
    manifest = hb.create_backup(cfg)
    for root in (cfg.destination, cfg.copy_destination):
        assert hb.complete_runs(hb.LocalDestination(root)) == [manifest["run_id"]]


def test_a_run_without_a_manifest_is_incomplete(tmp_path: Path) -> None:
    dest = hb.LocalDestination(tmp_path / "d")
    (tmp_path / "d" / "20260101T000000Z-aaaaaa").mkdir()
    (tmp_path / "d" / "20260101T000000Z-aaaaaa" / "database.dump").write_bytes(b"x")
    assert hb.complete_runs(dest) == []
    with pytest.raises(hb.BackupError, match="no complete backup"):
        hb.resolve_run(dest, None)
    with pytest.raises(hb.BackupError, match="no readable manifest"):
        hb.load_manifest(dest, "20260101T000000Z-aaaaaa")


def test_a_failed_dump_leaves_no_backup(tmp_path: Path, patched, monkeypatch) -> None:
    def failing(cmd, **kwargs):
        raise hb.BackupError("database dump failed (exit 1)")

    monkeypatch.setattr(hb, "run", failing)
    cfg = make_cfg(tmp_path)
    with pytest.raises(hb.BackupError):
        hb.create_backup(cfg)
    assert hb.complete_runs(hb.LocalDestination(cfg.destination)) == []


def test_verify_detects_a_damaged_file(tmp_path: Path, patched) -> None:
    cfg = make_cfg(tmp_path)
    manifest = hb.create_backup(cfg)
    dest = hb.LocalDestination(cfg.destination)
    assert hb.verify(cfg, dest, manifest["run_id"])["verified"] is True
    dump = Path(cfg.destination) / manifest["run_id"] / "database.dump"
    dump.write_bytes(dump.read_bytes() + b"tampered")
    with pytest.raises(hb.BackupError, match="checksum"):
        hb.verify(cfg, dest, manifest["run_id"])


@pytest.mark.skipif(shutil.which("gpg") is None, reason="gpg is not installed")
def test_encrypted_backup_round_trip_and_wrong_passphrase(tmp_path: Path, patched) -> None:
    cfg = make_cfg(tmp_path, passphrase="correct horse")
    manifest = hb.create_backup(cfg)
    dest = hb.LocalDestination(cfg.destination)
    stored = json.loads(dest.get_bytes(f"{manifest['run_id']}/manifest.json"))
    assert stored["encrypted"] and stored["files"][0]["name"].endswith(".gpg")
    assert b"PGDMP" not in (Path(cfg.destination) / manifest["run_id"] / stored["files"][0]["name"]).read_bytes()
    assert hb.verify(cfg, dest, manifest["run_id"])["verified"] is True
    with pytest.raises(hb.BackupError, match=r"wrong passphrase|damaged"):
        hb.verify(make_cfg(tmp_path, passphrase="wrong"), dest, manifest["run_id"])


# ── restore safety ───────────────────────────────────────────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("target", "confirm", "message"),
    [
        ("helix", "helix", "source or a system"),
        ("postgres", "postgres", "source or a system"),
        ("Bad-Name", "Bad-Name", "lower-case"),
        ("scratch_db", "other", "typed again"),
        ("scratch_db", None, "typed again"),
    ],
)
def test_restore_target_checks(tmp_path: Path, target, confirm, message) -> None:
    with pytest.raises(hb.BackupError, match=message):
        hb.check_target(make_cfg(tmp_path), target, confirm)
    hb.check_target(make_cfg(tmp_path), "scratch_db", "scratch_db")


def test_restore_never_overwrites_an_existing_database(tmp_path: Path, patched, monkeypatch) -> None:
    cfg = make_cfg(tmp_path)
    manifest = hb.create_backup(cfg)
    monkeypatch.setattr(hb, "psql_scalar", lambda cfg, sql, *, database=None: "1" if "pg_database" in sql else "")
    with pytest.raises(hb.BackupError, match="already exists"):
        hb.restore(cfg, hb.LocalDestination(cfg.destination), manifest["run_id"], "scratch_db", "scratch_db")


def test_restore_reports_row_count_differences(tmp_path: Path, patched, monkeypatch) -> None:
    cfg = make_cfg(tmp_path)
    manifest = hb.create_backup(cfg)

    def scalar(cfg, sql, *, database=None):
        return ""  # database does not exist yet; everything else succeeds

    monkeypatch.setattr(hb, "psql_scalar", scalar)
    monkeypatch.setattr(hb, "table_counts", lambda cfg, database=None: {"schema_migrations": 3, "organizations": 4, "users": 8})
    report = hb.restore(cfg, hb.LocalDestination(cfg.destination), manifest["run_id"], "scratch_db", "scratch_db")
    assert report["ok"] is False
    assert report["differences"] == {"users": {"backup": 9, "restored": 8}}


def test_drill_restores_checks_drops_and_writes_a_report(tmp_path: Path, patched, monkeypatch) -> None:
    cfg = make_cfg(tmp_path)
    hb.create_backup(cfg)
    dropped: list[str] = []

    def scalar(cfg, sql, *, database=None):
        if sql.startswith("DROP DATABASE"):
            dropped.append(sql)
        return ""

    monkeypatch.setattr(hb, "psql_scalar", scalar)
    report = hb.drill(cfg, hb.LocalDestination(cfg.destination))
    assert report["ok"] is True and dropped, "the scratch database is dropped"
    assert any((Path(cfg.destination) / "drills").iterdir()), "a report is stored beside the backups"
    assert report["backup_age_hours"] < 1


# ── retention, lock, secrets ─────────────────────────────────────────────────────────────────────────────────────────────


def seed_runs(dest: hb.LocalDestination, ages_days: list[int], now: datetime) -> list[str]:
    ids = []
    for age in ages_days:
        run_id = hb.new_run_id(now - timedelta(days=age))
        folder = Path(dest.root) / run_id
        folder.mkdir()
        (folder / "manifest.json").write_text("{}")
        ids.append(run_id)
    return sorted(ids)


def test_retention_keeps_recent_and_the_minimum_count(tmp_path: Path) -> None:
    cfg = make_cfg(tmp_path, retention_days=14, retention_min_count=3)
    dest = hb.LocalDestination(cfg.destination)
    now = datetime(2026, 12, 1, tzinfo=UTC)
    ids = seed_runs(dest, [40, 30, 20, 10, 2, 1], now)
    removed = hb.prune(cfg, dest, now=now)
    assert set(removed) == set(ids[:3])  # 40, 30 and 20 days old
    assert hb.complete_runs(dest) == ids[3:]


def test_retention_never_drops_below_the_minimum_even_when_everything_is_old(tmp_path: Path) -> None:
    cfg = make_cfg(tmp_path, retention_days=1, retention_min_count=3)
    dest = hb.LocalDestination(cfg.destination)
    now = datetime(2026, 12, 1, tzinfo=UTC)
    ids = seed_runs(dest, [90, 80, 70, 60], now)
    hb.prune(cfg, dest, now=now)
    assert hb.complete_runs(dest) == ids[1:]


def test_retention_removes_old_incomplete_runs_but_not_fresh_ones(tmp_path: Path) -> None:
    cfg = make_cfg(tmp_path)
    dest = hb.LocalDestination(cfg.destination)
    now = datetime(2026, 12, 1, 12, tzinfo=UTC)
    old = hb.new_run_id(now - timedelta(days=3))
    fresh = hb.new_run_id(now - timedelta(minutes=5))
    for run_id in (old, fresh):
        (Path(dest.root) / run_id).mkdir()
        (Path(dest.root) / run_id / "database.dump").write_bytes(b"x")
    hb.prune(cfg, dest, now=now)
    assert dest.runs() == [fresh]


def test_two_runs_cannot_overlap_and_a_stale_lock_is_ignored(tmp_path: Path) -> None:
    cfg = make_cfg(tmp_path)
    with hb.run_lock(cfg, "backup"), pytest.raises(hb.BackupError, match="in progress"), hb.run_lock(cfg, "backup"):
        pass
    lock = Path(cfg.lock_dir) / "helix-backup-backup.lock"
    assert not lock.exists()
    lock.write_text("123")
    old = datetime.now().timestamp() - hb.LOCK_STALE_SECONDS - 10
    os.utime(lock, (old, old))
    with hb.run_lock(cfg, "backup"):
        pass


def test_file_secrets(tmp_path: Path) -> None:
    secret = tmp_path / "pw"
    secret.write_text("s3cret\n")
    env = {"PGPASSWORD_FILE": str(secret)}
    assert hb.load_file_secrets(env) == ["PGPASSWORD"] and env["PGPASSWORD"] == "s3cret"
    both = {"PGPASSWORD": "a", "PGPASSWORD_FILE": str(secret)}
    with pytest.raises(hb.BackupError, match="Both PGPASSWORD and PGPASSWORD_FILE"):
        hb.load_file_secrets(both)
    folder = tmp_path / "dir"
    folder.mkdir()
    (folder / "BACKUP_ENCRYPTION_PASSPHRASE").write_text("phrase\n")
    (folder / "..data").write_text("k8s")
    env2 = {"HELIX_SECRETS_DIR": str(folder), "PGPASSWORD": "already"}
    assert hb.load_file_secrets(env2) == ["BACKUP_ENCRYPTION_PASSPHRASE"]
    assert env2["PGPASSWORD"] == "already"


def test_errors_do_not_leak_secrets(monkeypatch) -> None:
    class Failed:
        returncode = 1
        stderr = b"FATAL: password authentication failed for user helix, password hunter2"
        stdout = b""

    monkeypatch.setattr(hb.subprocess, "run", lambda *a, **k: Failed())
    with pytest.raises(hb.BackupError) as excinfo:
        hb.run(["psql"], env={"PGPASSWORD": "hunter2"}, what="query")
    assert "hunter2" not in str(excinfo.value)


def test_the_applications_tls_setting_is_understood_by_libpq(monkeypatch) -> None:
    cases = [("require", "require"), ("verify-full", "verify-full"), ("1", "require"), ("prefer", "require"), ("disable", "disable")]
    for value, expected in cases:
        monkeypatch.delenv("PGSSLMODE", raising=False)
        monkeypatch.setenv("PGSSL", value)
        assert hb.pg_env()["PGSSLMODE"] == expected
    monkeypatch.setenv("PGSSLMODE", "verify-ca")
    assert hb.pg_env()["PGSSLMODE"] == "verify-ca", "an explicit libpq setting is not overridden"


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("pg_dump (PostgreSQL) 16.4 (Debian 16.4-1.pgdg120+2)", 16),
        ("pg_dump (PostgreSQL) 18.1", 18),
        ("16.4 (Debian 16.4-1.pgdg120+2)", 16),
        ("17devel", 17),
        ("160004", 16),
        ("9.6.24", 9),
        ("", None),
        ("pg_dump", None),
    ],
)
def test_major_version(text: str, expected) -> None:
    assert hb.major_version(text) == expected


def test_backup_refuses_a_pg_dump_older_than_the_server(tmp_path: Path, patched, monkeypatch) -> None:
    monkeypatch.setattr(hb, "tool_major", lambda cfg, binary: 15)
    monkeypatch.setattr(hb, "psql_scalar", lambda cfg, sql, *, database=None: "16.4")
    with pytest.raises(hb.BackupError, match="older than the server"):
        hb.create_backup(make_cfg(tmp_path))


def test_restore_refuses_a_dump_from_a_newer_pg_dump_than_the_target_server(tmp_path: Path, patched, monkeypatch) -> None:
    cfg = make_cfg(tmp_path)
    monkeypatch.setattr(hb, "tool_major", lambda cfg, binary: 18)
    manifest = hb.create_backup(cfg)
    assert manifest["pg_dump_major"] == 18
    monkeypatch.setattr(hb, "psql_scalar", lambda cfg, sql, *, database=None: "16.4")
    with pytest.raises(hb.BackupError, match="cannot restore"):
        hb.restore(cfg, hb.LocalDestination(cfg.destination), manifest["run_id"], "scratch_db", "scratch_db")
