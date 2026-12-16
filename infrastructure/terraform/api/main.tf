terraform {
  required_version = ">= 1.10"

  backend "s3" {}

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  region = var.aws_region
}

data "aws_caller_identity" "current" {}

locals {
  state_bucket_name = "${var.project_name}-${data.aws_caller_identity.current.account_id}-${var.aws_region}-tfstate"
  shared_state_key  = "${var.project_name}/${var.environment}/shared/terraform.tfstate"
  ui_origin_host    = split(":", replace(replace(var.ui_origin, "https://", ""), "http://", ""))[0]
}

data "terraform_remote_state" "shared" {
  backend = "s3"

  config = {
    bucket = local.state_bucket_name
    key    = local.shared_state_key
    region = var.aws_region
  }
}
