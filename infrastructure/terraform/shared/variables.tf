variable "aws_region" {
  type    = string
  default = "eu-central-1"
}

variable "project_name" {
  type    = string
  default = "async-file-processor"
}

variable "environment" {
  type    = string
  default = "dev"
}

variable "retention_days" {
  type        = number
  description = "Days to retain uploaded files and DynamoDB job/idempotency records."
  default     = 30

  validation {
    condition     = var.retention_days >= 1 && floor(var.retention_days) == var.retention_days
    error_message = "retention_days must be a positive whole number."
  }
}

variable "dynamodb_deletion_protection_enabled" {
  type        = bool
  description = "Protect the jobs table from accidental deletion; disable only for an intentional teardown."
  default     = true
}

variable "uploads_force_destroy" {
  type        = bool
  description = "Allow Terraform to permanently delete all current and noncurrent upload object versions."
  default     = false
}
