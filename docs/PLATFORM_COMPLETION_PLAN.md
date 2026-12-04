# Platform completion plan

Agreed 2026-11-30. Goal: **complete the platform first**, then build modules (MES first, others later) on top of it.
Work starts 2026-12-01. Each item is its own small pull request, tested, merged to `main` when CI is green (merge commits).
Dev environment only: there is no staging or production yet.

Companion documents: `PLATFORM_SIZING_AND_ORCHESTRATION.md` (sizing, cells, availability, decisions), `ACCESS_MANAGEMENT.md`
(department access, tenant wall, AI side), `AI_SYNC_DESIGN.md`. The architecture review deck summarizes status.

## Ordering rule

Ordered by **what blocks new modules**, not by Partial versus Missing. A partial item is done early only when it blocks
others (the digital thread access check); partial items that depend on later work are done with that work (Kafka intake with MES
execution, per-customer AI quotas with licensing and metering).

## Phase 1 - module base  (start here)

Why first: every later module needs it, and it removes the one partial that blocks the rest.

- [x] **Parity checklist** (`docs/MES_PARITY_CHECKLIST.md`). Turn the MES functional requirements (FR-001 to FR-034, in `Projects\MOM`) into a checklist: each one
      mapped to the enterprise feature that replaces it, with a test. Gate for removing the old MES stack.
- [x] **Module manifest** (done 2026-12-04: every product module has a manifest in `server/modules/manifests`: PDM, BOM, change management, MES core, requirements, requirement/PDM, requirement/manufacturing, verification & validation, manufacturing quality, predictive intelligence, digital thread, standards & exchange; a manifest also names its `recordTables` for usage metering; the menu follows each customer's licences; the scaffold was already in use by MES core). One registration point per module: permissions resources, navigation, search types, events, numbering,
      workflow hooks, access object types, AI sync types. Existing modules are described by manifests too.
- [x] **Per-customer module licensing** (done 2026-12-04: `tenant_module_licenses` and the gate now in front of every product module's API (6 new feature codes, the digital thread and standards & exchange); `/api/auth/me` returns the features narrowed by the customer's licences, so the menu offers only what the customer has; the Copilot offers, selects and runs only tools of licensed modules (`Principal.modules`); platform administrators manage licences and see usage on the Tenants screen). Tenant-level entitlements (which modules a customer has), enforced in the API, the web
      navigation and the AI tool catalogue. Replaces "editions per install" as the unit for modules (editions stay for installs).
- [x] **Usage metering per module** (done 2026-12-04: request counters and snapshots in `tenant_module_usage`; the job worker takes every customer's snapshot at start and every 6 hours; snapshots cover every module (protected record types and a manifest's `recordTables`), stored bytes and the day's AI tokens and cost, read from the AI platform with the signed `/sync/usage` call; billing comes later) (hooks and storage; billing itself comes later).
- [x] **Digital thread access rules** (done 2026-12-04: traversal, impact, dependency, paths and matrices judge every node; trace links between business objects are shown only when both ends are visible and cannot be changed otherwise; saved snapshots, baselines and comparisons are read back against the reader's current access; background jobs run as the submitter with the record rules. The generic business-objects API itself is not yet department-protected, see `docs/PENDING_ITEMS.md`): a link is shown only when the caller can see both ends; traversal, paths,
      impact and matrices respect department access.
- [x] **Scaffold and test harness for new modules** (`scripts/new-module.js`, `server/modules/scaffold.js`, `server/tests/module-contract.js`, `docs/MODULE_BUILDER_GUIDE.md`) (generator from the manifest, standard access test) and a short module-builder guide.

## Phase 2 - packaging and operations

- [ ] Kubernetes chart for the whole product (enterprise API, job worker, web, AI services) with profiles `shared`, `dedicated`, `onprem`.
      Done: enterprise API/worker/web images and Kustomize base with the three profiles (`deploy/kubernetes/enterprise`), validated in CI.
      AI services are in the same three profiles (`ai-platform/infrastructure/kubernetes/overlays/{shared,dedicated,onprem}`, `docs/AI_PROFILES.md`), with egress allow lists on the AI side, rendered and checked against the enterprise half in CI. Still to do: enterprise-side egress (per customer, because of integrations), Helm packaging if wanted, a real apply in a cluster.
- [ ] Configuration-driven adapters: database, object storage, queue, secrets, AI gateway (AWS in cloud, local on-prem).
      Done: object storage (`FILE_STORAGE_PROVIDER=s3`, S3 and MinIO; the cloud profiles use it) and AI gateway profiles (Bedrock with the pod
      role, self-hosted model servers on-prem; `ai-platform/docs/configuration.md`). Secrets: files and a secrets directory in both runtimes, mounted in the enterprise profiles and synced from AWS Secrets Manager in the cloud ones. Database: TLS modes with certificate verification (the old `PGSSL=require` silently meant no TLS), transaction-pooler support for the tenant wall. Queue: the Postgres-backed queue stays (no broker) and is documented. The AI side now follows the same adapters (Bedrock or a self-hosted model server, S3 or an S3-compatible store, verified database TLS).
- [ ] Infrastructure as code for a cell with the placement switch `dedicated-account` / `shared-account`; Mumbai primary, Hyderabad backup copy.
      Done: Terraform cell module (`infrastructure/terraform`): database, files and backup buckets with recovery-region copies, keys, secret, workload roles;
      the cluster and network for `dedicated-account`; `shared-account` takes an existing cluster. fmt and validate run in CI. Still to do: a real `plan` and
      `apply` in a sandbox account, cluster add-ons, search and event bus, the AI platform database, Bedrock model ARNs.
- [ ] Enterprise backups, point-in-time recovery, restore drills, cross-region backup copy.
      Done: backup, verify, restore and weekly drill tool with encryption, second-site copy and retention (`ops/backup`, CronJobs in the
      profiles, `docs/BACKUP_AND_RECOVERY.md`). Still to do: point-in-time recovery is the database platform's job (RDS; pgBackRest or WAL-G
      on-prem): provisioning belongs to the cell infrastructure item; alerting on a failed drill belongs to monitoring.
- [ ] Per-tenant fairness: request limits, queue weights, connection budgets, AI quotas; per-tenant metrics.
      Done (`docs/TENANT_FAIRNESS.md`): API request rate and in-flight cap per tenant (which is also the connection budget), per-tenant overrides,
      fair share between tenants when claiming jobs (optional hard cap), per-tenant AI request rate, per-tenant counters (JSON and Prometheus).
      Added 2026-12-04: a daily AI token quota per tenant, limits per API module per tenant, and cell-wide totals on the `helix-tenants` dashboard.
      Still to do: an AI cost quota and a warning before a quota is reached; the figures are working defaults until the load test.
- [ ] Monitoring and alerting stack for the enterprise side (partial today: in-app only); autoscaling.
      Done (`docs/MONITORING.md`): token-protected `/metrics` on the API (requests, latency, pool, queue depth and age, workers, per-tenant counters),
      scrape job, 14 alert rules with `promtool` unit tests in CI (API, tenants, jobs, backups and restore drills, capacity), network policy, optional queue-based
      worker scaling (KEDA example). Added 2026-12-04: three Grafana dashboards, a Vector log pipeline configuration, worker-process metrics with scrape job, network policy and three alerts.
      Still to do: a live-cluster run (the new files are checked against the code, not run) and tuning with the load test, cluster autoscaler / add-ons.
- [ ] Tenant control plane (SaaS only): tenant to cell routing, provisioning, module entitlements, usage.
      Done (`docs/CONTROL_PLANE.md`, `control-plane/`): cell catalogue, placement (lowest-load shared cell or an empty dedicated one), provisioning in the cell through its API,
      module entitlements pushed and retried, suspend/resume, routing by customer, per-day usage pulled from cells, retry pass; tested against a real cell API.
      Added 2026-12-04: moving a customer between cells (suspend, switch, resume, cancel; the data move is the backup tool's).
      Still to do: sign-up and billing, customer hostnames and the web app using the route, deploying the service (manifest/Terraform),
      per-operator admin identity, bootstrapping the cell service account.
- [ ] Load test to replace the sizing estimates; failover test against the 99.9% target.
      Done (`docs/LOAD_AND_FAILOVER_TEST.md`, `ops/loadtest`): load tool and availability probe, the cell test plan (L1-L4, F1-F7) with pass criteria, a run on the dev machine
      (about 90 req/s per process, database restart 3 s) that found and fixed two defects (a fixed 300/min per-IP cap, a leaked per-tenant in-flight slot).
      Still to do: run the plan in a deployed cell, a write mix, then replace the sizing estimates and tune limits, alert thresholds and autoscaling with the results.

## Phase 3 - MES core (native modules, same database, `mes_` tables, same access rules)

- [x] Factory, area, floor, resource master data (own data model); departments inside factories use the PDM department model.
      Done (`docs/MES_CORE.md`): module `mes_core` (licensed), factory tree (site, area, floor, line, cell), resources (machine, tool, fixture,
      gauge, operator), department-scoped access, audit, events, API and tests; parity FR-016 Done, FR-018 Partial. Not yet: web pages,
      search / digital thread / AI sync (the last item of this phase does it for all MES objects together), resource availability and booking (with scheduling).
- [x] Process plans and operations, linked to BOM / MBOM / BOP.
      Done (`docs/MES_CORE.md`): numbered plan revisions (draft, released, superseded, obsolete; released are immutable), operations with
      routing, work centre, standard times, resource needs and consumed MBOM lines, coverage report, revise and release rules, department
      access, audit, events, API and tests; parity FR-013 and FR-014 Done. Not yet: web pages, generating operations from an MBOM, parallel
      routings, work instructions as documents.
- [x] Work orders (planning) and scheduling.
      Done (`docs/MES_CORE.md`): work orders (created from a released plan revision, which they freeze; number, quantity, priority, due date; one
      row per operation with planned minutes; draft, release, cancel; department-scoped; audited). Scheduling: shift calendars at factory nodes
      (time zones, daylight saving, overnight shifts, breaks, closed dates), resource bookings with conflict rejection that holds under concurrent
      requests, capacity per day, scheduling and moving operations (calendar-computed end, precedence, all-or-nothing booking), readiness, dispatch
      list; parity FR-017, 024 and 026 Done, FR-007, 025 and 027 Partial. Not yet: web pages (the Gantt), an automatic scheduler, material readiness
      (needs inventory), workflow-engine statuses for work orders.
- [x] MES objects registered in the digital thread; MES in the AI sync.
      Done (`docs/MES_CORE.md`): MES objects in the digital thread (thread provider with eight edge types, both directions, BOM-side
      discovery, department-scoped), in search (four types, indexed on every change, department-scoped) and in the AI sync (21 event types,
      allowlisted bounded snapshots, backfill, and the AI platform's projection into the knowledge graph with eight relationship types,
      edges kept equal to the snapshot, deletions archived, department ownership recorded). MES is in the sync drift check (seven kinds) and has web pages.

## Phase 4 - MES execution

Approach proposed in `docs/MES_EXECUTION_PROPOSAL.md` (2026-12-02): operation executions with operator and start/end, serial and lot as
first-class identities, as-built genealogy; build order E1 execution core, E2 tracking, E3 genealogy, E4 inventory, E5 quality additions,
E6 intake and time-series store, then screens. Decisions made 2026-12-02 (section 6 of the proposal); E1 is next.

- [x] Production execution and as-built genealogy (E1 to E3, `docs/MES_CORE.md`).
      Step E1 done (`docs/MES_CORE.md`, "Execution"): the operator's work list, operation executions (start and end by the signed-in operator,
      server-stamped, quantities, rework), readiness enforced at start with audited supervisor override, work order and operation status
      automation, forgotten-End flag, operator utilization; parity FR-028 Done, FR-027 and FR-029 Partial, AR-03, 05, 06 and 11 Done.
      Still to do: E2 serial and lot records, E3 genealogy.
- [x] Inventory: stock, material requests, returns (E4a, E4b).
- [x] Quality additions on the existing quality module (quality books, signatures, dimensional measurements) (E5a, E5b).
- [x] Kafka intake for machine events and manual operator inputs; time-series store (TimescaleDB behind an adapter) (E6a to E6c, the intake worker, and a CI job that runs both adapters against real servers).
- [x] Shop-floor screens (the operator's terminal with offline capture, the production board with dispatch, trace, stock, the schedule); analytics (yield, downtime, scrap, OEE, with a page); MES-aware AI answers (three Copilot tools) and actions (request material, release a work order, both approved by a second person).
- [x] Run the parity checklist (2026-12-03): all 37 requirements Covered, 27 with a passing parity test (the rest are Covered on tested features whose rows are not yet ticked in the checklist). FR-036, FR-037 and the 3D layout were confirmed in scope on 2026-12-03 and built. The separate MES was then removed on the owner's word (2026-12-03): the `mes_platform` database and the `MES-Platform` code folder, after backups; see `docs/OLD_MES_REMOVAL_SCOPE.md`.

## Phase 5 - harden

- [ ] Compliance evidence automation (ISO 27001, SOC 2, DPDP Act, CERT-In directions: confirm scope with counsel).
- [ ] Offline signed bundle and installer for on-prem (air-gapped), local AI model packaging.
- [ ] Warm-standby disaster recovery option in Hyderabad (AWS: deferred by the owner). Proven on this machine meanwhile: the Compose install has a backup, verify and restore drill with evidence (`scripts/onprem/backup.ps1`, docs/ONPREM_PROPOSAL.md).
- [ ] Languages and localization; shop-floor terminals and mobile.
- [ ] PLM extras: program and project management, supplier collaboration, cost and compliance (substances), service lifecycle.

## Decisions already made

- One enterprise product; PDM, PLM, MES and later modules; customers choose and pay per module.
- MES is merged natively into this platform and **the same database**; separate `mes_` tables, tenant and department rules identical
  to PDM. Factory structure is its own data model; departments inside factories use the department model.
- The existing MES (`Projects\MOM`, `MES-Platform`, database `mes_platform`, the `mes-*` containers) stays untouched until the
  parity checklist passes. **Removal is a later step on the owner's word only:** list the exact scope first, delete nothing else.
  `mes_platform` holds test data, nothing to migrate.
- Regulated customers: dedicated database, same software; placement is either its own AWS account or its own namespace and
  database in a shared account (support both). Defense: on-prem, air-gapped, no FIPS.
- 99.9% availability per cell; India regions (Mumbai primary, Hyderabad backups); shared cells for small and medium customers.
- AI: Claude on Amazon Bedrock with the India geographic inference profile (never the global profile); local model on-prem.
- Time series: TimescaleDB as a separate store behind an adapter; relational MES data stays in the main database.

## Still open

- Recovery targets (assumed: at most 5 minutes of data, 60 minutes to recover inside a region).
- On-prem: customer hardware, whether we or the customer operates it (plan supports both Kubernetes shapes).
- Cost model; which compliance certificates come first.
- To verify before pinning: Bedrock model and profile IDs for India; TimescaleDB hosting for AWS India.
- When the old MES is removed.

## How to resume

Start with the first unchecked item of Phase 1. Dev stack: `scripts/dev-sync-stack.sh` (everything), `scripts/dev-tenant-wall.sh` (API
as an ordinary role with the tenant wall on). Local server tests: throwaway Postgres on port 55432 (see memory notes), AI tests with
the `ai-platform/.venv`. Merge each PR when its checks are green.
