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

variable "ui_origin" {
  type        = string
  description = "Browser origin allowed by the API and optional API Gateway."
  default     = "http://localhost:4200"

  validation {
    condition     = can(regex("^https?://[^/]+$", var.ui_origin))
    error_message = "ui_origin must be an HTTP(S) origin without a path or trailing slash."
  }
}

variable "ui_allowed_hosts" {
  type        = string
  description = "Comma-separated hostnames accepted by the Angular server, without schemes or paths."
  default     = "localhost,127.0.0.1"

  validation {
    condition     = alltrue([for host in split(",", var.ui_allowed_hosts) : can(regex("^[A-Za-z0-9.-]+$", trimspace(host)))])
    error_message = "ui_allowed_hosts must contain hostnames separated by commas, without schemes, paths, or ports."
  }
}

variable "api_origin" {
  type        = string
  description = "Optional public HTTPS API origin to proxy through API Gateway."
  default     = ""

  validation {
    condition     = var.api_origin == "" || can(regex("^https://[^/]+$", var.api_origin))
    error_message = "api_origin must be empty or an HTTPS origin without a path or trailing slash."
  }
}

variable "alb_logs_force_destroy" {
  type        = bool
  description = "Allow API stack destruction to permanently delete retained ALB access logs."
  default     = false
}

variable "ecr_force_delete" {
  type        = bool
  description = "Allow API stack destruction to permanently delete all ECR images."
  default     = false
}

variable "api_service_enabled" {
  type        = bool
  description = "Whether to deploy api-service on ECS Fargate behind the public ALB."
  default     = false
}

variable "ui_service_enabled" {
  type        = bool
  description = "Whether to deploy the Angular SSR UI on ECS Fargate using the API ALB."
  default     = false

  validation {
    condition     = !var.ui_service_enabled || var.api_service_enabled
    error_message = "ui_service_enabled requires api_service_enabled because the UI shares the API VPC and ALB."
  }
}

variable "api_image_tag" {
  type        = string
  description = "Immutable container image tag to deploy from the api-service ECR repository."
  default     = "dev-1"
}

variable "ui_image_tag" {
  type        = string
  description = "Immutable container image tag to deploy from the Angular UI ECR repository."
  default     = "dev-1"
}

variable "api_certificate_arn" {
  type        = string
  description = "ACM certificate ARN for the shared web ALB HTTPS listener."
  default     = ""
}

variable "api_vpc_cidr" {
  type        = string
  description = "CIDR block for the VPC hosting the ECS services."
  default     = "10.42.0.0/16"
}

variable "api_task_cpu" {
  type        = number
  description = "Fargate task CPU units for api-service."
  default     = 512
}

variable "api_task_memory" {
  type        = number
  description = "Fargate task memory in MiB for api-service."
  default     = 1024
}

variable "api_desired_count" {
  type        = number
  description = "Desired number of api-service Fargate tasks."
  default     = 1
}

variable "ui_task_cpu" {
  type        = number
  description = "Fargate task CPU units for the Angular UI."
  default     = 256
}

variable "ui_task_memory" {
  type        = number
  description = "Fargate task memory in MiB for the Angular UI."
  default     = 512
}

variable "ui_desired_count" {
  type        = number
  description = "Desired number of Angular UI Fargate tasks."
  default     = 1
}

variable "alarm_sns_topic_arn" {
  type        = string
  description = "Optional same-region SNS topic ARN for ECS and ALB CloudWatch alarms."
  default     = ""

  validation {
    condition     = var.alarm_sns_topic_arn == "" || can(regex("^arn:[^:]+:sns:${var.aws_region}:[0-9]{12}:.+$", var.alarm_sns_topic_arn))
    error_message = "alarm_sns_topic_arn must be empty or a same-region SNS topic ARN."
  }
}
