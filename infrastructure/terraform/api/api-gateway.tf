resource "aws_apigatewayv2_api" "upload_api" {
  count         = var.api_origin == "" ? 0 : 1
  name          = "${var.project_name}-${var.environment}-api"
  protocol_type = "HTTP"

  cors_configuration {
    allow_origins = [var.ui_origin]
    allow_methods = ["GET", "POST", "OPTIONS"]
    allow_headers = [
      "content-type",
      "x-idempotency-key",
      "x-correlation-id"
    ]
    expose_headers = ["x-correlation-id"]
  }
}

resource "aws_apigatewayv2_integration" "api_service" {
  count                  = var.api_origin == "" ? 0 : 1
  api_id                 = aws_apigatewayv2_api.upload_api[0].id
  integration_type       = "HTTP_PROXY"
  integration_method     = "ANY"
  integration_uri        = trimsuffix(var.api_origin, "/")
  payload_format_version = "1.0"
  request_parameters = {
    "overwrite:path" = "$request.path"
  }
}

resource "aws_apigatewayv2_route" "api_service" {
  count     = var.api_origin == "" ? 0 : 1
  api_id    = aws_apigatewayv2_api.upload_api[0].id
  route_key = "$default"
  target    = "integrations/${aws_apigatewayv2_integration.api_service[0].id}"
}

resource "aws_apigatewayv2_stage" "api_service" {
  count       = var.api_origin == "" ? 0 : 1
  api_id      = aws_apigatewayv2_api.upload_api[0].id
  name        = "$default"
  auto_deploy = true
}
