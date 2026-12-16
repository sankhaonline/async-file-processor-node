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

variable "alarm_sns_topic_arn" {
  type        = string
  description = "Optional same-region SNS topic ARN for Lambda and SQS CloudWatch alarms."
  default     = ""

  validation {
    condition     = var.alarm_sns_topic_arn == "" || can(regex("^arn:[^:]+:sns:${var.aws_region}:[0-9]{12}:.+$", var.alarm_sns_topic_arn))
    error_message = "alarm_sns_topic_arn must be empty or a same-region SNS topic ARN."
  }
}

variable "processor_reserved_concurrency" {
  type        = number
  description = "Maximum concurrent processor executions; throttled S3 events are retried by Lambda."
  default     = 5

  validation {
    condition     = var.processor_reserved_concurrency >= 1 && floor(var.processor_reserved_concurrency) == var.processor_reserved_concurrency
    error_message = "processor_reserved_concurrency must be a positive whole number."
  }
}

variable "failure_handler_reserved_concurrency" {
  type        = number
  description = "Maximum concurrent failure-handler executions."
  default     = 2

  validation {
    condition     = var.failure_handler_reserved_concurrency >= 1 && floor(var.failure_handler_reserved_concurrency) == var.failure_handler_reserved_concurrency
    error_message = "failure_handler_reserved_concurrency must be a positive whole number."
  }
}
