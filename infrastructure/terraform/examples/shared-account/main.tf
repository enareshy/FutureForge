# A cell inside a shared account, on a cluster that already exists: the module builds only what is the cell's own (database, bucket,
# key, secret, roles limited by a permissions boundary). Used for the shared SaaS cells and for customers who accept a shared account.
#
#   terraform init && terraform apply

terraform {
  required_version = ">= 1.6.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.60"
    }
  }
}

variable "cell_name" {
  type    = string
  default = "in-mum-01"
}

variable "existing_cluster" {
  description = "The shared cluster: name, OIDC provider ARN, VPC, database subnets and the nodes' security group."
  type = object({
    name                   = string
    oidc_provider_arn      = string
    vpc_id                 = string
    database_subnet_ids    = list(string)
    node_security_group_id = string
  })
}

variable "permissions_boundary_arn" {
  description = "Boundary that limits every role of the cell."
  type        = string
}

provider "aws" {
  region = "ap-south-1" # Mumbai
}

provider "aws" {
  alias  = "dr"
  region = "ap-south-2" # Hyderabad
}

module "cell" {
  source = "../../modules/cell"

  providers = {
    aws    = aws
    aws.dr = aws.dr
  }

  cell_name                = var.cell_name
  kind                     = "shared"
  placement                = "shared-account"
  size                     = "shared"
  existing_cluster         = var.existing_cluster
  permissions_boundary_arn = var.permissions_boundary_arn
}

output "profile_values" {
  value = module.cell.profile_values
}

output "database_admin_secret_arn" {
  value = module.cell.database_admin_secret_arn
}
