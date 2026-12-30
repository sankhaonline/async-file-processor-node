# AWS Terraform deployment

The Terraform configuration is split into independent roots. All roots use the same AWS account and region, but have separate S3 state keys:

| Root | Owns | Prerequisite |
|---|---|---|
| `bootstrap` | Encrypted, versioned S3 bucket for Terraform state | None; its one-time state remains local |
| `shared` | Environment-specific uploads bucket and jobs table | Bootstrap state bucket |
| `processor` | Node.js 24 processor Lambda, failure handler, SQS queues, IAM, notifications, alarms | Shared stack |
| `api` | API ECR repository, optional API ECS service and ALB/VPC, optional static UI S3/CloudFront distribution, and API Gateway | Shared stack |

The processor is deployed as Node.js 24 Lambda functions. The NestJS API runs on ECS Fargate; the prerendered Angular UI is served from a private S3 bucket through CloudFront.

The Java and Node repositories are alternative backends and use the same default `project_name`, environment names, resource names, bootstrap bucket name, and Terraform state keys. Do not initialize/apply both repositories with the defaults in the same AWS account and environment: they would manage the same remote state and resources. To deploy both side by side, set a distinct `project_name` consistently across every root in each repository so that state buckets, state keys, and resource names are isolated. Enable the account-wide budget in only one bootstrap root.

## Requirements and state bucket bootstrap

Use Terraform 1.10 or later. The S3 backend uses native lock files (`use_lockfile = true`). Terraform state contains infrastructure metadata and must not be committed or shared as a local file.

For deployment, install Node.js 24 and npm, Terraform 1.10 or later, Docker, and the AWS CLI. Configure AWS credentials for the target account. The deploying identity needs permission to create the selected resources and access the state bucket. The API ALB requires a regional ACM certificate for its API-origin hostname. CloudFront requires a separate ACM certificate for the UI hostname in `us-east-1`.

The bootstrap root creates a bucket named `async-file-processor-<AWS account ID>-<region>-tfstate`, with versioning, AES-256 encryption, public access blocked, TLS-only access, and deletion protection. The bucket name is derived from the caller account and region to avoid a fixed globally shared name.

The application roots use new state keys and environment-qualified resource names. If resources have already been applied from the former single-root configuration, do not apply these roots as-is: migrate/import the existing state and reconcile the changed names first. A fresh deployment can follow the steps below.

The deploying AWS identity needs permission to create the stack's resources and to access the state bucket: list the bucket and get, put, and delete the state and `.tflock` objects. The processor/API identities also need read access to the shared stack state object.

Run the bootstrap once from the backend repository root:

```powershell
terraform -chdir=infrastructure\terraform\bootstrap init
terraform -chdir=infrastructure\terraform\bootstrap plan -var-file=dev.tfvars
terraform -chdir=infrastructure\terraform\bootstrap apply -var-file=dev.tfvars
$stateBucket = terraform -chdir=infrastructure\terraform\bootstrap output -raw state_bucket_name
```

The bootstrap root itself uses local state because it creates the remote state bucket. Keep its `terraform.tfstate` secure and backed up. Do not destroy the state bucket while any application stack uses it.

### Optional account-wide AWS Budget

The bootstrap root can create an account-wide monthly cost budget. It is disabled by default because its limit and notification address are account-owner choices. Enable it from only one of the Java or Node backend repositories; the budget covers all account spend, not just this application.

Set the limit and alert address in the current PowerShell session before planning and applying bootstrap:

```powershell
$env:TF_VAR_monthly_account_budget_enabled = "true"
$env:TF_VAR_monthly_account_budget_limit_usd = "10"
$env:TF_VAR_monthly_account_budget_notification_email = "you@example.com"
terraform -chdir=infrastructure\terraform\bootstrap plan -var-file=dev.tfvars
terraform -chdir=infrastructure\terraform\bootstrap apply -var-file=dev.tfvars
Remove-Item Env:TF_VAR_monthly_account_budget_enabled
Remove-Item Env:TF_VAR_monthly_account_budget_limit_usd
Remove-Item Env:TF_VAR_monthly_account_budget_notification_email
```

Replace the example limit and address with account-owner values. Notifications are sent at 80% and 100% actual spend and at 100% forecasted spend. AWS Budgets notifications do not cap or stop charges. The notification address is stored in Terraform state; protect the bootstrap state file and do not commit it.

## Deploy shared storage

```powershell
$projectName = "async-file-processor"
$environment = "dev"
$region = "eu-central-1"

terraform -chdir=infrastructure\terraform\shared init `
  -backend-config="bucket=$stateBucket" `
  -backend-config="key=$projectName/$environment/shared/terraform.tfstate" `
  -backend-config="region=$region" `
  -backend-config="use_lockfile=true"
terraform -chdir=infrastructure\terraform\shared plan -var-file=dev.tfvars
terraform -chdir=infrastructure\terraform\shared apply -var-file=dev.tfvars
```

The shared stack outputs the uploads bucket name/ARN and jobs table name/ARN. The processor and API roots read these outputs from the shared stack's remote state. Use the same `projectName`, `environment`, AWS account, and region in each stack.
It also outputs the configured retention period. Uploaded objects and DynamoDB job/idempotency items expire after 30 days by default; noncurrent S3 versions expire after seven days. Apply the shared root first so the API receives the same retention setting.
The uploads bucket CORS policy permits browser `PUT` requests from
`uploads_cors_allowed_origins` and exposes `ETag`, which clients need after
uploading each presigned part. Set that list to the deployed UI origin in each
environment; the default only allows `http://localhost:4200`.

## Deploy the processor Lambda

Build the Lambda bundles and zip artifacts from the Node backend project root:

```powershell
npm run build:lambdas
New-Item -ItemType Directory -Force .\lambda | Out-Null
Compress-Archive -Path .\dist\lambda\processor.js -DestinationPath .\lambda\processor.zip -Force
Compress-Archive -Path .\dist\lambda\failure-handler.js -DestinationPath .\lambda\failure-handler.zip -Force
```

Initialize and apply the processor root with its own remote state key:

```powershell
terraform -chdir=infrastructure\terraform\processor init `
  -backend-config="bucket=$stateBucket" `
  -backend-config="key=$projectName/$environment/processor/terraform.tfstate" `
  -backend-config="region=$region" `
  -backend-config="use_lockfile=true"
terraform -chdir=infrastructure\terraform\processor plan -var-file=dev.tfvars
terraform -chdir=infrastructure\terraform\processor apply -var-file=dev.tfvars
```

This root deploys the S3-triggered Node.js 24 worker, its IAM permissions and logs, retry configuration, SQS failure destination, and the SQS-triggered failure handler. A second SQS queue receives messages that the failure handler cannot process after five receives. Alarms cover errors, duration, throttles, queue visibility, and failure-queue age.

The processor defaults to five reserved concurrent executions and the failure handler to two. These caps limit burst resource use but can throttle work; increase them only after measuring throughput and checking account concurrency.

Alarms are visible in CloudWatch by default. To send alarm notifications, pass an existing same-region SNS topic ARN to both processor `plan` and `apply`:

```powershell
$alarmOptions = @(
  "-var-file=dev.tfvars",
  "-var=alarm_sns_topic_arn=arn:aws:sns:eu-central-1:123456789012:operations-alerts"
)
terraform -chdir=infrastructure\terraform\processor plan @alarmOptions
terraform -chdir=infrastructure\terraform\processor apply @alarmOptions
```

## Deploy the API and static Angular UI

Initialize the API root. It creates the API ECR repository; the ECS service, VPC, ALB, S3 UI bucket, and CloudFront distribution remain disabled until explicitly enabled:

```powershell
terraform -chdir=infrastructure\terraform\api init `
  -backend-config="bucket=$stateBucket" `
  -backend-config="key=$projectName/$environment/api/terraform.tfstate" `
  -backend-config="region=$region" `
  -backend-config="use_lockfile=true"
terraform -chdir=infrastructure\terraform\api plan -var-file=dev.tfvars
terraform -chdir=infrastructure\terraform\api apply -var-file=dev.tfvars
```

Build and push only the API image:

```powershell
$apiRepository = terraform -chdir=infrastructure\terraform\api output -raw api_ecr_repository_url
$accountId = aws sts get-caller-identity --query Account --output text
$apiImageTag = "dev-1"
$apiSource = "D:\IdeaProjects\async-file-processor-node"
aws ecr get-login-password --region $region | docker login --username AWS --password-stdin "$accountId.dkr.ecr.$region.amazonaws.com"
docker build -t "${apiRepository}:$apiImageTag" $apiSource
docker push "${apiRepository}:$apiImageTag"
```

Enable the API service first with a regional ACM certificate covering `api-origin.example.com`. After apply, create a DNS alias/CNAME from that hostname to the ALB output and wait for it to resolve before enabling CloudFront:

Set `auth_provider`, `auth_issuer`, and the matching token validation values.
The following OIDC example uses a Keycloak-compatible issuer and API audience:

```powershell
terraform -chdir=infrastructure\terraform\api plan -var-file=dev.tfvars `
  -var="api_service_enabled=true" `
  -var="auth_provider=oidc" `
  -var="auth_issuer=https://identity.example.com/realms/fileprocessor" `
  -var="auth_audience=fileprocessor-api" `
  -var="api_image_tag=$apiImageTag" `
  -var="api_certificate_arn=arn:aws:acm:eu-central-1:123456789012:certificate/replace-me" `
  -var="api_origin_hostname=api-origin.example.com"
terraform -chdir=infrastructure\terraform\api apply -var-file=dev.tfvars `
  -var="api_service_enabled=true" `
  -var="auth_provider=oidc" `
  -var="auth_issuer=https://identity.example.com/realms/fileprocessor" `
  -var="auth_audience=fileprocessor-api" `
  -var="api_image_tag=$apiImageTag" `
  -var="api_certificate_arn=arn:aws:acm:eu-central-1:123456789012:certificate/replace-me" `
  -var="api_origin_hostname=api-origin.example.com"
```

After the API ALB is reachable through `api-origin.example.com`, enable the CDN with the CloudFront certificate in `us-east-1` covering `ui.example.com`. The regional ACM certificate attached to the ALB must cover `api_origin_hostname`.

```powershell
$apiCertificateArn = "arn:aws:acm:eu-central-1:123456789012:certificate/api-origin"
$cloudfrontCertificateArn = "arn:aws:acm:us-east-1:123456789012:certificate/ui"
$apiOriginHostname = "api-origin.example.com"
$uiOrigin = "https://ui.example.com"
terraform -chdir=infrastructure\terraform\api plan -var-file=dev.tfvars `
  -var="api_service_enabled=true" `
  -var="auth_provider=oidc" `
  -var="auth_issuer=https://identity.example.com/realms/fileprocessor" `
  -var="auth_audience=fileprocessor-api" `
  -var="ui_cdn_enabled=true" `
  -var="api_image_tag=$apiImageTag" `
  -var="api_certificate_arn=$apiCertificateArn" `
  -var="api_origin_hostname=$apiOriginHostname" `
  -var="cloudfront_certificate_arn=$cloudfrontCertificateArn" `
  -var="ui_origin=$uiOrigin"
terraform -chdir=infrastructure\terraform\api apply -var-file=dev.tfvars `
  -var="api_service_enabled=true" `
  -var="auth_provider=oidc" `
  -var="auth_issuer=https://identity.example.com/realms/fileprocessor" `
  -var="auth_audience=fileprocessor-api" `
  -var="ui_cdn_enabled=true" `
  -var="api_image_tag=$apiImageTag" `
  -var="api_certificate_arn=$apiCertificateArn" `
  -var="api_origin_hostname=$apiOriginHostname" `
  -var="cloudfront_certificate_arn=$cloudfrontCertificateArn" `
  -var="ui_origin=$uiOrigin"

$uiSource = "D:\IdeaProjects\fileprocessor-ui"
# Replace public\runtime-config.json in this checkout with the deployed OIDC
# issuer, browser client, callback URI, and backend="node" before building.
npm --prefix $uiSource ci
npm --prefix $uiSource run build
$uiBucket = terraform -chdir=infrastructure\terraform\api output -raw ui_bucket_name
$distributionId = terraform -chdir=infrastructure\terraform\api output -raw ui_cloudfront_distribution_id
aws s3 sync "$uiSource\dist\fileprocessor-ui\browser" "s3://$uiBucket" `
  --delete --cache-control "public,max-age=3600"
aws s3 cp "$uiSource\dist\fileprocessor-ui\browser" "s3://$uiBucket" --recursive `
  --exclude "*" --include "*.js" --include "*.css" `
  --cache-control "public,max-age=31536000,immutable"
aws s3 cp "$uiSource\dist\fileprocessor-ui\browser\index.html" "s3://$uiBucket/index.html" `
  --cache-control "no-cache,no-store,must-revalidate" --content-type "text/html"
aws cloudfront create-invalidation --distribution-id $distributionId --paths "/*"
```

The `api-origin.example.com` DNS record must resolve to `api_alb_dns_name` before enabling the CDN. After apply, point the `ui.example.com` DNS record to the `ui_cloudfront_domain_name` output. CloudFront forwards `/files` and `/jobs` to the API over HTTPS; the ALB's default action targets NestJS and its management paths remain blocked. CloudFront must allow its full HTTP method set to pass upload POST requests; the API implements only its declared upload and job-status routes. Browser API calls are same-origin. A CloudFront response-headers policy preserves the UI's frame, content-type, referrer, CSP, and HSTS protections.

The API ECR repository uses immutable tags and scan-on-push; images are not expired automatically because ECS task definitions may reference old tags. The UI bucket is private and grants CloudFront read access through Origin Access Control. Deploy UI builds with hashed JavaScript/CSS assets cached as immutable, other static files cached for an hour, and `index.html` revalidated; invalidate CloudFront after each upload. The UI bucket refuses destructive teardown when it contains assets unless `ui_bucket_force_destroy=true` is explicitly supplied. ALB access logs are retained for 30 days. GitHub Actions performs build/test and dependency checks, gates fixable HIGH/CRITICAL API image vulnerabilities, and logs a non-blocking scan that includes unfixed HIGH/CRITICAL findings. Terraform syntax is validated; Terraform is not yet scanned with an IaC security policy tool. Deployment promotion remains operator-run.

## Teardown and validation

The API root defaults to preserving retained ALB logs, API ECR images, and UI S3 assets (`alb_logs_force_destroy=false`, `ecr_force_delete=false`, `ui_bucket_force_destroy=false`). To intentionally destroy the API stack while those objects remain, the following flags permanently delete retained ALB logs, API images, and UI assets. Export anything needed for audit or rollback first.

```powershell
terraform -chdir=infrastructure\terraform\api destroy -var-file=dev.tfvars `
  -var="alb_logs_force_destroy=true" `
  -var="ecr_force_delete=true" `
  -var="ui_bucket_force_destroy=true"
```

The uploads bucket is versioned and defaults to `uploads_force_destroy=false`. For an intentional teardown, after destroying `api` and `processor`, disable DynamoDB deletion protection, then destroy the shared root. Passing `uploads_force_destroy=true` permanently deletes all current and noncurrent object versions and delete markers; otherwise the bucket must be emptied before Terraform can remove it.

```powershell
terraform -chdir=infrastructure\terraform\shared apply -var-file=dev.tfvars `
  -var="dynamodb_deletion_protection_enabled=false"
terraform -chdir=infrastructure\terraform\shared destroy -var-file=dev.tfvars `
  -var="dynamodb_deletion_protection_enabled=false" `
  -var="uploads_force_destroy=true"
```

Destroy in reverse dependency order: `api`, `processor`, then `shared`. Do not destroy the bootstrap state bucket until all state has been backed up and is no longer needed. Deletion protection on the state bucket is intentional. The single NAT gateway and broad ECS task egress are cost-oriented; restricting egress requires VPC endpoints or another controlled egress design with additional cost.

GitHub Actions runs Terraform formatting and validation for each root after building the Node.js packages. For local syntax checks that do not require AWS credentials or remote state:

```powershell
terraform -chdir=infrastructure\terraform fmt -check -recursive
terraform -chdir=infrastructure\terraform\bootstrap init -backend=false
terraform -chdir=infrastructure\terraform\bootstrap validate
terraform -chdir=infrastructure\terraform\shared init -backend=false
terraform -chdir=infrastructure\terraform\shared validate
terraform -chdir=infrastructure\terraform\processor init -backend=false
terraform -chdir=infrastructure\terraform\processor validate
terraform -chdir=infrastructure\terraform\api init -backend=false
terraform -chdir=infrastructure\terraform\api validate
```

Terraform `validate` checks syntax and provider schemas; it does not apply resources or verify AWS runtime behavior. The API container build and Lambda package/tests also require their respective local toolchains. Run an AWS smoke test after applying in a configured account.
