# Tenant fairness

In a shared cell many tenants use the same API, workers and AI gateway. One tenant's burst, backlog or busy users must not slow
the others. This document lists what limits each tenant, where the limit is set, and how to see it working.

All figures are **per process**. With N replicas a tenant can use up to N times the figure, so set it to the wanted total divided
by the replicas. The figures are working defaults to be replaced by the load-test results (see the plan).

## What is limited

| Resource | Limit | Set with | Default |
|---|---|---|---|
| Per-IP backstop (before sign-in) | requests per minute per client address, all routes | `HELIX_API_RATE_PER_IP_PER_MINUTE` | 300 a minute (kept for a single install); the cluster profiles set 6000, because users of one customer share an office address (found by the load test) |
| API requests | token bucket per tenant: refill per minute, burst | `HELIX_TENANT_RATE_PER_MINUTE`, `HELIX_TENANT_BURST` | 3000 a minute, burst a tenth of the rate (at least 50); `0` turns the rate limit off |
| Requests running at once (also the tenant's share of the database connections: one request holds at most one) | cap per tenant | `HELIX_TENANT_MAX_INFLIGHT` | 64; `0` turns it off |
| Per-tenant overrides of the three figures above | JSON by tenant id | `HELIX_TENANT_LIMITS='{"12":{"ratePerMinute":600,"burst":100,"maxInFlight":10}}'` | none |
| Background jobs | the next job comes from the tenant with the fewest jobs running in that queue, within the same priority (always on); an optional hard cap per tenant per queue | `HELIX_JOB_TENANT_MAX_RUNNING` | share only, no cap (`0`) |
| Queue weights | per queue: priority, `max_concurrency`, `worker_allocation`, `rate_limit_per_minute`; a queue can belong to one tenant (`tenant_id`) | the existing job-queue administration | unchanged |
| AI requests | per user, and per tenant for all its users together | `AI_RATE_LIMIT_PER_MINUTE` (60), `AI_TENANT_RATE_LIMIT_PER_MINUTE` (600; `0` off) | as shown |

A refused API request gets **429** with `code` `tenant_rate_limited` (over the rate) or `tenant_busy` (too many running at once)
and a `Retry-After` header. A refused AI request gets 429 with `error.details.scope` `tenant`. Requests that are not a tenant's
(platform administrators with no tenant selected, health checks, login) are not counted here; the per-address limiter in front of
them stays.

The hard cap on jobs is off by default because it can leave workers idle when only one tenant has work. Turn it on for a cell
where a tenant must never hold more than its share of the workers.

The database pool is shared. The in-flight cap is what bounds a tenant's use of it; a separate pool per tenant is not used, because
hundreds of pools would exhaust the database's connection limit (see `docs/PLATFORM_SIZING_AND_ORCHESTRATION.md` for the pooler).

## Seeing it

`GET /api/platform/fairness` (platform administrator): per tenant, requests admitted, refused for rate, refused for too many
running, running now and the peak, with the limits in force. `?format=prometheus` returns the same as Prometheus text:

```
helix_tenant_requests_admitted_total{tenant_id="12"}
helix_tenant_requests_throttled_rate_total{tenant_id="12"}
helix_tenant_requests_throttled_busy_total{tenant_id="12"}
helix_tenant_requests_in_flight{tenant_id="12"}
helix_tenant_requests_in_flight_peak{tenant_id="12"}
```

Labels carry the tenant id only, never a name. At most 5000 tenants are tracked per process; the longest idle one is dropped first.
The scrape job and the alert on a tenant that is refused for a long time belong to the monitoring item in the plan.

## Not done yet

- AI token or cost quotas per tenant (the request rate is limited, not the tokens): needs the usage records to be summed per tenant per day.
- Counters are per process; a cell-wide figure needs the monitoring stack to add them up.
- Limits per module or per route (a tenant's export cannot yet be limited separately from its reads).
- Fairness for the event bus consumers and the AI platform's own background agents.
