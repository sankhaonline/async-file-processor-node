resource "aws_ecs_cluster" "api" {
  count = var.api_service_enabled ? 1 : 0

  name = "${var.project_name}-${var.environment}-api"

  tags = {
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_cloudwatch_log_group" "api" {
  count = var.api_service_enabled ? 1 : 0

  name              = "/ecs/${var.project_name}-${var.environment}-api"
  retention_in_days = 14

  tags = {
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_cloudwatch_log_group" "ui" {
  count = var.ui_service_enabled ? 1 : 0

  name              = "/ecs/${var.project_name}-${var.environment}-ui"
  retention_in_days = 14

  tags = {
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_s3_bucket" "alb_logs" {
  count         = var.api_service_enabled ? 1 : 0
  bucket        = "${var.project_name}-${var.environment}-${data.aws_caller_identity.current.account_id}-alb-logs"
  force_destroy = var.alb_logs_force_destroy

  tags = {
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_s3_bucket_public_access_block" "alb_logs" {
  count  = var.api_service_enabled ? 1 : 0
  bucket = aws_s3_bucket.alb_logs[0].id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "alb_logs" {
  count  = var.api_service_enabled ? 1 : 0
  bucket = aws_s3_bucket.alb_logs[0].id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "alb_logs" {
  count  = var.api_service_enabled ? 1 : 0
  bucket = aws_s3_bucket.alb_logs[0].id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "alb_logs" {
  count  = var.api_service_enabled ? 1 : 0
  bucket = aws_s3_bucket.alb_logs[0].id

  rule {
    id     = "expire-alb-access-logs"
    status = "Enabled"

    filter {}

    expiration {
      days = 30
    }
  }
}

resource "aws_s3_bucket_policy" "alb_logs" {
  count  = var.api_service_enabled ? 1 : 0
  bucket = aws_s3_bucket.alb_logs[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Service = "logdelivery.elasticloadbalancing.amazonaws.com"
        }
        Action   = ["s3:GetBucketAcl"]
        Resource = aws_s3_bucket.alb_logs[0].arn
        Condition = {
          StringEquals = {
            "aws:SourceAccount" = data.aws_caller_identity.current.account_id
          }
        }
      },
      {
        Effect = "Allow"
        Principal = {
          Service = "logdelivery.elasticloadbalancing.amazonaws.com"
        }
        Action   = ["s3:PutObject"]
        Resource = "${aws_s3_bucket.alb_logs[0].arn}/alb/AWSLogs/${data.aws_caller_identity.current.account_id}/*"
        Condition = {
          StringEquals = {
            "aws:SourceAccount" = data.aws_caller_identity.current.account_id
          }
        }
      },
      {
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource = [
          aws_s3_bucket.alb_logs[0].arn,
          "${aws_s3_bucket.alb_logs[0].arn}/*"
        ]
        Condition = {
          Bool = {
            "aws:SecureTransport" = "false"
          }
        }
      }
    ]
  })

  depends_on = [
    aws_s3_bucket_public_access_block.alb_logs,
    aws_s3_bucket_ownership_controls.alb_logs
  ]
}

resource "aws_security_group" "api_alb" {
  count = var.api_service_enabled ? 1 : 0

  name        = "${var.project_name}-${var.environment}-api-alb"
  description = "Public HTTP and HTTPS access to the web application load balancer"
  vpc_id      = aws_vpc.api[0].id

  ingress {
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  ingress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = {
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_security_group" "api_task" {
  count = var.api_service_enabled ? 1 : 0

  name        = "${var.project_name}-${var.environment}-api-task"
  description = "Allow API traffic only from the load balancer"
  vpc_id      = aws_vpc.api[0].id

  ingress {
    from_port       = 8080
    to_port         = 8080
    protocol        = "tcp"
    security_groups = [aws_security_group.api_alb[0].id]
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = {
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_security_group" "ui_task" {
  count = var.ui_service_enabled ? 1 : 0

  name        = "${var.project_name}-${var.environment}-ui-task"
  description = "Allow UI traffic only from the application load balancer"
  vpc_id      = aws_vpc.api[0].id

  ingress {
    from_port       = 4000
    to_port         = 4000
    protocol        = "tcp"
    security_groups = [aws_security_group.api_alb[0].id]
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = {
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_lb" "api" {
  count = var.api_service_enabled ? 1 : 0

  name               = "${var.project_name}-${var.environment}-api"
  internal           = false
  load_balancer_type = "application"
  security_groups    = [aws_security_group.api_alb[0].id]
  subnets            = [for zone in local.api_availability_zones : aws_subnet.api_public[zone].id]

  access_logs {
    bucket  = aws_s3_bucket.alb_logs[0].id
    prefix  = "alb"
    enabled = true
  }

  depends_on = [aws_s3_bucket_policy.alb_logs]

  tags = {
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_lb_target_group" "api" {
  count = var.api_service_enabled ? 1 : 0

  name        = "${var.project_name}-${var.environment}-api"
  port        = 8080
  protocol    = "HTTP"
  target_type = "ip"
  vpc_id      = aws_vpc.api[0].id

  health_check {
    enabled             = true
    path                = "/actuator/health"
    matcher             = "200"
    interval            = 30
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }

  tags = {
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_lb_target_group" "ui" {
  count = var.ui_service_enabled ? 1 : 0

  name        = "${var.project_name}-${var.environment}-ui"
  port        = 4000
  protocol    = "HTTP"
  target_type = "ip"
  vpc_id      = aws_vpc.api[0].id

  health_check {
    enabled             = true
    path                = "/healthz"
    matcher             = "200"
    interval            = 30
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }

  tags = {
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_lb_listener" "api_http" {
  count = var.api_service_enabled ? 1 : 0

  load_balancer_arn = aws_lb.api[0].arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type = "redirect"

    redirect {
      port        = "443"
      protocol    = "HTTPS"
      status_code = "HTTP_301"
    }
  }
}

resource "aws_lb_listener" "api_https" {
  count = var.api_service_enabled ? 1 : 0

  load_balancer_arn = aws_lb.api[0].arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.api_certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = var.ui_service_enabled ? aws_lb_target_group.ui[0].arn : aws_lb_target_group.api[0].arn
  }

  lifecycle {
    precondition {
      condition     = var.api_certificate_arn != ""
      error_message = "Set api_certificate_arn to an ACM certificate in this AWS region before enabling api_service."
    }
    precondition {
      condition     = startswith(var.api_certificate_arn, "arn:aws:acm:${var.aws_region}:")
      error_message = "api_certificate_arn must refer to an ACM certificate in var.aws_region."
    }
  }
}

resource "aws_lb_listener_rule" "api" {
  count = var.ui_service_enabled ? 1 : 0

  listener_arn = aws_lb_listener.api_https[0].arn
  priority     = 100

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api[0].arn
  }

  condition {
    path_pattern {
      values = [
        "/files*",
        "/jobs*"
      ]
    }
  }
}

resource "aws_lb_listener_rule" "management_endpoints" {
  count = var.api_service_enabled ? 1 : 0

  listener_arn = aws_lb_listener.api_https[0].arn
  priority     = 50

  action {
    type = "fixed-response"

    fixed_response {
      content_type = "text/plain"
      message_body = "Not Found"
      status_code  = "404"
    }
  }

  condition {
    path_pattern {
      values = ["/actuator", "/actuator/*"]
    }
  }
}

resource "aws_ecs_task_definition" "api" {
  count = var.api_service_enabled ? 1 : 0

  family                   = "${var.project_name}-${var.environment}-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.api_task_cpu
  memory                   = var.api_task_memory
  execution_role_arn       = aws_iam_role.api_execution_role[0].arn
  task_role_arn            = aws_iam_role.api_task_role[0].arn

  volume {
    name = "scratch"
  }

  container_definitions = jsonencode([
    {
      name                   = "api-service"
      image                  = "${aws_ecr_repository.api.repository_url}:${var.api_image_tag}"
      essential              = true
      readonlyRootFilesystem = true
      mountPoints = [
        {
          sourceVolume  = "scratch"
          containerPath = "/tmp"
          readOnly      = false
        }
      ]
      portMappings = [
        {
          containerPort = 8080
          protocol      = "tcp"
        }
      ]
      environment = [
        {
          name  = "APP_S3_BUCKET"
          value = data.terraform_remote_state.shared.outputs.uploads_bucket_name
        },
        {
          name  = "APP_DYNAMODB_TABLE_NAME"
          value = data.terraform_remote_state.shared.outputs.jobs_table_name
        },
        {
          name  = "AWS_REGION"
          value = var.aws_region
        },
        {
          name  = "APP_CORS_ALLOWED_ORIGIN"
          value = var.ui_origin
        },
        {
          name  = "APP_RETENTION_DAYS"
          value = tostring(data.terraform_remote_state.shared.outputs.retention_days)
        }
      ]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.api[0].name
          awslogs-region        = var.aws_region
          awslogs-stream-prefix = "api"
        }
      }

    }
  ])
}

resource "aws_ecs_service" "api" {
  count = var.api_service_enabled ? 1 : 0

  name                               = "${var.project_name}-${var.environment}-api"
  cluster                            = aws_ecs_cluster.api[0].arn
  task_definition                    = aws_ecs_task_definition.api[0].arn
  desired_count                      = var.api_desired_count
  launch_type                        = "FARGATE"
  platform_version                   = "LATEST"
  health_check_grace_period_seconds  = 90
  deployment_minimum_healthy_percent = 50
  deployment_maximum_percent         = 200

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = [for zone in local.api_availability_zones : aws_subnet.api_private[zone].id]
    security_groups  = [aws_security_group.api_task[0].id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.api[0].arn
    container_name   = "api-service"
    container_port   = 8080
  }

  depends_on = [
    aws_iam_role_policy_attachment.api_execution_role,
    aws_iam_role_policy.api_task,
    aws_lb_listener.api_https
  ]

  tags = {
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_ecs_task_definition" "ui" {
  count = var.ui_service_enabled ? 1 : 0

  family                   = "${var.project_name}-${var.environment}-ui"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.ui_task_cpu
  memory                   = var.ui_task_memory
  execution_role_arn       = aws_iam_role.api_execution_role[0].arn

  volume {
    name = "scratch"
  }

  container_definitions = jsonencode([
    {
      name                   = "fileprocessor-ui"
      image                  = "${aws_ecr_repository.ui.repository_url}:${var.ui_image_tag}"
      essential              = true
      readonlyRootFilesystem = true
      mountPoints = [
        {
          sourceVolume  = "scratch"
          containerPath = "/tmp"
          readOnly      = false
        }
      ]
      portMappings = [
        {
          containerPort = 4000
          protocol      = "tcp"
        }
      ]
      environment = [
        {
          name  = "API_URL"
          value = "/"
        },
        {
          name  = "PORT"
          value = "4000"
        },
        {
          name  = "NG_ALLOWED_HOSTS"
          value = var.ui_allowed_hosts
        }
      ]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.ui[0].name
          awslogs-region        = var.aws_region
          awslogs-stream-prefix = "ui"
        }
      }
    }
  ])

  lifecycle {
    precondition {
      condition     = contains([for host in split(",", var.ui_allowed_hosts) : trimspace(host)], local.ui_origin_host)
      error_message = "ui_allowed_hosts must include the hostname from ui_origin."
    }
  }
}

resource "aws_ecs_service" "ui" {
  count = var.ui_service_enabled ? 1 : 0

  name                               = "${var.project_name}-${var.environment}-ui"
  cluster                            = aws_ecs_cluster.api[0].arn
  task_definition                    = aws_ecs_task_definition.ui[0].arn
  desired_count                      = var.ui_desired_count
  launch_type                        = "FARGATE"
  platform_version                   = "LATEST"
  health_check_grace_period_seconds  = 90
  deployment_minimum_healthy_percent = 50
  deployment_maximum_percent         = 200

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = [for zone in local.api_availability_zones : aws_subnet.api_private[zone].id]
    security_groups  = [aws_security_group.ui_task[0].id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.ui[0].arn
    container_name   = "fileprocessor-ui"
    container_port   = 4000
  }

  depends_on = [
    aws_iam_role_policy_attachment.api_execution_role,
    aws_lb_listener.api_https
  ]

  tags = {
    Project     = var.project_name
    Environment = var.environment
  }
}
