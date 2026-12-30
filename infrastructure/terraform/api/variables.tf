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
  description = "HTTPS browser origin served by CloudFront and allowed by the API."
  default     = "http://localhost:4200"

  validation {
    condition     = can(regex("^https?://[^/]+$", var.ui_origin))
    error_message = "ui_origin must be an HTTP(S) origin without a path or trailing slash."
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
  description = "Allow API stack destruction to permanently delete the API ECR repository and its images."
  default     = false
}

variable "api_service_enabled" {
  type        = bool
  description = "Whether to deploy api-service on ECS Fargate behind the public ALB."
  default     = false
}

variable "auth_provider" {
  type        = string
  description = "Token validation mode: oidc for Keycloak-compatible providers, or cognito."
  default     = "oidc"

  validation {
    condition     = contains(["oidc", "cognito"], var.auth_provider)
    error_message = "auth_provider must be oidc or cognito."
  }
}

variable "auth_issuer" {
  type        = string
  description = "HTTPS token issuer URL without a trailing slash."
  default     = ""
}

variable "auth_audience" {
  type        = string
  description = "Required API audience for OIDC access tokens."
  default     = ""
}

variable "auth_client_id" {
  type        = string
  description = "Cognito app client ID."
  default     = ""
}

variable "auth_required_scope" {
  type        = string
  description = "Required Cognito resource-server scope."
  default     = ""
}

variable "ui_cdn_enabled" {
  type        = bool
  description = "Whether to host the prerendered Angular UI in private S3 behind CloudFront."
  default     = false

  validation {
    condition     = !var.ui_cdn_enabled || var.api_service_enabled
    error_message = "ui_cdn_enabled requires api_service_enabled for same-origin API routing."
  }
}

variable "api_image_tag" {
  type        = string
  description = "Immutable container image tag to deploy from the api-service ECR repository."
  default     = "dev-1"
}

variable "api_certificate_arn" {
  type        = string
  description = "Regional ACM certificate for the HTTPS API ALB origin hostname."
  default     = ""
}

variable "api_origin_hostname" {
  type        = string
  description = "DNS hostname pointing to the API ALB and covered by api_certificate_arn; required for the UI CDN."
  default     = ""
}

variable "cloudfront_certificate_arn" {
  type        = string
  description = "ACM certificate ARN in us-east-1 for the CloudFront UI hostname."
  default     = ""
}

variable "ui_bucket_force_destroy" {
  type        = bool
  description = "Allow API stack destruction to permanently delete static UI assets from S3."
  default     = false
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

variable "multipart_upload_session_seconds" {
  type        = number
  description = "Lifetime of a server-tracked S3 multipart upload session."
  default     = 86400

  validation {
    condition     = var.multipart_upload_session_seconds >= 900 && floor(var.multipart_upload_session_seconds) == var.multipart_upload_session_seconds
    error_message = "multipart_upload_session_seconds must be a whole number of at least 900."
  }
}

variable "api_desired_count" {
  type        = number
  description = "Desired number of api-service Fargate tasks."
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
