output "api_ecr_repository_url" {
  value = aws_ecr_repository.api.repository_url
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

output "ui_bucket_name" {
  value = var.ui_cdn_enabled ? aws_s3_bucket.ui[0].id : null
}

output "ui_cloudfront_domain_name" {
  value = var.ui_cdn_enabled ? aws_cloudfront_distribution.ui[0].domain_name : null
}

output "ui_cloudfront_distribution_id" {
  value = var.ui_cdn_enabled ? aws_cloudfront_distribution.ui[0].id : null
}

output "api_gateway_url" {
  value = var.api_origin == "" ? null : aws_apigatewayv2_api.upload_api[0].api_endpoint
}
