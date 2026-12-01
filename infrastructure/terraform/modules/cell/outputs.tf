output "cluster_name" {
  description = "The cluster the cell runs on (built, or the existing one)."
  value       = local.cluster_name
}

output "database_endpoint" {
  description = "Host name of the database (put it in PGHOST of the cell's profile)."
  value       = aws_db_instance.primary.address
}

output "database_admin_secret_arn" {
  description = "Secrets Manager secret holding the database administrator password (used once, to run ops/db/roles.sql)."
  value       = aws_db_instance.primary.master_user_secret[0].secret_arn
}

output "database_replica_endpoint" {
  description = "Host name of the read replica, or null when the size has none."
  value       = try(aws_db_instance.replica[0].address, null)
}

output "files_bucket" {
  description = "FILE_STORAGE_BUCKET."
  value       = aws_s3_bucket.primary["files"].bucket
}

output "backup_destination" {
  description = "BACKUP_DESTINATION."
  value       = "s3://${aws_s3_bucket.primary["backups"].bucket}/helix"
}

output "backup_copy_destination" {
  description = "BACKUP_COPY_DESTINATION (the recovery region)."
  value       = "s3://${aws_s3_bucket.dr["backups"].bucket}/helix"
}

output "secret_name" {
  description = "The key of the ExternalSecret (helix-secrets) in the cell's overlay."
  value       = aws_secretsmanager_secret.enterprise.name
}

output "role_arns" {
  description = "Role ARNs for the Kubernetes service accounts: files (helix), backup (helix-backup), ai (ai-api), secrets (external-secrets)."
  value       = { for k, r in aws_iam_role.irsa : k => r.arn }
}

output "kms_key_arn" {
  description = "The cell's encryption key."
  value       = aws_kms_key.cell.arn
}

output "regions" {
  description = "Primary and recovery regions."
  value       = { primary = local.region, recovery = local.dr_region }
}

# What goes where in deploy/kubernetes/enterprise/overlays/<profile>/, so nothing is copied by hand.
output "profile_values" {
  description = "Values for the cell's Kubernetes overlay."
  value = {
    PGHOST                  = aws_db_instance.primary.address
    AWS_REGION              = local.region
    FILE_STORAGE_BUCKET     = aws_s3_bucket.primary["files"].bucket
    BACKUP_DESTINATION      = "s3://${aws_s3_bucket.primary["backups"].bucket}/helix"
    BACKUP_COPY_DESTINATION = "s3://${aws_s3_bucket.dr["backups"].bucket}/helix"
    BACKUP_COPY_S3_REGION   = local.dr_region
    external_secret_key     = aws_secretsmanager_secret.enterprise.name
    service_account_roles   = { for k, r in aws_iam_role.irsa : k => r.arn }
  }
}
