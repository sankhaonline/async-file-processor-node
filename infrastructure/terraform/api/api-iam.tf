resource "aws_iam_role" "api_execution_role" {
  count = var.api_service_enabled ? 1 : 0

  name = "${var.project_name}-${var.environment}-api-execution"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Principal = {
        Service = "ecs-tasks.amazonaws.com"
      }
      Action = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy_attachment" "api_execution_role" {
  count = var.api_service_enabled ? 1 : 0

  role       = aws_iam_role.api_execution_role[0].name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role" "api_task_role" {
  count = var.api_service_enabled ? 1 : 0

  name = "${var.project_name}-${var.environment}-api-task"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Principal = {
        Service = "ecs-tasks.amazonaws.com"
      }
      Action = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "api_task" {
  count = var.api_service_enabled ? 1 : 0

  name = "${var.project_name}-${var.environment}-api-access"
  role = aws_iam_role.api_task_role[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "s3:PutObject",
          "s3:AbortMultipartUpload",
          "s3:GetObject",
          "s3:DeleteObject",
          "s3:DeleteObjectVersion"
        ]
        Resource = "${data.terraform_remote_state.shared.outputs.uploads_bucket_arn}/*"
      },
      {
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = data.terraform_remote_state.shared.outputs.uploads_bucket_arn
      },
      {
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:TransactWriteItems"
        ]
        Resource = data.terraform_remote_state.shared.outputs.jobs_table_arn
      }
    ]
  })
}
