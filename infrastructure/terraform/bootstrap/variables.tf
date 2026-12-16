variable "aws_region" {
  type    = string
  default = "eu-central-1"
}

variable "project_name" {
  type    = string
  default = "async-file-processor"
}

variable "monthly_account_budget_enabled" {
  type        = bool
  description = "Create an optional account-wide monthly cost budget with email notifications."
  default     = false
}

variable "monthly_account_budget_limit_usd" {
  type        = number
  description = "Account-wide monthly cost threshold in USD. Required when the budget is enabled."
  default     = 0

  validation {
    condition     = !var.monthly_account_budget_enabled || var.monthly_account_budget_limit_usd > 0
    error_message = "Set monthly_account_budget_limit_usd to a positive amount when enabling the account budget."
  }
}

variable "monthly_account_budget_notification_email" {
  type        = string
  description = "Email address for account-wide monthly budget alerts. Required when the budget is enabled."
  default     = ""
  sensitive   = true

  validation {
    condition     = !var.monthly_account_budget_enabled || trimspace(var.monthly_account_budget_notification_email) != ""
    error_message = "Set monthly_account_budget_notification_email when enabling the account budget."
  }
}
