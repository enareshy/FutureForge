#!/usr/bin/env python3
"""Backup, verification, restore and restore drill for the enterprise PostgreSQL database.

    helix_backup.py backup            dump the database, encrypt, store, copy to a second site, prune
    helix_backup.py verify [RUN]      re-read a stored backup and check it (checksums, readable catalogue)
    helix_backup.py restore RUN --target-db NAME --confirm NAME
    helix_backup.py drill [RUN]       restore into a scratch database, compare with the manifest, drop it, write a report
    helix_backup.py prune             apply retention
    helix_backup.py list

What this is for. It gives a customer a logical backup that can be taken anywhere, copied to a second site or region, and
proved restorable on a schedule (the drill), whatever hosts the database. Point-in-time recovery between backups is the job of
the database platform (RDS continuous backup; pgBackRest or WAL-G on-prem), see docs/BACKUP_AND_RECOVERY.md.

Safety properties:
  * connection settings travel in the environment (PG*), never on a command line; passwords and the passphrase never appear in
    logs, errors or manifests;
  * a backup becomes visible only after every file is stored and its checksum matches what was written;
  * a restore refuses the source database, needs the target name typed twice, and never overwrites an existing database;
  * retention never removes the newest backup or drops below the minimum count;
  * two runs cannot overlap (lock file, with a stale-lock timeout).

Dependencies: Python 3.11+, the PostgreSQL 16 client tools, gpg (only when encrypting), boto3 (only for s3:// destinations).
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

TOOL_VERSION = "1.0.0"
MANIFEST_VERSION = 1
RUN_ID = re.compile(r"^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}$")
DB_NAME = re.compile(r"^[a-z_][a-z0-9_]{0,62}$")
LOCK_STALE_SECONDS = 6 * 3600
# Tables whose row counts are recorded at backup time and compared after a restore. Missing tables are skipped.
CRITICAL_TABLES = (
    "schema_migrations",
    "organizations",
    "users",
    "pdm_items",
    "bom_headers",
    "change_orders",
    "requirements",
    "quality_inspections",
    "files",
    "workflow_instances",
    "event_outbox",
)
SECRET_ENV = ("PGPASSWORD", "BACKUP_ENCRYPTION_PASSPHRASE", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN")


class BackupError(RuntimeError):
    """An operational failure whose message is safe to log."""


# ── small helpers ────────────────────────────────────────────────────────────────────────────────────────────────────────


def utc_now() -> datetime:
    return datetime.now(UTC)


def iso(value: datetime) -> str:
    return value.strftime("%Y-%m-%dT%H:%M:%SZ")


def log(event: str, **fields: Any) -> None:
    print(json.dumps({"ts": iso(utc_now()), "event": event, **fields}, sort_keys=True), flush=True)


def sha256_file(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            size += len(block)
            digest.update(block)
    return digest.hexdigest(), size


def redact(text: str, values: list[str]) -> str:
    for value in values:
        if value:
            text = text.replace(value, "***")
    return text


def load_file_secrets(env: dict[str, str] | None = None) -> list[str]:
    """Same convention as the application: NAME_FILE=/path and HELIX_SECRETS_DIR=/dir. Returns the names loaded."""
    env = os.environ if env is None else env
    loaded: list[str] = []
    for key, path in list(env.items()):
        if not key.endswith("_FILE") or not path:
            continue
        name = key[: -len("_FILE")]
        if not re.search(r"(SECRET|PASSWORD|KEY|TOKEN|PASSPHRASE)$", name):
            continue
        if env.get(name):
            raise BackupError(f"Both {name} and {key} are set; use one of them")
        try:
            env[name] = Path(path).read_text(encoding="utf-8").rstrip("\r\n")
        except OSError as exc:
            raise BackupError(f"{key} points at {path}, which cannot be read: {exc.strerror}") from exc
        loaded.append(name)
    directory = env.get("HELIX_SECRETS_DIR", "").strip()
    if directory:
        try:
            entries = sorted(Path(directory).iterdir())
        except OSError as exc:
            raise BackupError(f"HELIX_SECRETS_DIR {directory} cannot be read: {exc.strerror}") from exc
        for entry in entries:
            if entry.name.startswith(".") or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", entry.name):
                continue
            if not entry.is_file() or env.get(entry.name):
                continue
            env[entry.name] = entry.read_text(encoding="utf-8").rstrip("\r\n")
            loaded.append(entry.name)
    return loaded


# ── destinations: a directory or an s3:// prefix ─────────────────────────────────────────────────────────────────────────


class Destination:
    """Where backups are kept. Keys look like '<run-id>/manifest.json'."""

    label = ""

    def put_file(self, key: str, path: Path) -> None:
        raise NotImplementedError

    def get_file(self, key: str, path: Path) -> None:
        raise NotImplementedError

    def size(self, key: str) -> int | None:
        raise NotImplementedError

    def runs(self) -> list[str]:
        raise NotImplementedError

    def delete_run(self, run_id: str) -> None:
        raise NotImplementedError

    def put_bytes(self, key: str, data: bytes) -> None:
        with tempfile.NamedTemporaryFile(delete=False) as handle:
            handle.write(data)
            name = Path(handle.name)
        try:
            self.put_file(key, name)
        finally:
            name.unlink(missing_ok=True)

    def get_bytes(self, key: str) -> bytes:
        with tempfile.NamedTemporaryFile(delete=False) as handle:
            name = Path(handle.name)
        try:
            self.get_file(key, name)
            return name.read_bytes()
        finally:
            name.unlink(missing_ok=True)


class LocalDestination(Destination):
    def __init__(self, root: str | Path) -> None:
        self.root = Path(root)
        self.label = f"dir:{self.root}"
        self.root.mkdir(parents=True, exist_ok=True)

    def _path(self, key: str) -> Path:
        path = (self.root / key).resolve()
        if self.root.resolve() not in path.parents:
            raise BackupError("Invalid storage key")
        return path

    def put_file(self, key: str, path: Path) -> None:
        target = self._path(key)
        target.parent.mkdir(parents=True, exist_ok=True)
        partial = target.with_name(target.name + ".partial")
        shutil.copyfile(path, partial)
        partial.replace(target)

    def get_file(self, key: str, path: Path) -> None:
        source = self._path(key)
        if not source.is_file():
            raise BackupError(f"{key} not found in {self.label}")
        shutil.copyfile(source, path)

    def size(self, key: str) -> int | None:
        path = self._path(key)
        return path.stat().st_size if path.is_file() else None

    def runs(self) -> list[str]:
        return sorted(p.name for p in self.root.iterdir() if p.is_dir() and RUN_ID.match(p.name))

    def delete_run(self, run_id: str) -> None:
        if not RUN_ID.match(run_id):
            raise BackupError("Invalid run id")
        shutil.rmtree(self.root / run_id, ignore_errors=True)


class S3Destination(Destination):
    def __init__(self, bucket: str, prefix: str, *, endpoint: str = "", region: str = "", sse: str = "", kms_key_id: str = "", client: Any = None) -> None:
        self.bucket = bucket
        self.prefix = prefix.strip("/")
        self.sse = sse
        self.kms_key_id = kms_key_id
        self.label = f"s3://{bucket}/{self.prefix}".rstrip("/")
        if client is None:
            try:
                import boto3
            except ImportError as exc:  # pragma: no cover - environment dependent
                raise BackupError("boto3 is required for s3:// destinations") from exc
            client = boto3.client("s3", endpoint_url=endpoint or None, region_name=region or None)
        self.client = client

    def _key(self, key: str) -> str:
        return f"{self.prefix}/{key}" if self.prefix else key

    def put_file(self, key: str, path: Path) -> None:
        extra: dict[str, str] = {}
        if self.sse:
            extra["ServerSideEncryption"] = self.sse
            if self.kms_key_id:
                extra["SSEKMSKeyId"] = self.kms_key_id
        self.client.upload_file(str(path), self.bucket, self._key(key), ExtraArgs=extra or None)

    def get_file(self, key: str, path: Path) -> None:
        self.client.download_file(self.bucket, self._key(key), str(path))

    def size(self, key: str) -> int | None:
        try:
            return int(self.client.head_object(Bucket=self.bucket, Key=self._key(key))["ContentLength"])
        except Exception as exc:
            code = getattr(exc, "response", {}).get("Error", {}).get("Code", "")
            if code in {"404", "NoSuchKey", "NotFound"}:
                return None
            raise

    def _list(self, prefix: str, delimiter: str = "") -> list[dict[str, Any]]:
        pages = self.client.get_paginator("list_objects_v2").paginate(Bucket=self.bucket, Prefix=prefix, **({"Delimiter": delimiter} if delimiter else {}))
        return list(pages)

    def runs(self) -> list[str]:
        base = f"{self.prefix}/" if self.prefix else ""
        names: set[str] = set()
        for page in self._list(base, "/"):
            for item in page.get("CommonPrefixes", []):
                name = item["Prefix"][len(base) :].strip("/")
                if RUN_ID.match(name):
                    names.add(name)
        return sorted(names)

    def delete_run(self, run_id: str) -> None:
        if not RUN_ID.match(run_id):
            raise BackupError("Invalid run id")
        keys = [{"Key": o["Key"]} for page in self._list(self._key(run_id) + "/") for o in page.get("Contents", [])]
        for i in range(0, len(keys), 1000):
            self.client.delete_objects(Bucket=self.bucket, Delete={"Objects": keys[i : i + 1000], "Quiet": True})


def open_destination(url: str, prefix_env: str = "BACKUP") -> Destination:
    """`/path` or `dir:/path` is a directory; `s3://bucket/prefix` is S3 (settings from <prefix_env>_S3_*)."""
    if url.startswith("s3://"):
        bucket, _, prefix = url[len("s3://") :].partition("/")
        if not bucket:
            raise BackupError("s3 destination needs a bucket")
        env = os.environ
        return S3Destination(
            bucket,
            prefix,
            endpoint=env.get(f"{prefix_env}_S3_ENDPOINT", ""),
            region=env.get(f"{prefix_env}_S3_REGION", env.get("AWS_REGION", "")),
            sse=env.get(f"{prefix_env}_S3_SSE", ""),
            kms_key_id=env.get(f"{prefix_env}_S3_KMS_KEY_ID", ""),
        )
    return LocalDestination(url.removeprefix("dir:"))


# ── configuration ────────────────────────────────────────────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Config:
    database: str
    schema: str = ""
    destination: str = "/backup"
    copy_destination: str = ""
    passphrase: str = ""
    retention_days: int = 14
    retention_min_count: int = 3
    files_dir: str = ""
    lock_dir: str = ""
    pg_dump: str = "pg_dump"
    pg_restore: str = "pg_restore"
    psql: str = "psql"
    gpg: str = "gpg"
    extra: dict[str, str] = field(default_factory=dict)

    @classmethod
    def from_env(cls) -> Config:
        env = os.environ
        passphrase = env.get("BACKUP_ENCRYPTION_PASSPHRASE", "")
        schema = env.get("HELIX_DB_SCHEMA", "")
        if schema and not DB_NAME.match(schema):
            raise BackupError("HELIX_DB_SCHEMA is not a valid identifier")
        return cls(
            database=env.get("PGDATABASE", "helix"),
            schema=schema,
            destination=env.get("BACKUP_DESTINATION", "/backup"),
            copy_destination=env.get("BACKUP_COPY_DESTINATION", ""),
            passphrase=passphrase,
            retention_days=int(env.get("BACKUP_RETENTION_DAYS", "14")),
            retention_min_count=int(env.get("BACKUP_RETENTION_MIN_COUNT", "3")),
            files_dir=env.get("BACKUP_FILES_DIR", ""),
            lock_dir=env.get("BACKUP_LOCK_DIR", tempfile.gettempdir()),
            pg_dump=env.get("PG_DUMP_BIN", "pg_dump"),
            pg_restore=env.get("PG_RESTORE_BIN", "pg_restore"),
            psql=env.get("PSQL_BIN", "psql"),
            gpg=env.get("GPG_BIN", "gpg"),
        )


def pg_env(database: str | None = None) -> dict[str, str]:
    env = os.environ.copy()
    if database:
        env["PGDATABASE"] = database
    # The application names its TLS mode PGSSL (disable, require, verify-ca, verify-full, or the old 1/true/yes); libpq calls it
    # PGSSLMODE. Accept the application's setting so one value configures both.
    if env.get("PGSSL") and not env.get("PGSSLMODE"):
        mapped = {"1": "require", "true": "require", "yes": "require", "prefer": "require", "allow": "require", "0": "disable", "false": "disable", "no": "disable"}
        value = env["PGSSL"].strip().lower()
        env["PGSSLMODE"] = mapped.get(value, value)
    return env


def run(cmd: list[str], *, env: dict[str, str], stdin: Any = None, stdout: Any = None, what: str, timeout: int | None = None) -> subprocess.CompletedProcess[bytes]:
    secrets_ = [env.get(n, "") for n in SECRET_ENV]
    try:
        result = subprocess.run(cmd, env=env, stdin=stdin, stdout=stdout if stdout is not None else subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout, check=False)
    except FileNotFoundError as exc:
        raise BackupError(f"{what}: {cmd[0]} is not installed") from exc
    except subprocess.TimeoutExpired as exc:
        raise BackupError(f"{what}: timed out after {timeout}s") from exc
    if result.returncode != 0:
        detail = redact(result.stderr.decode("utf-8", "replace").strip().splitlines()[-1] if result.stderr else "", secrets_)
        raise BackupError(f"{what} failed (exit {result.returncode}){': ' + detail if detail else ''}")
    return result


def psql_scalar(cfg: Config, sql: str, *, database: str | None = None) -> str:
    result = run([cfg.psql, "-X", "-At", "-v", "ON_ERROR_STOP=1", "-c", sql], env=pg_env(database), what="query")
    return result.stdout.decode("utf-8", "replace").strip()


def major_version(text: str) -> int | None:
    """16 from '16.4', 'pg_dump (PostgreSQL) 16.4 (Debian 16.4-1)' or '160004' (server_version_num); None when there is no number."""
    found = re.search(r"[0-9]+", text.replace("(PostgreSQL)", " ").split("(")[0])
    if found is None:
        return None
    value = int(found.group(0))
    return value // 10000 if value >= 100000 else value


def tool_major(cfg: Config, binary: str) -> int | None:
    try:
        return major_version(run([binary, "--version"], env=pg_env(), what=f"{binary} version").stdout.decode("utf-8", "replace"))
    except BackupError:
        return None


def table_counts(cfg: Config, database: str | None = None) -> dict[str, int]:
    schema = cfg.schema or "public"
    counts: dict[str, int] = {}
    for table in CRITICAL_TABLES:
        qualified = f'"{schema}"."{table}"'
        present = psql_scalar(cfg, f"SELECT to_regclass('{schema}.{table}') IS NOT NULL", database=database)
        if present == "t":
            counts[table] = int(psql_scalar(cfg, f"SELECT count(*) FROM {qualified}", database=database))
    return counts


# ── locking ──────────────────────────────────────────────────────────────────────────────────────────────────────────────


@contextlib.contextmanager
def run_lock(cfg: Config, name: str):
    path = Path(cfg.lock_dir) / f"helix-backup-{name}.lock"
    path.parent.mkdir(parents=True, exist_ok=True)
    for _ in range(2):
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.write(fd, str(os.getpid()).encode())
            os.close(fd)
            break
        except FileExistsError:
            if time.time() - path.stat().st_mtime > LOCK_STALE_SECONDS:
                path.unlink(missing_ok=True)
                continue
            raise BackupError(f"another {name} run is in progress ({path})") from None
    else:  # pragma: no cover - lost a race twice
        raise BackupError(f"could not take the {name} lock")
    try:
        yield
    finally:
        path.unlink(missing_ok=True)


# ── encryption ───────────────────────────────────────────────────────────────────────────────────────────────────────────


def gpg_env(cfg: Config) -> dict[str, str]:
    env = os.environ.copy()
    env["BACKUP_GPG_PASSPHRASE"] = cfg.passphrase
    return env


def encrypt(cfg: Config, source: Path) -> Path:
    target = source.with_name(source.name + ".gpg")
    cmd = [cfg.gpg, "--batch", "--yes", "--quiet", "--pinentry-mode", "loopback", "--passphrase-fd", "0", "--symmetric", "--cipher-algo", "AES256", "--output", str(target), str(source)]
    _gpg(cfg, cmd, "encrypt")
    return target


def decrypt(cfg: Config, source: Path, target: Path) -> None:
    cmd = [cfg.gpg, "--batch", "--yes", "--quiet", "--pinentry-mode", "loopback", "--passphrase-fd", "0", "--decrypt", "--output", str(target), str(source)]
    _gpg(cfg, cmd, "decrypt")


def _gpg(cfg: Config, cmd: list[str], what: str) -> None:
    if not cfg.passphrase:
        raise BackupError(f"{what}: BACKUP_ENCRYPTION_PASSPHRASE is not set")
    # The passphrase goes in on stdin (fd 0); the files are named on the command line, so it is never in argv or the environment.
    try:
        result = subprocess.run(cmd, input=cfg.passphrase.encode(), capture_output=True, check=False, env=os.environ.copy())
    except FileNotFoundError as exc:
        raise BackupError(f"{what}: gpg is not installed") from exc
    if result.returncode != 0:
        raise BackupError(f"{what} failed (exit {result.returncode}); wrong passphrase or damaged file")


# ── backup ───────────────────────────────────────────────────────────────────────────────────────────────────────────────


def new_run_id(now: datetime | None = None) -> str:
    return f"{(now or utc_now()).strftime('%Y%m%dT%H%M%SZ')}-{secrets.token_hex(3)}"


def dump_command(cfg: Config) -> list[str]:
    cmd = [cfg.pg_dump, "--format=custom", "--no-owner", "--no-privileges", "--compress=6"]
    if cfg.schema:
        cmd += ["--schema", cfg.schema]
    return cmd


def create_backup(cfg: Config, *, now: datetime | None = None) -> dict[str, Any]:
    started = now or utc_now()
    run_id = new_run_id(started)
    primary = open_destination(cfg.destination)
    copy = open_destination(cfg.copy_destination, "BACKUP_COPY") if cfg.copy_destination else None
    with run_lock(cfg, "backup"), tempfile.TemporaryDirectory(prefix="helix-backup-") as work_name:
        work = Path(work_name)
        dump = work / "database.dump"
        t0 = time.monotonic()
        with dump.open("wb") as handle:
            run(dump_command(cfg), env=pg_env(), stdout=handle, what="database dump")
        counts = table_counts(cfg)
        server_version = psql_scalar(cfg, "SHOW server_version")
        dump_major = tool_major(cfg, cfg.pg_dump)
        if dump_major is not None and major_version(server_version) is not None and dump_major < major_version(server_version):
            raise BackupError(f"pg_dump {dump_major} is older than the server ({server_version}); use the client tools of the server's version")
        latest_migration = ""
        if "schema_migrations" in counts:
            latest_migration = psql_scalar(cfg, f'SELECT name FROM "{cfg.schema or "public"}".schema_migrations ORDER BY id DESC LIMIT 1')
        payloads: list[tuple[str, Path]] = [("database.dump", dump)]
        if cfg.files_dir:
            archive = work / "files.tar.gz"
            with tarfile.open(archive, "w:gz") as tar:
                tar.add(cfg.files_dir, arcname="files")
            payloads.append(("files.tar.gz", archive))
        files: list[dict[str, Any]] = []
        for name, path in payloads:
            plain_sum, plain_size = sha256_file(path)
            stored = encrypt(cfg, path) if cfg.passphrase else path
            stored_sum, stored_size = sha256_file(stored)
            files.append({"name": stored.name, "plain_name": name, "sha256": stored_sum, "size": stored_size, "plain_sha256": plain_sum, "plain_size": plain_size, "path": stored})
        manifest = {
            "manifest_version": MANIFEST_VERSION,
            "tool_version": TOOL_VERSION,
            "run_id": run_id,
            "created_at": iso(started),
            "database": cfg.database,
            "schema": cfg.schema or "public",
            "server_version": server_version,
            "pg_dump_major": dump_major,
            "latest_migration": latest_migration,
            "encrypted": bool(cfg.passphrase),
            "table_counts": counts,
            "files": [{k: v for k, v in f.items() if k != "path"} for f in files],
            "duration_seconds": round(time.monotonic() - t0, 2),
        }
        for destination in [d for d in (primary, copy) if d is not None]:
            for entry in files:
                destination.put_file(f"{run_id}/{entry['name']}", entry["path"])
                stored_size = destination.size(f"{run_id}/{entry['name']}")
                if stored_size != entry["size"]:
                    raise BackupError(f"{destination.label}: {entry['name']} was stored with the wrong size")
            # The manifest goes last: a run without one is incomplete and ignored by list, verify and restore.
            destination.put_bytes(f"{run_id}/manifest.json", json.dumps(manifest, indent=2, sort_keys=True).encode())
        log("backup.created", run_id=run_id, destination=primary.label, copied_to=copy.label if copy else "", bytes=sum(f["size"] for f in files), tables=len(counts))
    pruned = prune(cfg, primary, now=started)
    if copy is not None:
        pruned += prune(cfg, copy, now=started)
    manifest["pruned"] = pruned
    return manifest


# ── reading backups ──────────────────────────────────────────────────────────────────────────────────────────────────────


def complete_runs(destination: Destination) -> list[str]:
    return [r for r in destination.runs() if destination.size(f"{r}/manifest.json") is not None]


def load_manifest(destination: Destination, run_id: str) -> dict[str, Any]:
    if not RUN_ID.match(run_id):
        raise BackupError("Invalid run id")
    try:
        manifest = json.loads(destination.get_bytes(f"{run_id}/manifest.json"))
    except (BackupError, json.JSONDecodeError, OSError) as exc:
        raise BackupError(f"{run_id} has no readable manifest (incomplete or damaged backup)") from exc
    if manifest.get("manifest_version") != MANIFEST_VERSION:
        raise BackupError(f"{run_id} has an unsupported manifest version")
    return manifest


def resolve_run(destination: Destination, run_id: str | None) -> str:
    if run_id:
        return run_id
    runs = complete_runs(destination)
    if not runs:
        raise BackupError(f"no complete backup found in {destination.label}")
    return runs[-1]


def fetch_database_dump(cfg: Config, destination: Destination, run_id: str, manifest: dict[str, Any], work: Path) -> Path:
    """Download, check and (if needed) decrypt the dump; returns the path of the plain dump."""
    entry = next((f for f in manifest["files"] if f["plain_name"] == "database.dump"), None)
    if entry is None:
        raise BackupError(f"{run_id} has no database dump")
    stored = work / entry["name"]
    destination.get_file(f"{run_id}/{entry['name']}", stored)
    checksum, size = sha256_file(stored)
    if checksum != entry["sha256"] or size != entry["size"]:
        raise BackupError(f"{run_id}: {entry['name']} does not match its checksum")
    if not manifest.get("encrypted"):
        return stored
    plain = work / "database.dump"
    decrypt(cfg, stored, plain)
    plain_sum, _ = sha256_file(plain)
    if plain_sum != entry["plain_sha256"]:
        raise BackupError(f"{run_id}: decrypted dump does not match the original checksum")
    return plain


def verify(cfg: Config, destination: Destination, run_id: str | None = None) -> dict[str, Any]:
    run_id = resolve_run(destination, run_id)
    manifest = load_manifest(destination, run_id)
    with tempfile.TemporaryDirectory(prefix="helix-verify-") as work_name:
        work = Path(work_name)
        dump = fetch_database_dump(cfg, destination, run_id, manifest, work)
        with dump.open("rb") as handle:
            listing = run([cfg.pg_restore, "--list"], env=pg_env(), stdin=handle, what="catalogue read").stdout.decode("utf-8", "replace")
        entries = [line for line in listing.splitlines() if line and not line.startswith(";")]
        if not entries:
            raise BackupError(f"{run_id}: the dump has an empty catalogue")
        for entry in manifest["files"]:
            if entry["plain_name"] != "database.dump":
                destination.size(f"{run_id}/{entry['name']}")
    log("backup.verified", run_id=run_id, catalogue_entries=len(entries))
    return {"run_id": run_id, "verified": True, "catalogue_entries": len(entries)}


# ── restore and drill ────────────────────────────────────────────────────────────────────────────────────────────────────


def check_target(cfg: Config, target_db: str, confirm: str | None) -> None:
    if not DB_NAME.match(target_db):
        raise BackupError("target database name must be lower-case letters, digits and underscores")
    if target_db == cfg.database or target_db in {"postgres", "template0", "template1"}:
        raise BackupError("refusing to restore into the source or a system database")
    if confirm != target_db:
        raise BackupError("restore needs --confirm with the target database name typed again")


def restore(cfg: Config, destination: Destination, run_id: str | None, target_db: str, confirm: str | None) -> dict[str, Any]:
    check_target(cfg, target_db, confirm)
    run_id = resolve_run(destination, run_id)
    manifest = load_manifest(destination, run_id)
    started = time.monotonic()
    # A dump made by a newer pg_dump than the target server cannot be restored (it uses settings the server does not know).
    dump_major = manifest.get("pg_dump_major")
    target_major = major_version(psql_scalar(cfg, "SHOW server_version", database="postgres"))
    if dump_major and target_major and dump_major > target_major:
        raise BackupError(f"{run_id} was dumped with pg_dump {dump_major}, which a PostgreSQL {target_major} server cannot restore; use the PostgreSQL {dump_major} server or take backups with pg_dump {target_major}")
    exists = psql_scalar(cfg, f"SELECT 1 FROM pg_database WHERE datname = '{target_db}'", database="postgres")
    if exists:
        raise BackupError(f"database {target_db} already exists; restore never overwrites")
    with tempfile.TemporaryDirectory(prefix="helix-restore-") as work_name:
        dump = fetch_database_dump(cfg, destination, run_id, manifest, Path(work_name))
        psql_scalar(cfg, f'CREATE DATABASE "{target_db}"', database="postgres")
        try:
            with dump.open("rb") as handle:
                run([cfg.pg_restore, "--no-owner", "--no-privileges", "--exit-on-error", "--dbname", target_db], env=pg_env(), stdin=handle, what="restore")
        except BackupError:
            psql_scalar(cfg, f'DROP DATABASE IF EXISTS "{target_db}"', database="postgres")
            raise
    counts = table_counts(cfg, database=target_db)
    differences = {t: {"backup": manifest["table_counts"].get(t), "restored": counts.get(t)} for t in set(manifest["table_counts"]) | set(counts) if manifest["table_counts"].get(t) != counts.get(t)}
    report = {"run_id": run_id, "target_db": target_db, "restore_seconds": round(time.monotonic() - started, 2), "tables_checked": len(counts), "differences": differences, "ok": not differences}
    log("backup.restored", **{k: v for k, v in report.items() if k != "differences"}, differing_tables=sorted(differences))
    return report


def drill(cfg: Config, destination: Destination, run_id: str | None = None) -> dict[str, Any]:
    run_id = resolve_run(destination, run_id)
    manifest = load_manifest(destination, run_id)
    target_db = f"helix_drill_{utc_now().strftime('%Y%m%d%H%M%S')}"
    report: dict[str, Any] = {"drill_at": iso(utc_now()), "run_id": run_id, "backup_created_at": manifest["created_at"], "target_db": target_db}
    try:
        with run_lock(cfg, "drill"):
            result = restore(cfg, destination, run_id, target_db, target_db)
        report.update(result)
    except BackupError as exc:
        report.update({"ok": False, "error": str(exc)})
    finally:
        with contextlib.suppress(BackupError):
            psql_scalar(cfg, f'DROP DATABASE IF EXISTS "{target_db}"', database="postgres")
    age = utc_now() - datetime.strptime(manifest["created_at"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC)
    report["backup_age_hours"] = round(age.total_seconds() / 3600, 1)
    with contextlib.suppress(Exception):
        destination.put_bytes(f"drills/{report['drill_at'].replace(':', '')}.json", json.dumps(report, indent=2, sort_keys=True).encode())
    log("backup.drill", ok=report.get("ok", False), run_id=run_id, restore_seconds=report.get("restore_seconds"), error=report.get("error", ""))
    return report


# ── retention ────────────────────────────────────────────────────────────────────────────────────────────────────────────


def prune(cfg: Config, destination: Destination, *, now: datetime | None = None) -> list[str]:
    now = now or utc_now()
    runs = complete_runs(destination)
    keep_newest = set(runs[-max(cfg.retention_min_count, 1) :])
    cutoff = now - timedelta(days=cfg.retention_days)
    removed: list[str] = []
    for run_id in runs:
        if run_id in keep_newest:
            continue
        created = datetime.strptime(run_id[:16], "%Y%m%dT%H%M%SZ").replace(tzinfo=UTC)
        if created < cutoff:
            destination.delete_run(run_id)
            removed.append(run_id)
    # Runs without a manifest are failed uploads: remove them once they are old enough not to be in flight.
    for run_id in destination.runs():
        if run_id not in runs:
            created = datetime.strptime(run_id[:16], "%Y%m%dT%H%M%SZ").replace(tzinfo=UTC)
            if now - created > timedelta(hours=24):
                destination.delete_run(run_id)
                removed.append(run_id)
    if removed:
        log("backup.pruned", removed=removed, destination=destination.label)
    return removed


# ── command line ─────────────────────────────────────────────────────────────────────────────────────────────────────────


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Enterprise database backup, restore and restore drill")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("backup")
    sub.add_parser("prune")
    sub.add_parser("list")
    for name in ("verify", "drill"):
        p = sub.add_parser(name)
        p.add_argument("run", nargs="?")
    r = sub.add_parser("restore")
    r.add_argument("run")
    r.add_argument("--target-db", required=True)
    r.add_argument("--confirm", required=True)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        load_file_secrets()
        cfg = Config.from_env()
        if args.command == "backup":
            result = create_backup(cfg)
            print(json.dumps({k: result[k] for k in ("run_id", "created_at", "table_counts", "pruned")}, sort_keys=True))
            return 0
        destination = open_destination(cfg.destination)
        if args.command == "list":
            for run_id in complete_runs(destination):
                print(run_id)
            return 0
        if args.command == "prune":
            print(json.dumps({"removed": prune(cfg, destination)}))
            return 0
        if args.command == "verify":
            print(json.dumps(verify(cfg, destination, args.run), sort_keys=True))
            return 0
        if args.command == "restore":
            report = restore(cfg, destination, args.run, args.target_db, args.confirm)
            print(json.dumps(report, sort_keys=True))
            return 0 if report["ok"] else 3
        if args.command == "drill":
            report = drill(cfg, destination, args.run)
            print(json.dumps(report, sort_keys=True))
            return 0 if report.get("ok") else 3
    except BackupError as exc:
        log("backup.error", error=str(exc))
        print(f"error: {exc}", file=sys.stderr)
        return 2
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
