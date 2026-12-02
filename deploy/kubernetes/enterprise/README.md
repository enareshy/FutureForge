# Enterprise side on Kubernetes

API, job worker and web console, packaged with Kustomize in the same style as the AI platform
(`ai-platform/infrastructure/kubernetes`). Three profiles are overlays on one base:

| Profile | For | API / worker / web | Autoscaling | Tenant wall |
|---|---|---|---|---|
| `shared` | many customers in one cell (SaaS) | 8 / 4 / 2 | 8 to 24 API pods | on |
| `dedicated` | one customer, own namespace (and optionally own cloud account) | 4 / 2 / 2 | 4 to 16 API pods | on |
| `onprem` | one organization on its own hardware, possibly air-gapped | 2 / 1 / 1 | none | off by default |

Numbers are the starting points in `docs/PLATFORM_SIZING_AND_ORCHESTRATION.md`; right-size from metrics and the load test.

The AI platform has the same three profiles in its own namespace (`ai-platform/infrastructure/kubernetes/overlays/<profile>`). Each profile here already points sync, the console proxy and the network policy at it; see `docs/AI_PROFILES.md`.

## Images

```
docker build -t futureforge/enterprise-api:0.1.0 .                 # API and worker (same image)
docker build -f Dockerfile.web -t futureforge/enterprise-web:0.1.0 .   # console + nginx
```

The worker runs `node scripts/job-worker.js` from the API image. The web image routes `/api/v1/ai/` to the AI API and
`/api/` to the enterprise API (`API_UPSTREAM`, `AI_API_UPSTREAM`).

## Render and apply

```
kubectl kustomize deploy/kubernetes/enterprise/overlays/shared      # look at what will be applied
kubectl apply -k deploy/kubernetes/enterprise/overlays/dedicated
```

Before a real apply:

1. Secrets. They are mounted as files at `/run/secrets/helix` and loaded at start (`HELIX_SECRETS_DIR`; any single secret can
   also be given as `NAME_FILE=/path`), never passed as environment variables. Required keys: `HELIX_AUTH_SECRET` (the API
   refuses to start in production without it), `FILE_SIGNING_SECRET`, `PGPASSWORD`; `AI_SYNC_SECRET` if AI sync is on.
   `shared` and `dedicated` fill `helix-secrets` from AWS Secrets Manager through the External Secrets Operator
   (`external-secret.yaml`: set the Secrets Manager key; the operator and a `ClusterSecretStore` named `aws-secrets-manager`
   must exist). `onprem` ships a placeholder Secret to replace, or mount a file from the customer's own vault the same way.
2. Set the database host in the profile (`PGHOST`) and the ingress host and TLS secret.
3. For the tenant wall: connect as an ordinary database role (not a superuser) and run `npm run tenant-wall` once.
4. Files. `shared` and `dedicated` store files in S3 (`FILE_STORAGE_PROVIDER=s3`): set `FILE_STORAGE_BUCKET`, `AWS_REGION`
   and the IAM role annotation on the service account (credentials come from the pod's role, never from a secret). `onprem`
   keeps the shared volume (`helix-files`, needs a `ReadWriteMany` class) or can point at MinIO or any S3-compatible store:
   `FILE_STORAGE_PROVIDER=s3`, `FILE_STORAGE_S3_ENDPOINT=http://minio:9000`, `FILE_STORAGE_S3_FORCE_PATH_STYLE=true`, plus the
   store's access key and secret as `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` in `helix-secrets`.

## Database

- **TLS.** `PGSSL` takes the libpq names: `disable`, `require` (encrypted, certificate not checked: the base default),
  `verify-ca`, `verify-full`. `prefer` and `allow` are treated as `require` (the driver cannot fall back to plain text), so a
  server without TLS needs an explicit `disable`. `shared` and `dedicated` use `verify-full` with the CA bundle from a
  ConfigMap you create once per cell (`kubectl create configmap helix-db-ca --from-file=ca.pem=global-bundle.pem`); a missing
  or unreadable bundle stops the pods at start. A `DATABASE_URL` takes `sslmode` and `sslrootcert` the same way.
- **Pooler (PgBouncer, RDS Proxy).** Session pooling or a direct connection needs nothing. In transaction pooling set
  `PG_POOLER=transaction` (the tenant wall then travels inside each statement's own transaction; a session setting would be
  lost or leak to another client) and `PG_DIRECT_HOST` / `PG_DIRECT_PORT` (the start-up lock must sit on a real connection).
  The pooler must accept the `options` start-up parameter (PgBouncer: `ignore_startup_parameters = options`); because it then
  ignores it, set `statement_timeout` and `search_path` on the database role instead (`ALTER ROLE helix_app SET ...`).
- **Pool size.** `PG_POOL_MAX` per pod; the database's connection limit must cover pods times that (the sizing document
  has the budget).

## Backups

A daily backup and a weekly restore drill run as CronJobs (`base/backup.yaml`, tool in `ops/backup`). The cloud profiles store to
S3 and copy to a second region; `onprem` stores on a volume and can copy to a second site. They need two database roles, the
keys `BACKUP_PGPASSWORD`, `RESTORE_PGPASSWORD` and `BACKUP_ENCRYPTION_PASSPHRASE` in `helix-secrets`, and the bucket names.
See `docs/BACKUP_AND_RECOVERY.md`.

## Job queue

Jobs are a durable queue in the same database: workers claim with a guarded update, so any number of workers can run, and a
worker that dies loses its lease and the job is picked up again. There is no separate broker to run or secure. To give
a class of customers their own capacity, run another worker Deployment with `JOB_WORKER_QUEUES=<queue codes>`; queue
priority and aging are configured per queue. Shop-floor input for MES (Kafka) arrives with the MES execution phase.

The API applies schema changes itself at start, under a database lock, so any number of pods can start together.

## A new dedicated customer

Copy `overlays/dedicated`, change `namespace`, the replica counts, and add an ingress host patch. Nothing else is
customer-specific.

## Not covered yet

Helm packaging, AI platform inside the same profiles, egress network policies, monitoring and alerts for the enterprise
side, queue adapter, and per-tenant fairness. See `docs/PLATFORM_COMPLETION_PLAN.md`, Phase 2.
