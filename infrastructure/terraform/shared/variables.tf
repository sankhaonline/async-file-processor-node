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

variable "uploads_cors_allowed_origins" {
  type        = list(string)
  description = "Browser origins allowed to PUT directly to presigned upload URLs."
  default     = ["http://localhost:4200"]

  validation {
    condition = alltrue([
      for origin in var.uploads_cors_allowed_origins :
      can(regex("^https?://[^/]+$", origin))
    ])
    error_message = "Each uploads_cors_allowed_origins value must be an HTTP(S) origin without a path or trailing slash."
  }
}
