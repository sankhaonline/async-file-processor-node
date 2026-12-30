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
  state_bucket_name       = "${var.project_name}-${data.aws_caller_identity.current.account_id}-${var.aws_region}-tfstate"
  shared_state_key        = "${var.project_name}/${var.environment}/shared/terraform.tfstate"
  processor_artifact_path = "${path.module}/../../../lambda/processor.zip"
  failure_artifact_path   = "${path.module}/../../../lambda/failure-handler.zip"
}

data "terraform_remote_state" "shared" {
  backend = "s3"

  config = {
    bucket = local.state_bucket_name
    key    = local.shared_state_key
    region = var.aws_region
  }
}

resource "aws_iam_role" "lambda_role" {
  name = "${var.project_name}-${var.environment}-processor-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Principal = {
        Service = "lambda.amazonaws.com"
      }
      Action = "sts:AssumeRole"
    }]
  })
}

resource "aws_cloudwatch_log_group" "processor_logs" {
  name              = "/aws/lambda/${var.project_name}-${var.environment}-processor"
  retention_in_days = 14
}

resource "aws_sqs_queue" "failure_handler_dlq" {
  name                      = "${var.project_name}-${var.environment}-failure-handler-dlq"
  message_retention_seconds = 1209600
}

resource "aws_sqs_queue" "lambda_dlq" {
  name                       = "${var.project_name}-${var.environment}-processor-failures"
  message_retention_seconds  = 1209600
  visibility_timeout_seconds = 180
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.failure_handler_dlq.arn
    maxReceiveCount     = 5
  })
}

resource "aws_iam_policy" "lambda_policy" {
  name = "${var.project_name}-${var.environment}-processor-policy"

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents"
        ]
        Resource = "${aws_cloudwatch_log_group.processor_logs.arn}:*"
      },
      {
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = "${data.terraform_remote_state.shared.outputs.uploads_bucket_arn}/*"
      },
      {
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:UpdateItem"
        ]
        Resource = data.terraform_remote_state.shared.outputs.jobs_table_arn
      },
      {
        Effect   = "Allow"
        Action   = ["sqs:SendMessage"]
        Resource = aws_sqs_queue.lambda_dlq.arn
      }
    ]
  })
}

resource "aws_iam_role_policy_attachment" "lambda_attach" {
  role       = aws_iam_role.lambda_role.name
  policy_arn = aws_iam_policy.lambda_policy.arn
}

resource "aws_lambda_function" "processor" {
  function_name                  = "${var.project_name}-${var.environment}-processor"
  filename                       = local.processor_artifact_path
  handler                        = "processor.handler"
  runtime                        = "nodejs24.x"
  timeout                        = 900
  memory_size                    = 2048
  reserved_concurrent_executions = var.processor_reserved_concurrency
  role                           = aws_iam_role.lambda_role.arn

  source_code_hash = filebase64sha256(local.processor_artifact_path)

  environment {
    variables = {
      JOBS_TABLE_NAME          = data.terraform_remote_state.shared.outputs.jobs_table_name
      MAX_FILE_SIZE_BYTES      = "1073741824"
      PROCESSING_LEASE_SECONDS = "960"
      MAXIMUM_RETRIES          = "2"
    }
  }

  depends_on = [aws_iam_role_policy_attachment.lambda_attach]
}

resource "aws_lambda_function_event_invoke_config" "processor" {
  function_name                = aws_lambda_function.processor.function_name
  maximum_retry_attempts       = 2
  maximum_event_age_in_seconds = 3600

  destination_config {
    on_failure {
      destination = aws_sqs_queue.lambda_dlq.arn
    }
  }
}

resource "aws_lambda_permission" "allow_s3" {
  statement_id   = "AllowExecutionFromS3"
  action         = "lambda:InvokeFunction"
  function_name  = aws_lambda_function.processor.function_name
  principal      = "s3.amazonaws.com"
  source_arn     = data.terraform_remote_state.shared.outputs.uploads_bucket_arn
  source_account = data.aws_caller_identity.current.account_id
}

resource "aws_s3_bucket_notification" "uploads" {
  bucket = data.terraform_remote_state.shared.outputs.uploads_bucket_name

  lambda_function {
    lambda_function_arn = aws_lambda_function.processor.arn
    events              = ["s3:ObjectCreated:*"]
  }

  depends_on = [
    aws_lambda_permission.allow_s3,
    aws_iam_role_policy_attachment.lambda_attach
  ]
}

resource "aws_iam_role" "dlq_processor_role" {
  name = "${var.project_name}-${var.environment}-dlq-processor-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Principal = {
        Service = "lambda.amazonaws.com"
      }
      Action = "sts:AssumeRole"
    }]
  })
}

resource "aws_cloudwatch_log_group" "dlq_processor_logs" {
  name              = "/aws/lambda/${var.project_name}-${var.environment}-dlq-processor"
  retention_in_days = 14
}

resource "aws_iam_policy" "dlq_processor_policy" {
  name = "${var.project_name}-${var.environment}-dlq-processor-policy"

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents"
        ]
        Resource = "${aws_cloudwatch_log_group.dlq_processor_logs.arn}:*"
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:UpdateItem"]
        Resource = data.terraform_remote_state.shared.outputs.jobs_table_arn
      },
      {
        Effect = "Allow"
        Action = [
          "sqs:ReceiveMessage",
          "sqs:DeleteMessage",
          "sqs:GetQueueAttributes",
          "sqs:ChangeMessageVisibility"
        ]
        Resource = aws_sqs_queue.lambda_dlq.arn
      }
    ]
  })
}

resource "aws_iam_role_policy_attachment" "dlq_processor_attach" {
  role       = aws_iam_role.dlq_processor_role.name
  policy_arn = aws_iam_policy.dlq_processor_policy.arn
}

resource "aws_lambda_function" "dlq_processor" {
  function_name    = "${var.project_name}-${var.environment}-dlq-processor"
  filename         = local.failure_artifact_path
  source_code_hash = filebase64sha256(local.failure_artifact_path)

  handler                        = "failure-handler.handler"
  runtime                        = "nodejs24.x"
  timeout                        = 30
  memory_size                    = 512
  reserved_concurrent_executions = var.failure_handler_reserved_concurrency
  role                           = aws_iam_role.dlq_processor_role.arn

  environment {
    variables = {
      JOBS_TABLE_NAME = data.terraform_remote_state.shared.outputs.jobs_table_name
    }
  }

  depends_on = [aws_iam_role_policy_attachment.dlq_processor_attach]
}

resource "aws_lambda_event_source_mapping" "dlq_processor" {
  event_source_arn = aws_sqs_queue.lambda_dlq.arn
  function_name    = aws_lambda_function.dlq_processor.arn
  batch_size       = 1
  enabled          = true
}

resource "aws_cloudwatch_metric_alarm" "processor_errors" {
  alarm_name          = "${var.project_name}-${var.environment}-processor-errors"
  alarm_description   = "Processor Lambda reported one or more errors."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  dimensions = {
    FunctionName = aws_lambda_function.processor.function_name
  }
}

resource "aws_cloudwatch_metric_alarm" "dlq_processor_errors" {
  alarm_name          = "${var.project_name}-${var.environment}-failure-handler-errors"
  alarm_description   = "Failure-handler Lambda reported one or more errors."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  dimensions = {
    FunctionName = aws_lambda_function.dlq_processor.function_name
  }
}

resource "aws_cloudwatch_metric_alarm" "processor_failure_queue" {
  alarm_name          = "${var.project_name}-${var.environment}-processor-failures-visible"
  alarm_description   = "Processor failure messages are waiting for the failure handler."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  dimensions = {
    QueueName = aws_sqs_queue.lambda_dlq.name
  }
}

resource "aws_cloudwatch_metric_alarm" "failure_handler_dlq" {
  alarm_name          = "${var.project_name}-${var.environment}-failure-handler-dlq-visible"
  alarm_description   = "Failure-handler messages exceeded retries and entered its dead-letter queue."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  dimensions = {
    QueueName = aws_sqs_queue.failure_handler_dlq.name
  }
}

resource "aws_cloudwatch_metric_alarm" "processor_failure_queue_age" {
  alarm_name          = "${var.project_name}-${var.environment}-processor-failure-queue-age"
  alarm_description   = "Processor failure messages have remained unprocessed for more than five minutes."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateAgeOfOldestMessage"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 1
  threshold           = 300
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  dimensions = {
    QueueName = aws_sqs_queue.lambda_dlq.name
  }
}

resource "aws_cloudwatch_metric_alarm" "processor_duration" {
  alarm_name          = "${var.project_name}-${var.environment}-processor-duration"
  alarm_description   = "Processor Lambda duration is approaching its 60-second timeout."
  namespace           = "AWS/Lambda"
  metric_name         = "Duration"
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 50000
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  dimensions = {
    FunctionName = aws_lambda_function.processor.function_name
  }
}

resource "aws_cloudwatch_metric_alarm" "processor_throttles" {
  alarm_name          = "${var.project_name}-${var.environment}-processor-throttles"
  alarm_description   = "Processor Lambda invocations are being throttled."
  namespace           = "AWS/Lambda"
  metric_name         = "Throttles"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  dimensions = {
    FunctionName = aws_lambda_function.processor.function_name
  }
}

resource "aws_cloudwatch_metric_alarm" "failure_handler_duration" {
  alarm_name          = "${var.project_name}-${var.environment}-failure-handler-duration"
  alarm_description   = "Failure-handler Lambda duration is approaching its 30-second timeout."
  namespace           = "AWS/Lambda"
  metric_name         = "Duration"
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 25000
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  dimensions = {
    FunctionName = aws_lambda_function.dlq_processor.function_name
  }
}

resource "aws_cloudwatch_metric_alarm" "failure_handler_throttles" {
  alarm_name          = "${var.project_name}-${var.environment}-failure-handler-throttles"
  alarm_description   = "Failure-handler Lambda invocations are being throttled."
  namespace           = "AWS/Lambda"
  metric_name         = "Throttles"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  dimensions = {
    FunctionName = aws_lambda_function.dlq_processor.function_name
  }
}

output "processor_lambda_name" {
  value = aws_lambda_function.processor.function_name
}

output "failure_handler_lambda_name" {
  value = aws_lambda_function.dlq_processor.function_name
}

output "processor_failure_queue_url" {
  value = aws_sqs_queue.lambda_dlq.url
}

output "failure_handler_dlq_url" {
  value = aws_sqs_queue.failure_handler_dlq.url
}
