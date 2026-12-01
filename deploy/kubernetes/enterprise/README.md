# Enterprise side on Kubernetes

API, job worker and web console, packaged with Kustomize in the same style as the AI platform
(`ai-platform/infrastructure/kubernetes`). Three profiles are overlays on one base:

| Profile | For | API / worker / web | Autoscaling | Tenant wall |
|---|---|---|---|---|
| `shared` | many customers in one cell (SaaS) | 8 / 4 / 2 | 8 to 24 API pods | on |
| `dedicated` | one customer, own namespace (and optionally own cloud account) | 4 / 2 / 2 | 4 to 16 API pods | on |
| `onprem` | one organization on its own hardware, possibly air-gapped | 2 / 1 / 1 | none | off by default |

Numbers are the starting points in `docs/PLATFORM_SIZING_AND_ORCHESTRATION.md`; right-size from metrics and the load test.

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

1. Replace `helix-secrets` (the base only holds placeholders). Required: `HELIX_AUTH_SECRET` (the API refuses to start in
   production without it), `FILE_SIGNING_SECRET`, `PGPASSWORD`; `AI_SYNC_SECRET` if AI sync is on.
2. Set the database host in the profile (`PGHOST`) and the ingress host and TLS secret.
3. For the tenant wall: connect as an ordinary database role (not a superuser) and run `npm run tenant-wall` once.
4. A `ReadWriteMany` volume class for `helix-files` (EFS, NFS, ...). Files are on a shared volume until the object-storage
   adapter exists; that is the next Phase 2 item.

The API applies schema changes itself at start, under a database lock, so any number of pods can start together.

## A new dedicated customer

Copy `overlays/dedicated`, change `namespace`, the replica counts, and add an ingress host patch. Nothing else is
customer-specific.

## Not covered yet

Helm packaging, AI platform inside the same profiles, egress network policies, monitoring and alerts for the enterprise
side, object storage, and per-tenant fairness. See `docs/PLATFORM_COMPLETION_PLAN.md`, Phase 2.
