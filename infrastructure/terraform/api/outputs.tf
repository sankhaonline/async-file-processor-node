output "api_ecr_repository_url" {
  value = aws_ecr_repository.api.repository_url
}

output "ui_ecr_repository_url" {
  value = aws_ecr_repository.ui.repository_url
}

output "api_alb_dns_name" {
  value = var.api_service_enabled ? aws_lb.api[0].dns_name : null
}

output "api_alb_zone_id" {
  value = var.api_service_enabled ? aws_lb.api[0].zone_id : null
}

output "api_ecs_cluster_name" {
  value = var.api_service_enabled ? aws_ecs_cluster.api[0].name : null
}

output "api_ecs_service_name" {
  value = var.api_service_enabled ? aws_ecs_service.api[0].name : null
}

output "ui_ecs_service_name" {
  value = var.ui_service_enabled ? aws_ecs_service.ui[0].name : null
}

output "api_gateway_url" {
  value = var.api_origin == "" ? null : aws_apigatewayv2_api.upload_api[0].api_endpoint
}
