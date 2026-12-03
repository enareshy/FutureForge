# Removing the separate MES: what it would involve (nothing has been deleted)

Written 2026-12-03 after the parity run. This is a list for the owner to decide from. **No file, container, volume or database has been touched;** the
inventory below was read-only. Removal needs the owner's word, item by item (`docs/PLATFORM_COMPLETION_PLAN.md`, "Decisions already made").

## Where things stand

- All 37 requirements of the MES specification are Covered in `docs/MES_PARITY_CHECKLIST.md`; 27 have a passing parity test in CI, the others are covered by tested features
  whose rows are not yet ticked.
- Open points that are a decision, not work: FR-026 (is *Orders* the dispatch list?), and whether the specification's example procurement flow (FR-036) matches
  the customer's real one (it was built generically).
- `mes_platform` holds test data only; there is nothing to migrate (owner, earlier decision).

## What the old MES is (found by looking)

| What | Where | Notes |
|---|---|---|
| Specification and design documents | `Projects\MOM\*.md`, `*.docx`, `*.pdf`, `Projects\MOM\sql` | Includes `MES_Requirements_Specification.docx`, which the parity checklist cites as its source. **Keep it** even if the code goes. |
| Old MES code | `Projects\MOM\MES-Platform` (`backend` with 16 services, `frontend` web and mobile PWA, `ai`, `infrastructure` with Docker compose, Helm, Kubernetes, Terraform, `scripts`, `docs`) | Self-contained project. |
| Its containers | `mes-postgres-dev`, `mes-redis-dev`, `mes-kafka-dev` (TimescaleDB 2.17 / Redis 7 / Redpanda) | **Not only the old MES's: see the warning below.** |
| Its volumes | `infrastructure_mes_postgres_data`, `infrastructure_mes_redis_data`, `infrastructure_mes_redpanda_data` | The Postgres volume holds the platform's own dev database too. |
| Its database | `mes_platform` inside `mes-postgres-dev` (13 MB) | Test data. |

## Warning: the Postgres container is shared

`mes-postgres-dev` is the old MES's database container **and** the host of this platform's development database `helix` and of the test databases the server suites create
(`helix_test_shared_*`, `...__schema_*`, `...__seed_*`). Removing the container or its volume would delete the platform's own dev data. If anything is removed, it is the
single database `mes_platform` (`DROP DATABASE mes_platform`), after a backup, and only on the owner's word. The platform's CI does not use this container (it starts its own
Postgres), and the local server tests use the separate `futureforge-test-pg` container.

`mes-redis-dev` and `mes-kafka-dev` were started for the old MES. Whether any local script of this platform points at them (Kafka on 9092, Redis on 6379) is **not verified**:
check `KAFKA_BROKERS`, `REDIS_URL` and the dev scripts before stopping either. The MES intake and adapter tests use their own Redpanda (`futureforge-test-redpanda`, port 19093).

## A safe order, if the owner decides to go ahead

1. Confirm the two open points above (FR-026, FR-036).
2. Tick the remaining parity rows (or accept them) and run the parity tests once more in CI on `main`.
3. Back up `mes_platform` (`pg_dump`) and archive `Projects\MOM\MES-Platform` (a git bundle, as was done for the platform on 2026-11-29).
4. Stop (do not delete) the old services for a trial period and confirm nothing of this platform depended on them.
5. Only then, on the owner's explicit word per item: drop the `mes_platform` database; remove the `MES-Platform` folder; remove the Redis and Redpanda containers and volumes if step 4
   showed they are unused. Keep the specification and design documents.

Nothing here is urgent. The old MES costs nothing while it is stopped.
