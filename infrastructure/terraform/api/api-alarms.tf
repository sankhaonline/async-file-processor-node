resource "aws_cloudwatch_metric_alarm" "alb_5xx" {
  count = var.api_service_enabled ? 1 : 0

  alarm_name          = "${var.project_name}-${var.environment}-alb-5xx"
  alarm_description   = "The public ALB returned one or more 5xx responses."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_ELB_5XX_Count"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  dimensions = {
    LoadBalancer = aws_lb.api[0].arn_suffix
  }
}

resource "aws_cloudwatch_metric_alarm" "api_target_5xx" {
  count = var.api_service_enabled ? 1 : 0

  alarm_name          = "${var.project_name}-${var.environment}-api-target-5xx"
  alarm_description   = "The API target returned one or more 5xx responses."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_Target_5XX_Count"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  dimensions = {
    LoadBalancer = aws_lb.api[0].arn_suffix
    TargetGroup  = aws_lb_target_group.api[0].arn_suffix
  }
}

resource "aws_cloudwatch_metric_alarm" "api_healthy_hosts" {
  count = var.api_service_enabled ? 1 : 0

  alarm_name          = "${var.project_name}-${var.environment}-api-healthy-hosts"
  alarm_description   = "The API target group has no healthy targets."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HealthyHostCount"
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 2
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  dimensions = {
    LoadBalancer = aws_lb.api[0].arn_suffix
    TargetGroup  = aws_lb_target_group.api[0].arn_suffix
  }
}

resource "aws_cloudwatch_metric_alarm" "api_cpu" {
  count = var.api_service_enabled ? 1 : 0

  alarm_name          = "${var.project_name}-${var.environment}-api-cpu"
  alarm_description   = "Average API ECS service CPU utilization exceeded 80% for ten minutes."
  namespace           = "AWS/ECS"
  metric_name         = "CPUUtilization"
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 2
  threshold           = 80
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  dimensions = {
    ClusterName = aws_ecs_cluster.api[0].name
    ServiceName = aws_ecs_service.api[0].name
  }
}

resource "aws_cloudwatch_metric_alarm" "api_memory" {
  count = var.api_service_enabled ? 1 : 0

  alarm_name          = "${var.project_name}-${var.environment}-api-memory"
  alarm_description   = "Average API ECS service memory utilization exceeded 80% for ten minutes."
  namespace           = "AWS/ECS"
  metric_name         = "MemoryUtilization"
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 2
  threshold           = 80
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  dimensions = {
    ClusterName = aws_ecs_cluster.api[0].name
    ServiceName = aws_ecs_service.api[0].name
  }
}

resource "aws_cloudwatch_metric_alarm" "ui_healthy_hosts" {
  count = var.ui_service_enabled ? 1 : 0

  alarm_name          = "${var.project_name}-${var.environment}-ui-healthy-hosts"
  alarm_description   = "The UI target group has no healthy targets."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HealthyHostCount"
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 2
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  dimensions = {
    LoadBalancer = aws_lb.api[0].arn_suffix
    TargetGroup  = aws_lb_target_group.ui[0].arn_suffix
  }
}

resource "aws_cloudwatch_metric_alarm" "ui_target_5xx" {
  count = var.ui_service_enabled ? 1 : 0

  alarm_name          = "${var.project_name}-${var.environment}-ui-target-5xx"
  alarm_description   = "The UI target returned one or more 5xx responses."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_Target_5XX_Count"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  dimensions = {
    LoadBalancer = aws_lb.api[0].arn_suffix
    TargetGroup  = aws_lb_target_group.ui[0].arn_suffix
  }
}

resource "aws_cloudwatch_metric_alarm" "ui_cpu" {
  count = var.ui_service_enabled ? 1 : 0

  alarm_name          = "${var.project_name}-${var.environment}-ui-cpu"
  alarm_description   = "Average UI ECS service CPU utilization exceeded 80% for ten minutes."
  namespace           = "AWS/ECS"
  metric_name         = "CPUUtilization"
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 2
  threshold           = 80
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  dimensions = {
    ClusterName = aws_ecs_cluster.api[0].name
    ServiceName = aws_ecs_service.ui[0].name
  }
}

resource "aws_cloudwatch_metric_alarm" "ui_memory" {
  count = var.ui_service_enabled ? 1 : 0

  alarm_name          = "${var.project_name}-${var.environment}-ui-memory"
  alarm_description   = "Average UI ECS service memory utilization exceeded 80% for ten minutes."
  namespace           = "AWS/ECS"
  metric_name         = "MemoryUtilization"
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 2
  threshold           = 80
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_sns_topic_arn == "" ? [] : [var.alarm_sns_topic_arn]

  dimensions = {
    ClusterName = aws_ecs_cluster.api[0].name
    ServiceName = aws_ecs_service.ui[0].name
  }
}
