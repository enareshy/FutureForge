data "aws_caller_identity" "current" {}
data "aws_region" "current" {}
data "aws_region" "dr" {
  provider = aws.dr
}
data "aws_availability_zones" "available" {
  state = "available"
}

locals {
  name           = "helix-${var.cell_name}"
  create_cluster = var.placement == "dedicated-account"
  account_id     = data.aws_caller_identity.current.account_id
  region         = data.aws_region.current.name
  dr_region      = data.aws_region.dr.name
  azs            = slice(data.aws_availability_zones.available.names, 0, var.az_count)

  tags = merge(
    {
      "helix:cell"      = var.cell_name
      "helix:kind"      = var.kind
      "helix:placement" = var.placement
      "helix:customer"  = var.customer
      "managed-by"      = "terraform"
    },
    var.tags
  )

  # Starting points from docs/PLATFORM_SIZING_AND_ORCHESTRATION.md; the load test replaces them.
  presets = {
    shared = { db_class = "db.r6g.2xlarge", storage_gb = 2000, max_storage_gb = 6000, replica = true, nodes_min = 6, nodes_desired = 8, nodes_max = 24 }
    m      = { db_class = "db.r6g.xlarge", storage_gb = 500, max_storage_gb = 3000, replica = false, nodes_min = 3, nodes_desired = 3, nodes_max = 9 }
    l      = { db_class = "db.r6g.4xlarge", storage_gb = 1000, max_storage_gb = 6000, replica = true, nodes_min = 6, nodes_desired = 8, nodes_max = 24 }
  }
  preset           = local.presets[var.size]
  db_instance_type = var.db_instance_class != "" ? var.db_instance_class : local.preset.db_class
  db_storage_gb    = var.db_allocated_storage_gb > 0 ? var.db_allocated_storage_gb : local.preset.storage_gb

  # Where the cell's database, nodes and identity provider are: built here (dedicated-account) or given (shared-account).
  vpc_id              = try(module.vpc[0].vpc_id, var.existing_cluster.vpc_id)
  database_subnet_ids = try(module.vpc[0].database_subnets, var.existing_cluster.database_subnet_ids)
  node_sg_id          = try(module.eks[0].node_security_group_id, var.existing_cluster.node_security_group_id)
  oidc_provider_arn   = try(module.eks[0].oidc_provider_arn, var.existing_cluster.oidc_provider_arn)
  cluster_name        = try(module.eks[0].cluster_name, var.existing_cluster.name)
  oidc_issuer         = replace(local.oidc_provider_arn, "/^arn:[^:]+:iam::[0-9]+:oidc-provider\\//", "")
}

# The two placements need different inputs; stop early and say which one is missing.
resource "terraform_data" "placement_inputs" {
  lifecycle {
    precondition {
      condition     = local.create_cluster || var.existing_cluster != null
      error_message = "placement = shared-account needs existing_cluster (the cluster, OIDC provider, VPC subnets for the database and node security group the cell runs on)."
    }
    precondition {
      condition     = local.create_cluster || var.permissions_boundary_arn != ""
      error_message = "placement = shared-account needs permissions_boundary_arn: the cell's roles must be limited to the cell."
    }
  }
}
