# Platform sizing and orchestration - decisions and working estimates

Status: **working baseline** (2026-11-30). Dev only today; nothing here is deployed. Numbers are deliberate estimates, not
measurements: they exist so infrastructure can be built now and corrected once real customers and load tests exist.
Anything marked *assumption* was not stated by the product owner and should be confirmed.

## 1. Decisions (from the product owner)

| Topic | Decision |
|---|---|
| Tenancy | Hundreds of customers, each a tenant; departments inside a customer; access by user / group / role / department (built, see `ACCESS_MANAGEMENT.md`) |
| Isolation shapes | Shared cells for most customers; **regulated customers get their own database** with the *same software* as a single-tenant install. Placement is either **its own AWS account** or **its own namespace + database + key in a shared account** - depends on the customer, so both must be supported |
| Region | India first on AWS: Mumbai `ap-south-1` primary, Hyderabad `ap-south-2` for recovery; data stays in India |
| Availability | **99.9%** per cell (about 43.8 minutes of unavailability a month) |
| On-prem | Defense customers: air-gapped, no FIPS, same software installed locally |
| Compliance | Beyond residency and air-gap, certifications will be needed **later**: design so they can be added without re-architecture |
| Cost | Not finalized. Design so small customers can share a cell and large / regulated ones get a dedicated one |
| Modules | **One enterprise product containing every solution (PDM, PLM, MES, future).** A customer chooses modules and pays per module |
| MES | **An integral module of the same product**, built natively inside it and following exactly the rules PDM and PLM follow (tenant, department access, workflow, files, search, AI sync, per-module licensing). Not an external system. Factory structure (factory / area / floor / resource) is its own master-data model; departments inside factories use the same department model as PDM. Machines and manual inputs feed it through Kafka |
| AI | Claude on Amazon Bedrock with the **India geographic** inference profile (Mumbai <-> Hyderabad only); a local model on-prem; same gateway |

## 2. Working estimates (assumptions, to be replaced by measurements)

Customer sizes:

| Tier | Share of customers | Named users | Concurrent users (peak) | Database | Files / objects |
|---|---|---|---|---|---|
| S | 70% | 50 | 20 | 5 GB | 50 GB |
| M | 25% | 500 | 150 | 50 GB | 1 TB |
| L | 5% | 5,000 | 1,000 | 500 GB | 20 TB |
| XL (regulated / defense, dedicated) | by exception | 20,000 | 3,000 | 2 TB | 100 TB |

Fleet at 300 customers: about 123,000 named users, about 30,000 users who could be active at once. Assuming peaks overlap
about 40% of the time, plan for **about 12,000 concurrent users fleet-wide**, roughly **2,400 requests/second** at 0.2
requests per active user per second. Growth to ~600 customers doubles this; the design is horizontal (add cells), not a
bigger machine.

## 3. The cell

A **cell** is a complete copy of the stack in one region: web, enterprise API, job workers, AI services, database(s), object
storage, search, event bus, encryption keys. Cells never depend on each other. A SaaS-only **control plane** (tenant catalogue,
which customer lives in which cell, module entitlements, billing usage) routes customers to cells; no install depends on it.

Cell kinds (same chart, same images, different values):

| Kind | Who | Capacity target |
|---|---|---|
| `shared` | S and M customers | ~1,500 concurrent users, ~40 customers per cell |
| `dedicated` | L customers, regulated customers | one customer; sized per customer |
| `onprem` | defense customers | one customer; offline, air-gapped |

Placement of a dedicated cell (`placement` setting of the infrastructure module): `dedicated-account` (own AWS account under
the organization, own cluster, database, keys, Bedrock access) or `shared-account` (own namespace, own database instance, own
bucket and key, IAM boundary, network policy). Moving a customer from shared to dedicated is a restore of their backup into a
new cell, not a code change. Default for regulated customers: dedicated account.

### Starting size of a `shared` cell (about 1,500 concurrent users)

| Component | Estimate | Notes |
|---|---|---|
| Enterprise API | 8 replicas x 1 vCPU / 2 GB, spread over 3 AZs | one Node process serializes its sync database bridge, so scale by replicas not threads |
| Job workers | 4 replicas x 1 vCPU / 2 GB | queues per tenant class so one tenant cannot starve the rest |
| Web | static assets from object storage + CDN, 2 small pods for the proxy | |
| PostgreSQL (enterprise) | 8 vCPU / 64 GB, Multi-AZ, 2 TB gp3, 1 read replica | pooled (PgBouncer) in front; per-tenant statement and connection limits |
| AI API | 3 replicas x 1 vCPU / 2 GB | |
| AI workers | projector 1, proposal scanner 1, agent worker 2 | |
| AI PostgreSQL + pgvector | same instance class family, separate database | |
| Search | 3-node small cluster | |
| Event bus | 3-broker small cluster | |
| Object storage | S3 with versioning, cross-region copy of backups to Hyderabad | |

A `dedicated` L customer starts at roughly 12 API replicas, 16 vCPU / 128 GB database with a read replica; XL is sized after a load
test. These are starting points to be right-sized from metrics, with autoscaling on CPU and request latency.

### Fairness inside a shared cell

Per-tenant request-rate limits and concurrency caps at the gateway, per-tenant queue weights in the job engine, statement
timeouts and connection budgets per tenant at the database pool, per-tenant quotas on the AI gateway (tokens, requests), and
per-tenant metrics so a noisy customer is visible and can be moved to a dedicated cell.

## 4. Availability: 99.9%

* Everything stateless runs at least 2 replicas across at least 2 AZs with pod disruption budgets and zero-downtime rolling
  deploys. Health and readiness probes on every service.
* PostgreSQL Multi-AZ with automatic failover (about a minute or two), point-in-time recovery on.
* Planned maintenance counts against the budget unless the customer agreement excludes it; schema migrations are written to be
  additive so deploys do not need downtime.
* Recovery targets (*assumption*, to be confirmed): **RPO <= 5 minutes** (continuous backup / point-in-time recovery),
  **RTO <= 60 minutes** inside a region. 99.9% does not by itself require a second region.
* Disaster recovery in Hyderabad: backups and object data are copied there **from day one** (cheap). A warm standby in Hyderabad
  is an **optional per-customer add-on** (RTO about 4 hours from backup, shorter with pilot-light), not default.

## 5. On-prem (defense)

Same chart with the `onprem` profile and no outbound calls. Installation material is a **signed offline bundle** (images,
chart, database migrations, local model weights, SBOM, checksums). Two supported targets (*assumption: both are needed because
what each customer owns is not yet known*): the customer's existing Kubernetes cluster, or a small packaged Kubernetes
(single node, or three nodes) installed on bare servers. Upgrades are applied by importing a new signed bundle; no phone-home,
no license server, entitlements are a signed file. Who operates it (customer or us) changes support tooling, not the product.

## 6. Compliance later: what to keep ready

Do now, because retrofitting is expensive: immutable audit log (exists, see `AUDIT_DESIGN.md`), encryption in transit and at
rest with a key per cell (customer-managed keys for dedicated cells), tenant-scoped everything (done), signed images and an SBOM
per release, infrastructure as code with reviewed change history, backup and restore drills with evidence, least-privilege
runtime roles, log retention in India. Likely targets to plan evidence for later: ISO 27001, SOC 2, India's DPDP Act, and CERT-In
directions (incident reporting, in-country log retention). Confirm scope with counsel before promising any of them.

## 7. One product, modules paid for separately, MES inside

* The existing deployment catalogue (`server/services/deployment/`, editions and feature entitlements) is **per installation**.
  Per-customer module licensing needs a **tenant-level entitlement** (which modules a customer has paid for) enforced in the API,
  the web navigation and the AI tool catalogue, plus usage metering per module for billing. This is new work.
* Every module honors the same tenant and department access model, MES included: each MES record has an owning department
  (the same organization tree as PDM) and follows the same rules for lists, sharing, hiding and the AI side.
* **MES is built natively as modules of this product.** The existing MES design documents and schemas (`Projects\MOM`, and the
  MES-Platform implementation) are the **specification**: bounded contexts, data model, events and API design are carried over.
  Contexts that duplicate platform services are not rebuilt: identity -> platform IAM, workflow -> workflow engine,
  document -> files, audit -> audit, notification -> notifications, reporting -> reporting, engineering change -> change
  management, non-conformance and corrective action -> manufacturing quality. MES-specific contexts to build:
  factory / area / floor / resource master data, planning (work orders), scheduling, production execution with as-built
  genealogy, inventory, and time-series analytics. Process plans and operations connect to PDM and BOM.
* **Factory structure is its own model** (factory, area, floor, resource). Departments exist inside factories and use the
  department model already used for PDM; MES master data and transactions are owned by a department like any other record.
* **Shop-floor data arrives over Kafka**: machine events and manual operator inputs both publish to the cell's event bus; MES
  consumes them. On-prem cells carry their own broker. The existing separate MES containers (TimescaleDB, Redis, Redpanda, the
  NestJS services) are not part of the target deployment; nothing is removed until the product owner decides. The data in the
  existing `mes_platform` database is test data and is not migrated.
* **Time series use TimescaleDB.** High-volume machine and sensor data goes to a separate time-series store (TimescaleDB:
  hypertables, compression, continuous aggregates, retention) behind an adapter; everything relational in MES stays in the main
  database. Reason for the split: telemetry volume must not compete with transactions or threaten the 99.9% target. Where it runs:
  inside the cell on Kubernetes or a VM with backups to object storage (the same way on-prem), or a managed offering if one is
  verified for the Indian regions. Amazon RDS for PostgreSQL has historically not offered the TimescaleDB extension - to be
  re-verified against AWS's current extension list before the AWS layout is final. Small installs may use plain partitioned
  PostgreSQL through the same adapter.
* **Cross-linking and traceability** across PDM, PLM, MES and quality use the existing digital thread (`server/services/thread`,
  `server/services/traceability`): domains Requirement -> Design -> Part -> EBOM -> MBOM -> BOP -> Manufacturing -> Quality are
  already defined with typed links (used-in, transformed-to, realized-as, executed-in). MES records (factory, resource, work
  order, operation execution, as-built record, inventory lot) become providers in that thread, and the thread itself must apply
  the department access rules (a link is shown only when the caller can see both ends).

## 8. Build plan

1. Umbrella chart for the whole product (enterprise API, job worker, web, AI services) with `shared` / `dedicated` / `onprem` profiles,
   verified on a local Kubernetes cluster. (Starts first; needs nothing further.)
2. Configuration-driven adapters for database, object storage, queue, secrets, AI gateway (AWS in cloud, local on-prem).
3. Infrastructure-as-code cell module with the `placement` switch (dedicated account / shared account) and the Mumbai / Hyderabad layout.
4. Tenant resource fairness (limits, queue weights, pool budgets, AI quotas) and per-tenant metrics, then a load test to replace section 2.
5. Tenant-level module entitlements and usage metering.
6. MES modules, in order: licensing framework (step 5), factory / resource master data, process plans and operations (with BOM),
   work orders and scheduling, production execution, inventory, quality additions, analytics, screens and AI sync.
7. Offline signed bundle and on-prem installer.
8. Compliance evidence automation.
