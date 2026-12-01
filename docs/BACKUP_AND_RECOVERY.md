# Backup and recovery (enterprise database)

What is backed up, how often, how a restore is done, and how we know it works. The AI platform has its own backup tool
(`ai-platform/scripts/backup_restore.py`) for its own database; this document is about the enterprise database and its files.

## Layers

| Layer | What it protects against | Provided by | RPO (working target) |
|---|---|---|---|
| Point-in-time recovery | a bad change, deleted data, corruption: go back to a minute | the database platform: RDS continuous backup in the cloud; pgBackRest or WAL-G with WAL archiving on-prem | minutes |
| Daily logical backup | loss of the instance or the account, restores onto any PostgreSQL, a copy the customer can hold | `ops/backup/helix_backup.py backup` (CronJob `helix-backup`) | 24 hours |
| Second-site copy | loss of a region or site | the same job copies each backup to `BACKUP_COPY_DESTINATION` (Hyderabad in the India cell) | 24 hours |
| Restore drill | a backup that cannot be restored | `helix_backup.py drill` weekly (CronJob `helix-restore-drill`) | proves the above |
| Files | the documents and drawings | S3: bucket versioning plus cross-region replication (configured by the cell's infrastructure); local volume on-prem: set `BACKUP_FILES_DIR` to include it in the backup | as above |

The recovery targets are working numbers, not commitments, and follow `docs/PLATFORM_SIZING_AND_ORCHESTRATION.md`: inside a region,
RPO of 5 minutes and RTO of 60 minutes (Multi-AZ failover and point-in-time recovery); after the loss of a region, RPO of 24 hours
(the last daily backup copied to the recovery region) and RTO of about 4 hours (a restore, measured by the drill: `restore_seconds`
in each report). A warm standby in the recovery region is an optional add-on that shortens the second figure. The numbers are to
be replaced by the load-test results.

## What the daily job does

1. Dumps the database (`pg_dump`, custom format, compressed; only `HELIX_DB_SCHEMA` if it is set) as a read-only role.
2. Records a manifest: run id, time, server version, latest schema version, row counts of the main tables, file checksums.
3. Encrypts with GPG (AES-256) when `BACKUP_ENCRYPTION_PASSPHRASE` is set (it should always be set in a cell). **Keep a copy
   of the passphrase outside the cluster: without it the backups cannot be read.**
4. Stores every file, checks the stored size, and only then writes the manifest. A run without a manifest is incomplete and is
   ignored, then removed after a day.
5. Repeats for the second site, then prunes both: backups older than `BACKUP_RETENTION_DAYS` (14) go, but the newest
   `BACKUP_RETENTION_MIN_COUNT` (3) are always kept.

Two runs never overlap. Nothing secret is written to logs, errors or manifests.

## Database roles

```sql
CREATE ROLE helix_backup LOGIN PASSWORD '...' BYPASSRLS;  GRANT pg_read_all_data TO helix_backup;
CREATE ROLE helix_restore LOGIN PASSWORD '...' CREATEDB;
```

`helix_backup` can only read. It needs `BYPASSRLS`: with the tenant wall on, `pg_dump` refuses a table whose row-level policy could hide
rows from its role, and a backup must see every customer's rows. `helix_restore` can only create scratch databases (it owns what it
restores, nothing else). Put the passwords in the secret as `BACKUP_PGPASSWORD` and `RESTORE_PGPASSWORD`. The full script is
`ops/db/roles.sql`.

The backup tool refuses a `pg_dump` older than the server, and refuses to restore a dump made by a newer `pg_dump` than the target
server (it would fail halfway on settings the server does not know). Use the client tools of the server's major version.

## Restoring

Always into a new database first; the tool never overwrites one and never restores into the database it backs up.

```
helix_backup.py list
helix_backup.py verify <run-id>
helix_backup.py restore <run-id> --target-db helix_restored --confirm helix_restored
```

The restore compares row counts with the manifest and exits non-zero on any difference. To make the restored database the
live one: stop the API and workers, rename (or drop) the damaged database, rename the restored one into its place, start
the API (it applies any newer schema changes itself), and check `/api/health`. For a loss of the whole cell, restore in the
second region from the copy and point the cell's database host at it.

For recovery to a moment between backups, use the platform's point-in-time recovery to create a new instance at the time
wanted, then continue as above.

## The drill

Every week the drill takes the newest backup, restores it into `helix_drill_<time>`, compares row counts, drops the scratch
database and stores a report under `drills/` next to the backups. The job fails (and the failure must alert; see the
monitoring item in the plan) if the backup is damaged, the passphrase is wrong, the restore errors, or any count differs.
Once a quarter, also do a full rehearsal: restore into a spare environment, start the application against it and log in.

## Not covered here

- Write-ahead-log archiving on-prem (pgBackRest or WAL-G): the database operator's tool; this repository documents the need.
- The AI platform's own database and its object store: its own tool and schedule.
- Kafka and the time-series store that arrive with MES execution: their backup is defined in that phase.
- Backups taken through a pooler: connect the backup jobs directly to the database.
