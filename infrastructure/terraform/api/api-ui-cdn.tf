resource "aws_s3_bucket" "ui" {
  count         = var.ui_cdn_enabled ? 1 : 0
  bucket        = "${var.project_name}-${var.environment}-${data.aws_caller_identity.current.account_id}-${var.aws_region}-ui"
  force_destroy = var.ui_bucket_force_destroy

  tags = {
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_s3_bucket_public_access_block" "ui" {
  count  = var.ui_cdn_enabled ? 1 : 0
  bucket = aws_s3_bucket.ui[0].id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "ui" {
  count  = var.ui_cdn_enabled ? 1 : 0
  bucket = aws_s3_bucket.ui[0].id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "ui" {
  count  = var.ui_cdn_enabled ? 1 : 0
  bucket = aws_s3_bucket.ui[0].id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_cloudfront_origin_access_control" "ui" {
  count                             = var.ui_cdn_enabled ? 1 : 0
  name                              = "${var.project_name}-${var.environment}-ui"
  description                       = "Private access from the UI CloudFront distribution to S3."
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_cloudfront_cache_policy" "ui_assets" {
  count       = var.ui_cdn_enabled ? 1 : 0
  name        = "${var.project_name}-${var.environment}-ui-assets"
  comment     = "Respect S3 cache headers for the prerendered UI and immutable hashed assets."
  min_ttl     = 0
  default_ttl = 86400
  max_ttl     = 31536000

  parameters_in_cache_key_and_forwarded_to_origin {
    enable_accept_encoding_brotli = true
    enable_accept_encoding_gzip   = true

    cookies_config {
      cookie_behavior = "none"
    }

    headers_config {
      header_behavior = "none"
    }

    query_strings_config {
      query_string_behavior = "none"
    }
  }
}

resource "aws_cloudfront_response_headers_policy" "ui_security" {
  count   = var.ui_cdn_enabled ? 1 : 0
  name    = "${var.project_name}-${var.environment}-ui-security"
  comment = "Preserve the UI's baseline security response headers."

  security_headers_config {
    content_security_policy {
      content_security_policy = "frame-ancestors 'none';"
      override                = true
    }

    content_type_options {
      override = true
    }

    frame_options {
      frame_option = "DENY"
      override     = true
    }

    referrer_policy {
      referrer_policy = "no-referrer"
      override        = true
    }

    strict_transport_security {
      access_control_max_age_sec = 31536000
      include_subdomains         = false
      preload                    = false
      override                   = true
    }

    xss_protection {
      mode_block = false
      protection = false
      override   = true
    }
  }
}

resource "aws_cloudfront_distribution" "ui" {
  count               = var.ui_cdn_enabled ? 1 : 0
  enabled             = true
  comment             = "${var.project_name}-${var.environment} static UI and API edge routing"
  default_root_object = "index.html"
  aliases             = [local.ui_origin_host]
  price_class         = "PriceClass_100"
  http_version        = "http2and3"

  origin {
    domain_name              = aws_s3_bucket.ui[0].bucket_regional_domain_name
    origin_id                = "ui-s3"
    origin_access_control_id = aws_cloudfront_origin_access_control.ui[0].id

    s3_origin_config {
      origin_access_identity = ""
    }
  }

  origin {
    domain_name = var.api_origin_hostname
    origin_id   = "api-alb"

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  default_cache_behavior {
    target_origin_id           = "ui-s3"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD", "OPTIONS"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = aws_cloudfront_cache_policy.ui_assets[0].id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.ui_security[0].id
  }

  ordered_cache_behavior {
    path_pattern             = "/files*"
    target_origin_id         = "api-alb"
    viewer_protocol_policy   = "redirect-to-https"
    allowed_methods          = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods           = ["GET", "HEAD"]
    compress                 = true
    cache_policy_id          = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"
    origin_request_policy_id = "b689b0a8-53d0-40ab-baf2-68738e2966ac"
  }

  ordered_cache_behavior {
    path_pattern             = "/jobs*"
    target_origin_id         = "api-alb"
    viewer_protocol_policy   = "redirect-to-https"
    allowed_methods          = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods           = ["GET", "HEAD"]
    compress                 = true
    cache_policy_id          = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"
    origin_request_policy_id = "b689b0a8-53d0-40ab-baf2-68738e2966ac"
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = var.cloudfront_certificate_arn
    minimum_protocol_version = "TLSv1.2_2021"
    ssl_support_method       = "sni-only"
  }

  lifecycle {
    precondition {
      condition     = can(regex("^https://[A-Za-z0-9.-]+$", var.ui_origin))
      error_message = "When ui_cdn_enabled, ui_origin must be an HTTPS hostname without a port or path."
    }
    precondition {
      condition     = can(regex("^[A-Za-z0-9.-]+$", var.api_origin_hostname)) && var.api_origin_hostname != local.ui_origin_host
      error_message = "Set api_origin_hostname to a DNS hostname distinct from ui_origin; its DNS must point to the API ALB."
    }
    precondition {
      condition     = startswith(var.cloudfront_certificate_arn, "arn:aws:acm:us-east-1:")
      error_message = "cloudfront_certificate_arn must identify a certificate in us-east-1."
    }
  }

  tags = {
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_s3_bucket_policy" "ui" {
  count  = var.ui_cdn_enabled ? 1 : 0
  bucket = aws_s3_bucket.ui[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Principal = {
        Service = "cloudfront.amazonaws.com"
      }
      Action   = "s3:GetObject"
      Resource = "${aws_s3_bucket.ui[0].arn}/*"
      Condition = {
        StringEquals = {
          "AWS:SourceArn" = aws_cloudfront_distribution.ui[0].arn
        }
      }
    }]
  })

  depends_on = [aws_s3_bucket_public_access_block.ui]
}
