# On-prem and AWS dedicated installs: the proposal (hardware, Windows, AWS)

Decision (owner, 2026-12-03): **we propose the hardware and everything**, for customers who run on **Windows** and for those on **AWS**. The language is English only.
This is a proposal with working estimates, in the same spirit as `PLATFORM_SIZING_AND_ORCHESTRATION.md`: the numbers are starting points to be replaced by measurements,
and what could not be tested here is marked *not verified*.

## What is installed

The same software as the SaaS cell, `onprem` profile (`deploy/kubernetes/enterprise/overlays/onprem` and the AI platform's matching overlay): the enterprise API, job
worker, web console, the AI API and workers, PostgreSQL (plus pgvector for the AI side), TimescaleDB for machine telemetry (or plain PostgreSQL through the adapter for a small plant), an
event bus (Redpanda) for shop-floor events, S3-compatible object storage (MinIO), and a local model server for the AI. No outbound calls, no licence server: entitlements
are a signed file.

## A. Windows customers: a Windows host running a Linux appliance

The software is Linux containers, so a Windows machine hosts them in a **Hyper-V virtual machine** (Windows Server 2022 or 2025, Hyper-V role). Inside the VM runs a single-node
Kubernetes (k3s) with our manifests. The customer's team sees a Windows server and a signed installer; the Kubernetes is an implementation detail we operate or they operate with our runbook.

### Reference hardware (we supply or specify)

Sized for one customer. "Users" are named users; concurrent is about a third of that.

| Size | Named users | Hosts | Per host | Storage | Notes |
|---|---|---|---|---|---|
| **Small** | up to 100 | 1 | 16 cores, 128 GB RAM | 2 x 1 TB NVMe (mirror) for the VM, 4 TB SATA SSD (mirror) for files and backups | Single host: no automatic failover; recovery is from backup (RTO hours). |
| **Medium** | up to 500 | 3 (a three-node cluster in three Hyper-V VMs, one per host) | 24 cores, 192 GB RAM | 2 x 2 TB NVMe each; 8 TB SSD on a separate backup/file host | Survives the loss of one host; database streaming replication across hosts. |
| **Large / regulated** | 500 to 5,000 | 3 compute + 1 GPU host for the local model + 1 backup host | compute 32 cores / 256 GB; backup host 12 TB | NVMe pools, 3-way copy for the database | Sized from a load test with the customer's data; GPU sized by the chosen model. |
| Local AI model | any | the GPU host above | 1 x 24 to 48 GB GPU class card, 64 GB RAM | model weights 50 to 150 GB | Optional; without it the AI features are off, everything else works. |

Network: two NICs bonded, 10 GbE between hosts for Medium and Large, a UPS, and NTP from the customer's time source. Disks are ordinary enterprise NVMe/SSD; no special hardware. **Not verified:**
the sizing against measurements (there are none yet), and vendor SKUs (we name specifications; the customer or we buy to them).

### How it is installed (the bundle)

A **signed offline bundle** (`scripts/onprem/build-bundle.ps1` builds it, `scripts/onprem/install.ps1` installs it):

- container images saved as tar files, the rendered Kubernetes manifests of the profile, database migrations are inside the API image, the AI model weights as a separate optional bundle,
- a `manifest.json` with every file's SHA-256 and the product version, and a `SHA256SUMS` file; the manifest is signed (Authenticode for the scripts, a detached signature for the manifest),
- a Linux VM image (an Ubuntu base with k3s and its air-gap images) is part of the bundle; it is built on a build machine (not by the installer).

The installer: checks the host (Windows version, Hyper-V, RAM, disk, free ports, clock), **verifies every checksum and the signature before touching anything**, creates the VM, imports the
images, applies the manifests, generates the secrets (kept in a local vault file and on the VM, never in the bundle), runs the migrations and a health check. **Upgrades** are the same:
import the next signed bundle; the installer refuses an older version or a bundle whose signature does not verify. **Not verified:** the VM creation and the full run on a Hyper-V host
(this machine has neither), and the VM image build. What is built and tested here is the bundle manifest and verification and the host preflight (`install.ps1 -PreflightOnly`).

### Backup and recovery

Nightly full plus continuous WAL archive to the backup host (or a customer share), restore drills scripted and logged as evidence, an encrypted off-site copy if the customer wants one.
Targets for Small: RPO of minutes with the WAL archive, RTO of hours from backup; Medium: RTO about an hour with a surviving replica.

## B. AWS customers: a dedicated cell in their own account

The same chart with the `dedicated` profile, placed in **the customer's own AWS account** (`dedicated-account`, default for regulated customers) or in a namespace of ours
(`shared-account`). Infrastructure is `infrastructure/terraform` (already validated by `terraform validate` in CI; **a real plan and apply have not been run**, they need an AWS sandbox account).

| Piece | Choice |
|---|---|
| Region | Mumbai `ap-south-1` primary; Hyderabad `ap-south-2` for backups and the optional warm standby |
| Compute | EKS, three AZs, node groups of 8 to 16 vCPU instances; sizes per the cell table in `PLATFORM_SIZING_AND_ORCHESTRATION.md` (dedicated L starts at about 12 API replicas) |
| Database | RDS PostgreSQL Multi-AZ (16 to 32 vCPU / 128 GB for L) with point-in-time recovery; TimescaleDB on EC2 or in the cluster because RDS has not offered the extension (**to re-verify** against AWS's current extension list) |
| Files | S3 with versioning and cross-region copy to Hyderabad; customer-managed KMS key |
| Event bus | MSK (Kafka) or Redpanda on the cluster |
| AI | Claude on Amazon Bedrock with the India geographic inference profile |
| Secrets | Secrets Manager through the External Secrets Operator (already in the `dedicated` overlay) |

### Disaster recovery in Hyderabad

Day one: database backups, WAL, and S3 objects are copied to Hyderabad. Optional per customer: a **pilot-light** standby (network, empty cluster and database replica kept ready; RTO about 1 to 4 hours) or
**warm standby** (a running reduced cluster; RTO under an hour). The restore into Hyderabad is rehearsed by script; the evidence of each drill is kept. Needs the AWS sandbox account to prove.

## What is proven, and where (owner decision, 2026-12-03: this machine and Docker only, for now)

Everything is verified on one machine with Docker. The AWS and Hyper-V parts above are design, not tested, until a sandbox account and a Windows Server host exist; the owner has put those aside.

**A single-machine install with Docker Compose** (`deploy/compose/docker-compose.yml`) runs the same images as the cluster profiles: the database (TimescaleDB image, plain PostgreSQL features are what the
product uses), the enterprise API, the job worker and the console, with an optional Redpanda event bus (`--profile events`). Steps: create the secrets once (`scripts/onprem/new-secrets.ps1` or
`sh deploy/compose/new-secrets.sh`; the folder is gitignored), `docker compose -f deploy/compose/docker-compose.yml build`, then `up -d`, then open `http://localhost:8088` (`FF_WEB_PORT` changes the port).
The database is not published to the host; secrets are files mounted into the containers, never environment variables. The first start creates the schema and seeds it, which takes several minutes.

**The AI platform in the Compose install** (profile `ai`): `docker compose -f deploy/compose/docker-compose.yml --env-file deploy/compose/ai.env --profile ai up -d` adds a second database server (PostgreSQL with pgvector, volume `ff_aipgdata`, not published), a one-shot `ai-init` that creates the `ai` schema, the least-privilege roles and applies every AI migration (safe on every start; it also sets the role passwords from the secret files), the AI API (`ai-api`, reached only by the console as `http://ai-api:8000`) and the sync projector (`ai-projector`).
`ai.env` switches on the enterprise-to-AI sync and points the console's `/api/v1/ai/` at the AI API. The new secrets (`ai_pg_password`, `ai_api_pw`, `ai_worker_pw`, `ai_migrate_pw`, `ai_sync_secret`, the object store's `ai_s3_access_key` and `ai_s3_secret_key`, and an optional, empty `ai_llm_api_key`) come from `new-secrets` (run it again on an existing install: it only creates what is missing, and compose will not start without the files). No language model is configured by default (`LLM_PROVIDER=mock`): search, graph and sync work, assistant answers are not real; set `LLM_PROVIDER`, `LLM_BASE_URL`, `LLM_CHAT_MODEL`, `LLM_EMBEDDING_MODEL` (for example a local Ollama or vLLM) in the environment to change that.

**Object store keys and the language model key.** The object store (uploaded documents) now requires an access key: its entrypoint writes the identity file from the two `ai_s3_*` secrets when it starts, the AI services read the same secrets, and a request with any other key is refused (checked on the live stack: a wrong key gets `InvalidAccessKeyId`, the real key lists, writes and reads). Existing documents stay readable; the keys were added to a store that already held data. To use a real language model, put the provider's key in `deploy\compose\secretsi_llm_api_key` (empty means none) and set the model names with the provider prefix LiteLLM expects, for example `LLM_PROVIDER=openai`, `LLM_CHAT_MODEL=openai/gpt-4o-mini`, `LLM_EMBEDDING_MODEL=openai/text-embedding-3-small`; for a self-hosted server set `LLM_BASE_URL` instead of a key (for example `LLM_PROVIDER=ollama`, `LLM_BASE_URL=http://host:11434`). Verified against a stand-in OpenAI-style server on the compose network: chat and embeddings both reached it with the key from the secret file as the bearer token. Not verified: a real hosted model (no key or internet access here). The check found one defect, now fixed: embedding calls ignored `LLM_BASE_URL` (the library names it `api_base` for embeddings), so a self-hosted embedding server would never have been called.
Verified on the running stack: all five services start, `ai-init` applies migrations 0001-0030 and exits, the enterprise worker subscribes the tenant and backfills (the first attempt, made before the AI API was up, failed and succeeded on the worker's next five-minute pass), the projector projected the synced records with none failed, and `/api/v1/ai/graph/entities` answers 200 through the console with a signed-in session. Not verified: a real language model, and a restart of `ai-init` against an already prepared database after an AI migration is added.
Document upload works: the profile also starts an S3-compatible object store (SeaweedFS, volume `ff_aiobjects`) and creates the `ai-knowledge` bucket. It is private to the compose network and has no access keys (the same trust as the database); put real keys in front of it before it is ever published. Checked: a text file uploaded through the console path (HTTPS, session login) was stored as an object and its index job succeeded. A test source "compose-check" with that file was left in this machine's install. Redis is not started because the AI API does not use it. The other AI workers run too, one replica each (they are not safe to scale out): `ai-indexer` (owns the index-job queue; the API no longer indexes inline), `ai-reconciler`, `ai-event-consumer`, `ai-agent` and `ai-proposal-scanner` (idle until `FF_AI_PROPOSALS=true`; it only proposes). Checked: all start healthy, and a second upload was picked up and indexed by `ai-indexer` (2 of 2 documents indexed, none failed). Not checked: the agent, reconciler and event consumer doing real work (nothing queued them), and a real language model, which this profile still lacks.
The console's nginx now looks its upstreams up again while it runs (`deploy/nginx/40-resolver.sh` picks the container's own DNS server): before, recreating the AI API gave the console a 502 until it was restarted. Checked by recreating `ai-api` with the console untouched.

**Backup extras** (`scripts/onprem/backup.ps1`): the drill now calls TimescaleDB's `timescaledb_pre_restore()` and `timescaledb_post_restore()` around the restore when the extension is present. Checked here with a scratch database holding a real hypertable (500 rows, 4 chunks): it restored whole both with and without those calls, and the drill passes with them on the live stack (575 tables, 23,916 rows, 42.9 s). `-Keep <n>` deletes the oldest `ff-*` backup folders so that n remain (checked: three backups with `-Keep 2` leave the newest two). `-Schedule 02:00` registers a daily Windows scheduled task "FutureForge backup" (`-Unschedule` removes it). The scheduled task was written but **not registered or run** here, so it is untested.

**AI database in the backup**: when the `ai` profile is running, `backup.ps1` also dumps the AI platform database (`ai.dump`, 94 tables in the `ai` schema), and the drill restores it into its own scratch database and compares every table's row count. Checked on the live stack: the drill passed with 575 platform tables and 94 AI tables restored. The uploaded documents are copied too (`objects\`, from the object store's data folder, hashed in the manifest and verified by the drill). The copy is taken with the store running, so an upload made during the backup can be missing from it. Restoring the object store itself is not part of the drill, but it was proven by hand on 2026-12-04: the `objects\` copy was loaded into a fresh volume and a scratch SeaweedFS started from it with the same access keys; both stored documents were listed with the same keys and sizes as the live store and read back byte-identical. Restoring is therefore a copy of `objects\` into the volume before the service starts.

**HTTPS in front of the Compose install** (profile `tls`, checked here on the running stack): a Caddy container terminates TLS on port 8443 (`FF_TLS_PORT`) for the name in `FF_TLS_HOST` (default `localhost`) and forwards to the console, with HSTS and the
64 MB upload limit. Start it with `FF_TRUST_HOPS=2 FF_WEB_BIND=127.0.0.1 docker compose -f deploy/compose/docker-compose.yml --profile tls up -d`: the first variable tells the API there are two proxies in front of it (so rate limiting and audit see the real client address),
the second closes the plain port to the network. By default the certificate comes from Caddy's own local authority (a browser warns until that authority's root, in the `ff_caddy_data` volume, is trusted on the client machine); with `FF_TLS=files` it uses `deploy/compose/tls/server.crt` and `server.key`
(git-ignored), which is the way for a certificate from the customer's own authority. Verified: HTTPS answers 200 on localhost and on the machine's LAN address, the plain port no longer answers on the LAN address, a wrong login returns 401 through HTTPS with no proxy errors in the API log,
and a self-made certificate with `FF_TLS=files` is served. Not verified: a browser session end to end over HTTPS with the local authority trusted, and certificate renewal (the local authority renews itself; files you supply do not).

**Backup and restore drill for the Compose install** (`scripts/onprem/backup.ps1`, checked here on the running stack): `-Backup` writes a folder with the database dump (`pg_dump`, custom format, taken inside the
database container), the stored files and a `manifest.json` (SHA-256 of every file, row count of every table); `-Verify <folder>` re-checks a folder against its manifest (a changed or missing file is reported, exit 1);
`-Drill` takes a backup, restores the dump into a scratch database in the same server, compares the row count of every table with the live one, drops the scratch database and writes `drill-evidence.json`
(who, when, how long, tables and rows restored, the dump's hash, any differences; exit 0 only when it passed). The first run restored 572 tables and about 22,000 rows in under a minute. This is the evidence a customer's
audit asks for ("we restore our backups, and here is the record"); run it on a schedule (Windows Task Scheduler) and keep the evidence files with the backups. The secrets (`deploy\compose\secrets`) are not in the
backup and must be kept elsewhere. Limits: the dump is taken while the install runs, so tables that change constantly (sessions, jobs) can differ by a few rows on a busy system, and the evidence names them;
a database that holds TimescaleDB hypertables (machine telemetry through the Timescale adapter) needs `timescaledb_pre_restore()` and `timescaledb_post_restore()` around the restore, which the drill does not
do yet; a continuous (WAL) archive and an off-site copy are not part of this script.

Checked here on a clean start (no volumes): all four services reach healthy, the console is served, the API answers through the console's proxy, and the seeded administrator can sign in.
Not in this stack: the AI platform (its own stack under `ai-platform/`), so AI features answer "unavailable"; TLS in front of the console (put the customer's reverse proxy or certificate in front; the compose file serves plain HTTP on the host port).

**The signed offline bundle** (`scripts/onprem/build-bundle.ps1`, `install.ps1`) is verified here too: tampered, missing and unlisted files, an unsigned bundle, an altered manifest and a signature from the wrong
certificate are all refused, and a correctly signed bundle verifies when the vendor certificate is pinned (`-VendorCertThumbprint`). Its Hyper-V installation step and the VM image are not run.

## Later, when the owner wants them proven

- An AWS sandbox account (or access to create one) to run a real `terraform plan` and `apply`, the first restore drill, and the Hyderabad copy.
- A Windows Server host with Hyper-V (a lab machine is enough) to run the installer end to end and to build the VM image.
- A first customer's real numbers (users, files, retention) to replace the estimates.
