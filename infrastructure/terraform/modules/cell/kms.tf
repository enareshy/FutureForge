# One key per cell for everything that is encrypted at rest (database, buckets, secrets, cluster secrets), and one in the recovery
# region for the replicated and copied data. Rotation on; a long deletion window so a mistaken delete can be undone.

resource "aws_kms_key" "cell" {
  description             = "${local.name}: database, files, backups, secrets"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  tags                    = local.tags
}

resource "aws_kms_alias" "cell" {
  name          = "alias/${local.name}"
  target_key_id = aws_kms_key.cell.key_id
}

resource "aws_kms_key" "dr" {
  provider                = aws.dr
  description             = "${local.name}: recovery copies of files and backups"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  tags                    = local.tags
}

resource "aws_kms_alias" "dr" {
  provider      = aws.dr
  name          = "alias/${local.name}-dr"
  target_key_id = aws_kms_key.dr.key_id
}
