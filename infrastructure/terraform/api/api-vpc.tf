data "aws_availability_zones" "available" {
  state = "available"
}

locals {
  api_availability_zones = slice(data.aws_availability_zones.available.names, 0, 2)

  api_public_subnet_cidrs = {
    for index, zone in local.api_availability_zones :
    zone => cidrsubnet(var.api_vpc_cidr, 8, index)
  }

  api_private_subnet_cidrs = {
    for index, zone in local.api_availability_zones :
    zone => cidrsubnet(var.api_vpc_cidr, 8, index + 10)
  }
}

resource "aws_vpc" "api" {
  count = var.api_service_enabled ? 1 : 0

  cidr_block           = var.api_vpc_cidr
  enable_dns_hostnames = true
  enable_dns_support   = true

  tags = {
    Name        = "${var.project_name}-${var.environment}-api"
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_internet_gateway" "api" {
  count = var.api_service_enabled ? 1 : 0

  vpc_id = aws_vpc.api[0].id

  tags = {
    Name        = "${var.project_name}-${var.environment}-api"
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_subnet" "api_public" {
  for_each = var.api_service_enabled ? local.api_public_subnet_cidrs : {}

  vpc_id                  = aws_vpc.api[0].id
  cidr_block              = each.value
  availability_zone       = each.key
  map_public_ip_on_launch = false

  tags = {
    Name        = "${var.project_name}-${var.environment}-api-public-${each.key}"
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_subnet" "api_private" {
  for_each = var.api_service_enabled ? local.api_private_subnet_cidrs : {}

  vpc_id                  = aws_vpc.api[0].id
  cidr_block              = each.value
  availability_zone       = each.key
  map_public_ip_on_launch = false

  tags = {
    Name        = "${var.project_name}-${var.environment}-api-private-${each.key}"
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_route_table" "api_public" {
  count = var.api_service_enabled ? 1 : 0

  vpc_id = aws_vpc.api[0].id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.api[0].id
  }

  tags = {
    Name        = "${var.project_name}-${var.environment}-api-public"
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_route_table_association" "api_public" {
  for_each = var.api_service_enabled ? aws_subnet.api_public : {}

  subnet_id      = each.value.id
  route_table_id = aws_route_table.api_public[0].id
}

resource "aws_eip" "api_nat" {
  count = var.api_service_enabled ? 1 : 0

  domain = "vpc"

  tags = {
    Name        = "${var.project_name}-${var.environment}-api-nat"
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_nat_gateway" "api" {
  count = var.api_service_enabled ? 1 : 0

  allocation_id = aws_eip.api_nat[0].id
  subnet_id     = aws_subnet.api_public[local.api_availability_zones[0]].id

  depends_on = [aws_internet_gateway.api]

  tags = {
    Name        = "${var.project_name}-${var.environment}-api"
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_route_table" "api_private" {
  count = var.api_service_enabled ? 1 : 0

  vpc_id = aws_vpc.api[0].id

  route {
    cidr_block     = "0.0.0.0/0"
    nat_gateway_id = aws_nat_gateway.api[0].id
  }

  tags = {
    Name        = "${var.project_name}-${var.environment}-api-private"
    Project     = var.project_name
    Environment = var.environment
  }
}

resource "aws_route_table_association" "api_private" {
  for_each = var.api_service_enabled ? aws_subnet.api_private : {}

  subnet_id      = each.value.id
  route_table_id = aws_route_table.api_private[0].id
}
