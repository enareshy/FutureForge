# A cell in its own AWS account (the default for regulated customers): the module builds the network, the cluster, the database,
# the keys and the buckets there. The runner assumes a role in that account.
#
#   terraform init && terraform apply -var account_role_arn=arn:aws:iam::123456789012:role/helix-cell-admin

terraform {
  required_version = ">= 1.6.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.60"
    }
  }
  # State belongs in the cell's own account; configure the backend per environment, for example:
  # backend "s3" { bucket = "..." key = "cells/acme-prod/terraform.tfstate" region = "ap-south-1" dynamodb_table = "..." encrypt = true }
}

variable "account_role_arn" {
  description = "Role to assume in the customer's AWS account."
  type        = string
}

variable "cell_name" {
  type    = string
  default = "acme-prod"
}

variable "customer" {
  type    = string
  default = "Acme"
}

provider "aws" {
  region = "ap-south-1" # Mumbai

  assume_role {
    role_arn = var.account_role_arn
  }
}

provider "aws" {
  alias  = "dr"
  region = "ap-south-2" # Hyderabad

  assume_role {
    role_arn = var.account_role_arn
  }
}

module "cell" {
  source = "../../modules/cell"

  providers = {
    aws    = aws
    aws.dr = aws.dr
  }

  cell_name = var.cell_name
  kind      = "dedicated"
  placement = "dedicated-account"
  size      = "m"
  customer  = var.customer
}

output "profile_values" {
  value = module.cell.profile_values
}

output "database_admin_secret_arn" {
  value = module.cell.database_admin_secret_arn
}
