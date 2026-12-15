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

resource "aws_ecs_task_definition" "api" {
  count = var.api_service_enabled ? 1 : 0

  family                   = "${var.project_name}-${var.environment}-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.api_task_cpu
  memory                   = var.api_task_memory
  execution_role_arn       = aws_iam_role.api_execution_role[0].arn
  task_role_arn            = aws_iam_role.api_task_role[0].arn

  container_definitions = jsonencode([
    {
      name      = "api-service"
      image     = "${aws_ecr_repository.api.repository_url}:${var.api_image_tag}"
      essential = true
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

  container_definitions = jsonencode([
    {
      name      = "fileprocessor-ui"
      image     = "${aws_ecr_repository.ui.repository_url}:${var.ui_image_tag}"
      essential = true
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
