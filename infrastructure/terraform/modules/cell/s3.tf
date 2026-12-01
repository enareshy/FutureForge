# Object storage. Two buckets in the cell's region and the same two in the recovery region:
#   files    the application's documents and drawings; replicated to the recovery region by S3 itself
#   backups  database backups; the backup job writes to both regions itself (BACKUP_DESTINATION and BACKUP_COPY_DESTINATION)
# Everything is private, encrypted with the cell's key, versioned, and refuses plain HTTP.

locals {
  bucket_kinds = toset(["files", "backups"])
  # Bucket names are global; the account id keeps them unique and tells which account owns them.
  bucket_names    = { for k in local.bucket_kinds : k => "${local.name}-${k}-${local.account_id}" }
  bucket_names_dr = { for k in local.bucket_kinds : k => "${local.name}-${k}-${local.account_id}-dr" }
  # Backups are pruned by the backup tool (14 days, at least 3); old versions left behind by its deletes go after a week.
  noncurrent_days = { files = 90, backups = 7 }
}

# ── primary region ────────────────────────────────────────────────────────────────────────────────────────────────────────

resource "aws_s3_bucket" "primary" {
  for_each = local.bucket_kinds
  bucket   = local.bucket_names[each.key]
  tags     = merge(local.tags, { "helix:data" = each.key })
}

resource "aws_s3_bucket_public_access_block" "primary" {
  for_each                = local.bucket_kinds
  bucket                  = aws_s3_bucket.primary[each.key].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "primary" {
  for_each = local.bucket_kinds
  bucket   = aws_s3_bucket.primary[each.key].id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_versioning" "primary" {
  for_each = local.bucket_kinds
  bucket   = aws_s3_bucket.primary[each.key].id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "primary" {
  for_each = local.bucket_kinds
  bucket   = aws_s3_bucket.primary[each.key].id
  rule {
    bucket_key_enabled = true
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.cell.arn
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "primary" {
  for_each   = local.bucket_kinds
  bucket     = aws_s3_bucket.primary[each.key].id
  depends_on = [aws_s3_bucket_versioning.primary]

  rule {
    id     = "versions-and-uploads"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = local.noncurrent_days[each.key]
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

data "aws_iam_policy_document" "tls_only_primary" {
  for_each = local.bucket_kinds
  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.primary[each.key].arn, "${aws_s3_bucket.primary[each.key].arn}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "primary" {
  for_each   = local.bucket_kinds
  bucket     = aws_s3_bucket.primary[each.key].id
  policy     = data.aws_iam_policy_document.tls_only_primary[each.key].json
  depends_on = [aws_s3_bucket_public_access_block.primary]
}

# ── recovery region ───────────────────────────────────────────────────────────────────────────────────────────────────────

resource "aws_s3_bucket" "dr" {
  provider = aws.dr
  for_each = local.bucket_kinds
  bucket   = local.bucket_names_dr[each.key]
  tags     = merge(local.tags, { "helix:data" = each.key, "helix:role" = "recovery-copy" })
}

resource "aws_s3_bucket_public_access_block" "dr" {
  provider                = aws.dr
  for_each                = local.bucket_kinds
  bucket                  = aws_s3_bucket.dr[each.key].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "dr" {
  provider = aws.dr
  for_each = local.bucket_kinds
  bucket   = aws_s3_bucket.dr[each.key].id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_versioning" "dr" {
  provider = aws.dr
  for_each = local.bucket_kinds
  bucket   = aws_s3_bucket.dr[each.key].id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "dr" {
  provider = aws.dr
  for_each = local.bucket_kinds
  bucket   = aws_s3_bucket.dr[each.key].id
  rule {
    bucket_key_enabled = true
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.dr.arn
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "dr" {
  provider   = aws.dr
  for_each   = local.bucket_kinds
  bucket     = aws_s3_bucket.dr[each.key].id
  depends_on = [aws_s3_bucket_versioning.dr]

  rule {
    id     = "versions-and-uploads"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = local.noncurrent_days[each.key]
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

data "aws_iam_policy_document" "tls_only_dr" {
  for_each = local.bucket_kinds
  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.dr[each.key].arn, "${aws_s3_bucket.dr[each.key].arn}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "dr" {
  provider   = aws.dr
  for_each   = local.bucket_kinds
  bucket     = aws_s3_bucket.dr[each.key].id
  policy     = data.aws_iam_policy_document.tls_only_dr[each.key].json
  depends_on = [aws_s3_bucket_public_access_block.dr]
}

# ── replication of the files bucket to the recovery region ────────────────────────────────────────────────────────────────

data "aws_iam_policy_document" "replication_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["s3.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "replication" {
  statement {
    actions   = ["s3:GetReplicationConfiguration", "s3:ListBucket"]
    resources = [aws_s3_bucket.primary["files"].arn]
  }
  statement {
    actions   = ["s3:GetObjectVersionForReplication", "s3:GetObjectVersionAcl", "s3:GetObjectVersionTagging"]
    resources = ["${aws_s3_bucket.primary["files"].arn}/*"]
  }
  statement {
    actions   = ["s3:ReplicateObject", "s3:ReplicateDelete", "s3:ReplicateTags"]
    resources = ["${aws_s3_bucket.dr["files"].arn}/*"]
  }
  statement {
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.cell.arn]
  }
  statement {
    actions   = ["kms:Encrypt", "kms:GenerateDataKey"]
    resources = [aws_kms_key.dr.arn]
  }
}

resource "aws_iam_role" "replication" {
  name                 = "${local.name}-s3-replication"
  assume_role_policy   = data.aws_iam_policy_document.replication_trust.json
  permissions_boundary = var.permissions_boundary_arn != "" ? var.permissions_boundary_arn : null
  tags                 = local.tags
}

resource "aws_iam_role_policy" "replication" {
  name   = "replicate-files"
  role   = aws_iam_role.replication.id
  policy = data.aws_iam_policy_document.replication.json
}

resource "aws_s3_bucket_replication_configuration" "files" {
  bucket = aws_s3_bucket.primary["files"].id
  role   = aws_iam_role.replication.arn

  depends_on = [aws_s3_bucket_versioning.primary, aws_s3_bucket_versioning.dr]

  rule {
    id     = "to-recovery-region"
    status = "Enabled"
    filter {}

    delete_marker_replication {
      status = "Enabled"
    }

    source_selection_criteria {
      sse_kms_encrypted_objects {
        status = "Enabled"
      }
    }

    destination {
      bucket        = aws_s3_bucket.dr["files"].arn
      storage_class = "STANDARD"
      encryption_configuration {
        replica_kms_key_id = aws_kms_key.dr.arn
      }
    }
  }
}
