# Cell infrastructure (Terraform)

One module builds one **cell**: the AWS resources a complete copy of the product needs in a region, with the recovery region
alongside it (India: Mumbai `ap-south-1`, recovery in Hyderabad `ap-south-2`; data stays in India). The design is in
`docs/PLATFORM_SIZING_AND_ORCHESTRATION.md`; the Kubernetes side is in `deploy/kubernetes/enterprise`.

| | `placement = "dedicated-account"` | `placement = "shared-account"` |
|---|---|---|
| For | regulated customers (the default for them), large customers | the shared SaaS cells; customers who accept a shared account |
| Network, cluster | built by the module (3 zones, NAT per zone, private API endpoint, secrets encrypted with the cell key) | **given**: `existing_cluster`; the cell gets its own namespace and network policies on it |
| Database, files, backups, key, secret | built | built (own database instance, own buckets, own key) |
| IAM | roles for the workloads | the same roles, every one limited by `permissions_boundary_arn` |
| Runner | assumes a role in the customer's account (`examples/dedicated-account`) | works in the shared account (`examples/shared-account`) |

Moving a customer from a shared cell to its own is a restore of its backup into a new cell, not a code change (the sizing document).

## What a cell contains

- **Database**: RDS PostgreSQL 16, Multi-AZ, encrypted with the cell key, TLS required, continuous backup for point-in-time recovery
  (14 days), gp3 storage that grows, performance insights, a read replica for the `shared` and `l` sizes. The administrator password
  is created and kept by RDS in Secrets Manager; it never enters Terraform state.
- **Files and backups**: two private, versioned, KMS-encrypted buckets that refuse plain HTTP, and the same two in the recovery region.
  The files bucket is replicated to the recovery region by S3; the backup job writes to both backup buckets itself.
- **Keys**: one KMS key per cell (rotating), one in the recovery region.
- **Secret**: the empty Secrets Manager container `helix/<cell>/enterprise`; values are set out of band so they never sit in state.
- **Identities** (IAM roles for service accounts, one per workload, each limited to its own service account): `files` (the API and
  worker), `backup` (the backup and drill jobs), `ai` (Bedrock, only when `bedrock_model_arns` is set), `secrets` (the External Secrets
  Operator, this cell's secret only).
- **Dedicated-account only**: VPC, Kubernetes cluster with a managed node group, add-ons, an encrypted secrets store, admin access entries.

## Using it

```
cd infrastructure/terraform/examples/dedicated-account      # or shared-account
terraform init
terraform apply -var account_role_arn=arn:aws:iam::<customer account>:role/helix-cell-admin
terraform output -json profile_values                      # the values the Kubernetes profile needs
```

After the first apply:

1. Connect with the administrator secret (`database_admin_secret_arn`) and run `ops/db/roles.sql` once (the application role, the
   read-everything backup role, the restore-drill role).
2. Fill the cell secret `helix/<cell>/enterprise` (a JSON object): `HELIX_AUTH_SECRET`, `FILE_SIGNING_SECRET`, `PGPASSWORD`,
   `BACKUP_PGPASSWORD`, `RESTORE_PGPASSWORD`, `BACKUP_ENCRYPTION_PASSPHRASE` (keep a copy offline), `AI_SYNC_SECRET`.
3. Install the cluster add-ons the profile expects: ingress controller, External Secrets Operator (with a `ClusterSecretStore` named
   `aws-secrets-manager` that uses the `secrets` role), and the database CA bundle as the ConfigMap `helix-db-ca`.
4. Copy the values from `profile_values` into the cell's overlay (host, region, buckets, secret key, role ARNs on the service accounts),
   then `kubectl apply -k`.

## Not here yet

- The AI platform's own database and object store (its Kubernetes base is separate); search and the event bus the sizing document lists.
- Installing the cluster add-ons (Helm) and a pipeline that applies cells; both are the tenant control plane and release work.
- A warm standby in the recovery region (an optional add-on, not the default).
- Bedrock model ARNs: which models and which India geographic inference profile is still to be confirmed with AWS.
- Cost: nothing here has been priced or applied; run `terraform plan` in a sandbox account before the first real cell.

## Checks

CI runs `terraform fmt -check` and `terraform validate` for both examples (no cloud access needed). `plan` and `apply` have not been run
against a real account from this repository.
