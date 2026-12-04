# Monitoring the enterprise side of a cell

The AI platform ships its own Prometheus and alert rules (`ai-platform/infrastructure/monitoring`). This is the enterprise
side: what the API exposes, the alerts, and how they get wired to the cell's Prometheus. No Prometheus is installed by the
profiles: the cell operator sizes, retains and connects one (as for the AI platform), and adds a notification receiver.

## What the API exposes

`GET /metrics` on the API (port 3001, not under `/api`), Prometheus text format. It answers only to
`Authorization: Bearer <HELIX_METRICS_TOKEN>`; without the token set in the cell secret it answers **404**, so a cell that does
not monitor exposes nothing. Keep the endpoint off the public ingress (the web proxy does not forward it; the network policy
`allow-monitoring-to-api` lets the `monitoring` and `observability` namespaces reach the pods).

| Metric | Meaning |
|---|---|
| `helix_http_requests_total{module,method,status}` | finished requests by API module, method and status class (`2xx`..`5xx`) |
| `helix_http_request_duration_seconds` (histogram, by `module`) | request time |
| `helix_http_requests_in_flight` | running now in this process |
| `helix_process_event_loop_lag_seconds`, `_resident_memory_bytes`, `_uptime_seconds`, `helix_build_info` | process health |
| `helix_db_pool_connections{state}` | connections of this process: total, idle, waiting |
| `helix_jobs{queue,status}` | jobs waiting or running, from the database |
| `helix_jobs_oldest_waiting_seconds{queue}` | age of the oldest runnable job |
| `helix_job_workers_alive` | workers with a heartbeat in the last minute |
| `helix_metrics_database_error` | 1 when the figures read from the database failed |
| `helix_tenant_requests_*{tenant_id}` | per-tenant fairness counters (`docs/TENANT_FAIRNESS.md`) |

Labels are bounded: the module is the first path segments (`v1/bom`, `users`), never an id; the tenant label is the numeric id.
The queue and worker gauges come from the database, so every pod reports the same value: alert with `max by (...)`.
The cluster profiles run one process per pod (`HELIX_WEB_CONCURRENCY=1`), so a scrape sees the whole pod; with more processes in a
pod, counters would be those of whichever process answered.

## Wiring it up

1. Put a long random `HELIX_METRICS_TOKEN` in the cell's secret (Secrets Manager property, or the Kubernetes secret on-prem) and
   mount the same value in Prometheus as the file named in `deploy/monitoring/enterprise-scrape.yml`.
2. Add that scrape job to the cell's Prometheus and load `deploy/monitoring/enterprise-alerts.yml` as a rule file.
3. Run kube-state-metrics (the backup and capacity alerts read CronJob, Job and HPA state from it).
4. Add a receiver to Alertmanager (e-mail, chat, pager). Alerts carry `severity: critical|warning`.

## Alerts

| Alert | Fires when | Severity |
|---|---|---|
| HelixApiDown | no API pod scraped for 5 min | critical |
| HelixApiErrorRate | over 5% of requests are 5xx for 10 min | critical |
| HelixApiSlow | p95 over 2 s for 10 min | warning |
| HelixEventLoopLag / HelixDbPoolWaiting | a process is blocked, or requests wait for a connection | warning |
| HelixDatabaseUnreadable | the API cannot read its database for 5 min | critical |
| HelixTenantThrottled | one tenant refused requests for 30 min (a runaway integration, or a limit too low) | warning |
| HelixNoJobWorkers / HelixJobBacklog | no worker alive for 5 min / a runnable job waits over 15 min | critical / warning |
| HelixBackupStale | no successful daily backup in 26 h | critical |
| HelixRestoreDrillFailed / HelixRestoreDrillStale | the weekly drill failed / has not passed in 8 days | critical / warning |
| HelixApiAtMaxReplicas, HelixPodRestarting | autoscaling is exhausted, or a pod is crash-looping | warning |

The rules are checked and unit-tested with `promtool` in CI (`deploy/monitoring/enterprise-alerts.test.yml`). The thresholds are
working values to be tuned with the load-test results.

## Autoscaling

- **API**: HorizontalPodAutoscaler on CPU (70%), minimum and maximum per profile (shared 8 to 24). `HelixApiAtMaxReplicas` says when
  the ceiling is the problem.
- **Workers**: fixed replicas in the profiles. `deploy/monitoring/keda-worker-scaler.example.yaml` scales them on the number of
  waiting jobs with KEDA; it is an example, not part of the profiles, because KEDA is a cluster add-on.
- Nodes: the cluster autoscaler or Karpenter belongs to the cluster add-ons item of the infrastructure plan.

## Worker metrics, dashboards and logs

**Worker metrics.** Each job-worker process serves its own `/metrics` on `JOB_WORKER_METRICS_PORT` (9464 in the cluster profiles; off
when 0 or when no `HELIX_METRICS_TOKEN` is set), with the same bearer token as the API. It reports what that one process is doing:
`helix_worker_up`, `helix_worker_active_jobs`, `helix_worker_concurrency`, `helix_worker_jobs_total{outcome}` (claimed, completed,
failed, retried, cancelled), `helix_worker_uptime_seconds` and `helix_worker_build_info`. The scrape job `helix-worker`
(`deploy/monitoring/enterprise-scrape.yml`) and the network policy `allow-monitoring-to-worker` let the monitoring namespace reach it.
Three more alerts (unit-tested with `promtool` in CI): **HelixWorkerDown** (a worker cannot be scraped for 5 minutes),
**HelixWorkerSaturated** (every slot busy for 30 minutes: add workers), **HelixWorkerJobsFailing** (over a quarter of claimed jobs fail).

**Dashboards.** `deploy/monitoring/dashboards/` holds three Grafana dashboards: `helix-api` (rate, errors, latency by module, pool, event
loop, memory), `helix-tenants` (admitted and refused per customer, per module limits) and `helix-jobs` (queues, oldest job, workers,
slots, outcomes). Import them with a Prometheus data source named in the `DS_PROMETHEUS` variable. A test
(`server/tests/monitoring-config.test.js`) fails when a dashboard or an alert reads a metric the services do not emit.

**Logs.** `deploy/monitoring/logging/vector.yaml` is a Vector agent configuration (one per node): it reads the container logs of the Helix
namespaces, turns the JSON lines of the API and the workers into fields (`level`, `component`, `worker`, `message`, `detail`), removes
credentials, drops health and metrics probes, and ships to Loki with three bounded labels (`app`, `namespace`, `level`). A full disk
buffer drops new lines rather than block the application. Point the sink at the cell's Loki, or swap it for the cloud's log service.

## Not done yet

- The dashboards, the Vector configuration and the new alerts have not been run against a live cluster or `vector validate`d here (CI runs
  `promtool` on the rules; the other files are checked for consistency with the code only).
- Per-handler timings of jobs (the worker reports outcomes, not durations); per-tenant database or storage use (`helix_tenant_*` has
  requests only).
- The thresholds are untuned; they wait for the load test in a deployed cell.
