# Load test and failover test

Tools in `ops/loadtest/` (no dependencies; they are in the enterprise image at `/app/ops/loadtest`):

| Tool | What it does |
|---|---|
| `load.js` | closed-loop virtual users, exponential think time (mean 5 s = 0.2 requests per user per second, the sizing assumption), a weighted read mix, ramp then steady phase; reports p50/p95/p99 per route, throughput, errors and throttling; exits 1 when a target is missed |
| `probe.js` | availability probe for failover drills: two checks per interval (`/api/health`, and `/api/auth/me` with a session so a database failure shows); lists every outage, the longest one, availability, and the share of the monthly 99.9% budget (43.2 min) used |

```
LOAD_USER=... LOAD_PASSWORD=... node ops/loadtest/load.js  --base https://<cell> --users 1500 --duration 600 --ramp 120
LOAD_USER=... LOAD_PASSWORD=... node ops/loadtest/probe.js --base https://<cell> --duration 900 --interval 1000 --max-outage 120
```

`LOAD_ACCOUNTS='[{"username":..,"password":..},...]'` spreads users over several accounts, so several customers can be loaded at
once. Passwords only through the environment. Read-only mix; a write mix is not built yet.

Targets (defaults, same as the alerts in `docs/MONITORING.md`): p95 <= 2 s, errors (5xx and timeouts) <= 0.1%, throttled
(429) <= 1% of requests. A 429 is the fairness limiter working and is reported apart from errors.

## What was run (dev machine, 2026-12-01)

One API process, a throwaway Postgres 16 in Docker, load generator on the same machine, a laptop: **not** cluster numbers.
They show shape and defects, not capacity to promise.

| Users (offered req/s) | Throughput | p95 | Result |
|---|---|---|---|
| 200 (40/s) | 40/s | 95 ms | clean |
| 300 (60/s) | 59/s | 219 ms | clean |
| 400 (80/s) | 79/s | 703 ms | clean, queueing starts |
| 500 (100/s) | 89/s | 4.4 s | saturated: one process serves about **90 requests/s** of this mix |
| 2000 (400/s) | 177/s | n/a | overload: most requests time out; the generator itself is a limit here |

After the overload run the process recovered completely (200 users again: p95 95 ms, no errors, per-tenant in-flight 0).

**Database restart under the API** (`docker restart` of Postgres while probing): **3.0 s** outage, the API reconnected by itself
with no restart and sessions survived (they live in the database). A managed Multi-AZ failover is slower (about 1 to 2 minutes),
so the real figure must come from the cell drill below.

### Defects the load test found (fixed in this change)

1. **A fixed cap of 300 requests per minute per IP address** (5 a second) in front of the whole API. Users of one customer share
   an office address, so a site of 150 concurrent users (about 30 requests/s) would have been refused almost entirely, and a
   gateway in front of a cell would have capped the cell. Now `HELIX_API_RATE_PER_IP_PER_MINUTE` (default 300 for a single
   install, **6000** in the cluster profiles).
2. **A leaked in-flight slot** in the per-tenant limiter: when a client gave up while its request was still queued, the response was
   already closed when the request was admitted, so the slot was never released. After an overload the tenant stayed at "too many
   requests running at once" with nothing running, until the process restarted. Fixed and covered by a test.
3. Finding to act on, not a defect: the **default per-tenant allowance is 3000 requests/min (50/s)**, enough for an M customer
   (150 concurrent users, about 30/s) but **not for an L customer** (1000 concurrent, about 200/s). L and XL customers need a
   per-tenant override (`HELIX_TENANT_LIMITS`) when they are onboarded; with the default they are throttled (seen at 1000 users).

### What this says about the sizing estimate

The estimate for a shared cell is about 1,500 concurrent users = about 300 requests/s. At roughly 90 requests/s per process on
a laptop that is 4 pods for the read mix; the shared profile starts at 8 and scales to 24, so the estimate has headroom, but
real hardware, a real database over a network, writes, search and file traffic will all lower the per-pod figure. Keep the
estimates until the cell run below replaces them.

## Test plan in a cell (still to do: needs a deployed cell)

Run in a cell that is a copy of production sizing, never in a customer's. Ramp to the target, hold, then break things while
`probe.js` runs. Record the numbers in the table at the end.

| # | Scenario | How | Pass |
|---|---|---|---|
| L1 | Steady load at the cell target | 1,500 users over 10+ accounts of several tenants, 30 min | targets above; HPA settles; no alert fires except by design |
| L2 | Peak and ramp | 2x the target for 10 min | p95 <= 2 s or clean throttling (429) with no 5xx; recovers within 5 min after the load stops |
| L3 | One noisy tenant | one account at 10x its allowance next to normal tenants | the noisy tenant is throttled; the others keep p95 <= 2 s (`HelixTenantThrottled` fires) |
| L4 | Job backlog | queue 10,000 jobs while load runs | jobs drain fairly across tenants; API latency unaffected |
| F1 | API pod loss | delete a pod under L1 | no failed requests beyond in-flight ones of that pod; outage 0 s on the probe |
| F2 | Node drain | drain a node (PDBs apply) | outage 0 s |
| F3 | Rolling deploy | roll out a new image under L1 | outage 0 s, no 5xx spike |
| F4 | Database failover | force a Multi-AZ failover | longest outage <= 120 s; API recovers without restart; no lost committed writes |
| F5 | Worker loss | kill all workers | `HelixNoJobWorkers` fires within 5 min; jobs resume afterwards |
| F6 | Availability budget | add up F1 to F5 on a month basis | planned and failure downtime within 43.2 min a month |
| F7 | Restore | restore the latest backup into a new cell (the weekly drill) | within RTO 60 min and RPO 5 min (`docs/BACKUP_AND_RECOVERY.md`) |

A Job example that runs the load tool from inside the cluster: `deploy/loadtest/load-job.example.yaml`.

## Not done

- No run against a cluster: the table above is a single process on a laptop. L1 to L4 and F1 to F7 are defined, not executed.
- No write mix (creates, updates, file upload, search, AI calls); the mix is reads only.
- The 2,000-user run is limited by the load generator and the single process; do not read a capacity number from it.
- The per-IP and per-tenant defaults, the alert thresholds and the HPA settings stay working values until the cluster run.
