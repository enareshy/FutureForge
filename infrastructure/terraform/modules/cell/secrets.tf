# The cell's application secret: a JSON object in Secrets Manager that the External Secrets Operator turns into the Kubernetes secret
# helix-secrets. Terraform creates the empty container only; the values (HELIX_AUTH_SECRET, FILE_SIGNING_SECRET, PGPASSWORD,
# BACKUP_PGPASSWORD, RESTORE_PGPASSWORD, BACKUP_ENCRYPTION_PASSPHRASE, AI_SYNC_SECRET) are set out of band, so they never sit in
# Terraform state.

resource "aws_secretsmanager_secret" "enterprise" {
  name                    = "helix/${var.cell_name}/enterprise"
  description             = "${local.name}: application secrets (the helix-secrets Kubernetes secret is built from this)"
  kms_key_id              = aws_kms_key.cell.arn
  recovery_window_in_days = 30
  tags                    = local.tags
}
