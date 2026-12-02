# AI platform in the deployment profiles

The AI platform is deployed with the same three profiles as the enterprise side: `shared`, `dedicated`, `onprem`. Each profile
has two halves that are applied separately and must agree with each other:

| Half | Directory | Namespace (shared / dedicated / onprem) |
|---|---|---|
| Enterprise API, job worker, console | `deploy/kubernetes/enterprise/overlays/<profile>` | `helix-shared` / `helix-customer` / `helix` |
| AI API, workers, AI console | `ai-platform/infrastructure/kubernetes/overlays/<profile>` | `helix-shared-ai` / `helix-customer-ai` / `helix-ai` |

The AI half has its own namespace so that its default-deny network policies cannot cut off the enterprise pods. The older
`production` and `staging` overlays remain for the stand-alone AI platform and are unchanged.

## What each profile sets

| | `shared` | `dedicated` | `onprem` |
|---|---|---|---|
| AI API pods | 3 (autoscaled 3 to 8), 1 vCPU / 2 GB | 2 (2 to 6) | 2, no autoscaler |
| Agent worker | 2 | 1 | 1 |
| Event consumer, reconciler, indexer, sync projector, proposal scanner | 1 each (their coordination rules need exactly one, `ai-platform/docs/WORKER_DEPLOYMENT.md`) | same | same |
| Model | Claude on Bedrock, pod IAM role, no API key | same | self-hosted server (`hosted_vllm`, URL in the overlay) |
| AI files | AWS S3, pod IAM role (`S3_ENDPOINT` empty) | same | the organization's S3-compatible store (MinIO) |
| Database | cell PostgreSQL, TLS `verify-full` with the `ai-db-ca` ConfigMap | same | the organization's PostgreSQL, TLS `require` |
| Secrets | External Secrets Operator from AWS Secrets Manager (`helix/<profile>/ai`, `.../ai-restore`) | same, keys per customer | placeholder Secrets to replace, or from the organization's vault |
| Images | tag `0.1.0` | same | rewritten to `registry.local/...` |
| Sync enterprise to AI | on | on | on |
| Egress of AI pods | database CIDR 5432, enterprise API 3001, OTLP 4317, HTTPS 443 to AWS | same | database, object store, model server (CIDRs), enterprise API, OTLP; **no internet** |

Everything the cloud profiles share is in `components/cloud` (Bedrock, S3, database CA mount, IAM role annotations,
placeholder removal). The profile overlays add the numbers, namespaces, secrets and network rules.

### How the halves are tied together

- AI to enterprise: `ENTERPRISE_API_BASE_URL=http://helix-api.<enterprise namespace>.svc.cluster.local:3001` (identity and
  authorization stay with the enterprise API).
- Enterprise to AI: `AI_SYNC_URL=http://ai-api.<AI namespace>.svc.cluster.local:8000/api/v1/ai/sync/events` (API and job worker),
  and the console proxies `/api/v1/ai/` to the same service (`AI_API_UPSTREAM`).
- The network policy on each side admits exactly the other namespace.
- The sync secret `AI_SYNC_SECRET` is stored once. In the cloud profiles the AI ExternalSecret reads it from the enterprise entry
  (`helix/<profile>/enterprise`), so both sides can never hold different values; rotate it there (the AI side accepts
  `AI_SYNC_SECRET_PREVIOUS` during the window).
- `ai-platform/scripts/validate-profiles.py` renders each profile pair and fails when any of the above disagree (a typo in a
  namespace renders fine and would fail only in a cluster). It runs in CI.

## Before applying a profile (cloud)

1. Secrets Manager: `helix/<profile>/ai` with `AI_API_POSTGRES_PASSWORD`, `AI_WORKER_POSTGRES_PASSWORD`,
   `AI_BACKUP_POSTGRES_PASSWORD`, `AI_MIGRATION_POSTGRES_PASSWORD`, `AI_METRICS_AUTH_TOKEN` (32+ characters),
   `BACKUP_ENCRYPTION_PASSPHRASE`; `helix/<profile>/ai-restore` with `password`. Do not put `LLM_*` model settings in them: the model
   is configured in the overlay.
2. The CA bundle: `kubectl -n <ai namespace> create configmap ai-db-ca --from-file=ca.pem=global-bundle.pem`. A missing bundle stops
   the pods at start, on purpose.
3. IAM roles for the three service accounts (`ai-api`, `ai-worker`, `ai-backup`; ARNs are placeholders in `components/cloud`):
   API and worker need Bedrock invoke and read/write on the AI bucket; backup needs the bucket and the KMS key.
4. Replace every `replace-with-...` value: database host, bucket, Bedrock model ids, and the database CIDR in `network.yaml`.
5. Then the order of `ai-platform/infrastructure/kubernetes/README.md`: roles, migration ConfigMap, apply the overlay, migration Job,
   verify roles.

## Changes in the code that the profiles needed

- **Database TLS for the AI services.** They had no way to verify the database certificate (the driver default is "try TLS, do not
  check"). `POSTGRES_SSLMODE` (`disable`, `require`, `verify-ca`, `verify-full`; `prefer` and `allow` are refused, as on the enterprise
  side) and `POSTGRES_SSLROOTCERT` are new; the migration Job (psql) uses `PGSSLMODE` / `PGSSLROOTCERT`, the backup tool both.
- **Database URL quoting.** User and password are now percent-encoded; a generated password containing `@`, `/` or `#` used to
  produce a broken URL.
- **AWS S3 without an endpoint.** An empty `S3_ENDPOINT` now means AWS S3 itself. The backup tool also treated "no keys" as
  anonymous access and passed empty strings as credentials, so with a pod role it could never have signed a request; it now uses the
  default credential chain unless a local endpoint is set without keys.
- **Base network policy.** The console's own egress to the AI API was missing under the default-deny (it would have been cut off
  in a real cluster); `allow-web-egress-to-ai-api` is added to the base.

## Decisions and limits

- **Egress is tightened on the AI side only.** The AI pods have a fixed set of dependencies, so they get an allow list. The enterprise
  API makes outbound calls to customer systems (webhooks, SMTP, OIDC and LDAP, integration adapters) whose addresses differ per
  customer; a blanket deny would break them and cannot be tested without a cluster. Tightening it belongs to onboarding a customer
  (an allow list per customer), not to the base profile. Ingress to the enterprise pods is already denied by default.
- **Sync traffic is plain HTTP inside the cluster**, signed with HMAC and a timestamp (a forged or replayed body is rejected), and
  carries only the allowlisted snapshot fields. If the cluster network is not trusted, add mesh or CNI encryption.
- **Secrets reach the AI pods as environment variables** from the Kubernetes Secret (which the External Secrets Operator fills),
  not as mounted files as on the enterprise side. The AI services can read files (`AI_SECRETS_DIR`, `NAME_FILE`) but the base
  deployments take database passwords through `secretKeyRef`; moving them is a base change for later.
- **The AI backup keeps its volume** in the cloud profiles (a volume claim per cell, 14-day retention). Point-in-time recovery of
  the database is the database platform's job (`docs/BACKUP_AND_RECOVERY.md`); this is the AI schema's own logical backup.
- The AI console has its own ingress host (`ai.<...>`); the enterprise console already proxies the AI API, so the AI console is
  optional per customer (delete its Ingress in the profile if it is not wanted).

## Not done

- No profile has been applied to a cluster. What is verified: all three render with kustomize, pass `kubeconform` and the structural
  checks, the enterprise and AI halves agree (`validate-profiles.py`, mutation-tested), and the changed Python code has tests.
- Terraform for the AI side of a cell: the three IAM roles, the AI bucket, the AI database roles and `ai-db-ca` are described here but
  not provisioned (`infrastructure/terraform`).
- Bedrock model or inference-profile ids for India are placeholders until confirmed with AWS.
- A real OTLP collector is assumed in the `observability` namespace (deployed environments require tracing); the on-prem profile
  needs the organization's collector or the monitoring stack of `ai-platform/infrastructure/kubernetes/monitoring`.
- The `onprem` profile does not mount a CA for database verification; set `POSTGRES_SSLMODE=verify-full`, mount the CA at
  `/etc/ai/db-ca` as the cloud component does, and set `POSTGRES_SSLROOTCERT` / `PGSSLROOTCERT`.
