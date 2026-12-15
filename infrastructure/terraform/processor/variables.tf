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
