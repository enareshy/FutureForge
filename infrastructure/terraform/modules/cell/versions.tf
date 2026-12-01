terraform {
  required_version = ">= 1.6.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.60"
      # The default provider is the cell's primary region (Mumbai, ap-south-1); "dr" is the recovery region (Hyderabad, ap-south-2).
      configuration_aliases = [aws.dr]
    }
  }
}
