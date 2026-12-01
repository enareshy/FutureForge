variable "cell_name" {
  description = "Short unique name of the cell, used in resource names and tags (for example in-mum-01 or acme-prod)."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,24}[a-z0-9]$", var.cell_name))
    error_message = "cell_name must be 4 to 26 lower-case letters, digits or hyphens, starting with a letter."
  }
}

variable "kind" {
  description = "shared: many customers in one cell. dedicated: one customer (the same software, a cell of its own)."
  type        = string
  default     = "shared"

  validation {
    condition     = contains(["shared", "dedicated"], var.kind)
    error_message = "kind must be shared or dedicated."
  }
}

variable "placement" {
  description = <<-EOT
    Where the cell lives.
    dedicated-account: its own AWS account. The module builds the network, the Kubernetes cluster, the database, the keys and the
    buckets there. Configure both providers to assume a role in that account.
    shared-account: a cell inside an account that already has a cluster. The module builds only what is the cell's own (database,
    bucket, key, secret, IAM roles limited by a permissions boundary) and uses var.existing_cluster; the Kubernetes side is its own
    namespace with network policies.
  EOT
  type        = string

  validation {
    condition     = contains(["dedicated-account", "shared-account"], var.placement)
    error_message = "placement must be dedicated-account or shared-account."
  }
}

variable "customer" {
  description = "Customer the cell belongs to (dedicated cells); empty for a shared cell. Used in tags only."
  type        = string
  default     = ""
}

variable "size" {
  description = "Sizing preset for the database and the nodes: shared (about 1,500 concurrent users), m, l. Starting points to be corrected by the load test."
  type        = string
  default     = "shared"

  validation {
    condition     = contains(["shared", "m", "l"], var.size)
    error_message = "size must be shared, m or l."
  }
}

variable "namespace" {
  description = "Kubernetes namespace of the enterprise side (matches the kustomize profile)."
  type        = string
  default     = "helix"
}

variable "ai_namespace" {
  description = "Kubernetes namespace of the AI platform."
  type        = string
  default     = "enterprise-ai"
}

# ── network and cluster (dedicated-account) ───────────────────────────────────────────────────────────────────────────────

variable "vpc_cidr" {
  description = "CIDR of the cell's network (dedicated-account only)."
  type        = string
  default     = "10.40.0.0/16"
}

variable "az_count" {
  description = "Number of availability zones to spread over (dedicated-account only). Three for the 99.9% target."
  type        = number
  default     = 3

  validation {
    condition     = var.az_count >= 2 && var.az_count <= 3
    error_message = "az_count must be 2 or 3."
  }
}

variable "single_nat_gateway" {
  description = "One NAT gateway instead of one per zone: cheaper, and a zone failure then cuts outbound access. Leave false for production."
  type        = bool
  default     = false
}

variable "kubernetes_version" {
  description = "Kubernetes version of the cluster (dedicated-account only)."
  type        = string
  default     = "1.31"
}

variable "node_instance_types" {
  description = "Instance types of the managed node group (dedicated-account only)."
  type        = list(string)
  default     = ["m6i.xlarge"]
}

variable "cluster_admin_role_arns" {
  description = "IAM roles that administer the cluster (dedicated-account only), in addition to the role that creates it."
  type        = list(string)
  default     = []
}

variable "cluster_endpoint_public_access" {
  description = "Whether the Kubernetes API is reachable from the internet. Leave false and reach it through a VPN or bastion."
  type        = bool
  default     = false
}

variable "cluster_endpoint_public_access_cidrs" {
  description = "Source ranges allowed to the public Kubernetes API when it is enabled."
  type        = list(string)
  default     = []
}

variable "existing_cluster" {
  description = "The cluster a shared-account cell runs on: name, OIDC provider ARN, VPC, subnets for the database, and the nodes' security group."
  type = object({
    name                   = string
    oidc_provider_arn      = string
    vpc_id                 = string
    database_subnet_ids    = list(string)
    node_security_group_id = string
  })
  default = null
}

variable "permissions_boundary_arn" {
  description = "IAM permissions boundary applied to every role the module creates (required for shared-account cells)."
  type        = string
  default     = ""
}

# ── data ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

variable "db_instance_class" {
  description = "Override of the database instance class chosen by size."
  type        = string
  default     = ""
}

variable "db_allocated_storage_gb" {
  description = "Override of the initial database storage (GB) chosen by size."
  type        = number
  default     = 0
}

variable "db_backup_retention_days" {
  description = "Days of continuous backup kept by RDS (point-in-time recovery window)."
  type        = number
  default     = 14
}

variable "deletion_protection" {
  description = "Protects the database from deletion. Turn off only to tear a cell down on purpose."
  type        = bool
  default     = true
}

variable "bedrock_model_arns" {
  description = <<-EOT
    ARNs the AI platform may invoke on Amazon Bedrock: the inference profile and the foundation models behind it, in both Indian
    regions. Left empty the AI role gets no Bedrock access. Which models and which India geographic inference profile to use is an open
    fact to confirm with AWS before the first deployment; nothing here assumes one.
  EOT
  type        = list(string)
  default     = []
}

variable "tags" {
  description = "Tags added to every resource."
  type        = map(string)
  default     = {}
}
