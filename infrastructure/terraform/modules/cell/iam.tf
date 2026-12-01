# Identities for the workloads (IAM roles for service accounts). Each role is limited to one Kubernetes service account in this
# cell's cluster and to this cell's own bucket, key and secret; in a shared account every role also carries the permissions boundary.

locals {
  irsa = {
    files   = { namespace = var.namespace, service_account = "helix" }                          # API and worker: the files bucket
    backup  = { namespace = var.namespace, service_account = "helix-backup" }                   # backup and drill jobs: the backup buckets
    ai      = { namespace = var.ai_namespace, service_account = "ai-api" }                      # AI platform: Bedrock
    secrets = { namespace = "external-secrets", service_account = "external-secrets" }          # External Secrets Operator: this cell's secret
  }
}

data "aws_iam_policy_document" "irsa_trust" {
  for_each = local.irsa

  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [local.oidc_provider_arn]
    }
    condition {
      test     = "StringEquals"
      variable = "${local.oidc_issuer}:sub"
      values   = ["system:serviceaccount:${each.value.namespace}:${each.value.service_account}"]
    }
    condition {
      test     = "StringEquals"
      variable = "${local.oidc_issuer}:aud"
      values   = ["sts.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "irsa" {
  for_each             = local.irsa
  name                 = "${local.name}-${each.key}"
  assume_role_policy   = data.aws_iam_policy_document.irsa_trust[each.key].json
  permissions_boundary = var.permissions_boundary_arn != "" ? var.permissions_boundary_arn : null
  tags                 = local.tags
}

# ── files: read and write the files bucket ────────────────────────────────────────────────────────────────────────────────

data "aws_iam_policy_document" "files" {
  statement {
    actions   = ["s3:ListBucket", "s3:GetBucketLocation", "s3:ListBucketMultipartUploads"]
    resources = [aws_s3_bucket.primary["files"].arn]
  }
  statement {
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"]
    resources = ["${aws_s3_bucket.primary["files"].arn}/*"]
  }
  statement {
    actions   = ["kms:Decrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
    resources = [aws_kms_key.cell.arn]
  }
}

resource "aws_iam_role_policy" "files" {
  name   = "files-bucket"
  role   = aws_iam_role.irsa["files"].id
  policy = data.aws_iam_policy_document.files.json
}

# ── backup: write both backup buckets (cell region and recovery region), prune old backups ───────────────────────────────

data "aws_iam_policy_document" "backup" {
  statement {
    actions   = ["s3:ListBucket", "s3:GetBucketLocation"]
    resources = [aws_s3_bucket.primary["backups"].arn, aws_s3_bucket.dr["backups"].arn]
  }
  statement {
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.primary["backups"].arn}/*", "${aws_s3_bucket.dr["backups"].arn}/*"]
  }
  statement {
    actions   = ["kms:Decrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
    resources = [aws_kms_key.cell.arn, aws_kms_key.dr.arn]
  }
}

resource "aws_iam_role_policy" "backup" {
  name   = "backup-buckets"
  role   = aws_iam_role.irsa["backup"].id
  policy = data.aws_iam_policy_document.backup.json
}

# ── ai: invoke the models on Amazon Bedrock ───────────────────────────────────────────────────────────────────────────────

data "aws_iam_policy_document" "ai" {
  count = length(var.bedrock_model_arns) > 0 ? 1 : 0

  statement {
    actions   = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
    resources = var.bedrock_model_arns
  }
}

resource "aws_iam_role_policy" "ai" {
  count  = length(var.bedrock_model_arns) > 0 ? 1 : 0
  name   = "bedrock-invoke"
  role   = aws_iam_role.irsa["ai"].id
  policy = data.aws_iam_policy_document.ai[0].json
}

# ── secrets: the External Secrets Operator reads this cell's secret and nothing else ──────────────────────────────────────

data "aws_iam_policy_document" "secrets" {
  statement {
    actions   = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"]
    resources = [aws_secretsmanager_secret.enterprise.arn]
  }
  statement {
    actions   = ["kms:Decrypt", "kms:DescribeKey"]
    resources = [aws_kms_key.cell.arn]
  }
}

resource "aws_iam_role_policy" "secrets" {
  name   = "cell-secret"
  role   = aws_iam_role.irsa["secrets"].id
  policy = data.aws_iam_policy_document.secrets.json
}
