# AWS Terraform deployment

The Terraform configuration is split into independent roots. All roots use the same AWS account and region, but have separate S3 state keys:

| Root | Owns | Prerequisite |
|---|---|---|
| `bootstrap` | Encrypted, versioned S3 bucket for Terraform state | None; its one-time state remains local |
| `shared` | Environment-specific uploads bucket and jobs table | Bootstrap state bucket |
| `processor` | Node.js 24 processor Lambda, failure handler, SQS queues, IAM, notifications, alarms | Shared stack |
| `api` | API and Angular UI ECR repositories, optional ECS Fargate services, shared ALB/VPC, and API Gateway | Shared stack |

The processor is deployed as Node.js 24 Lambda functions. The API container and Angular SSR UI run as separate ECS Fargate services; the UI is not hosted from S3 or CloudFront.

The Java and Node repositories are alternative backends and use the same default `project_name`, environment names, resource names, bootstrap bucket name, and Terraform state keys. Do not initialize/apply both repositories with the defaults in the same AWS account and environment: they would manage the same remote state and resources. To deploy both side by side, set a distinct `project_name` consistently across every root in each repository so that state buckets, state keys, and resource names are isolated. Enable the account-wide budget in only one bootstrap root.

## Requirements and state bucket bootstrap

Use Terraform 1.10 or later. The S3 backend uses native lock files (`use_lockfile = true`). Terraform state contains infrastructure metadata and must not be committed or shared as a local file.

For deployment, install Node.js 24 and npm, Terraform 1.10 or later, Docker, and the AWS CLI. Configure AWS credentials for the target account. The deploying identity needs permission to create the selected resources and access the state bucket. Enabling either ECS service requires an ACM certificate in the deployment region; configure DNS to the ALB before exposing the application.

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

## Deploy the API and Angular UI

Initialize the API root. It creates environment-specific ECR repositories for both web applications; the ECS services, VPC, and ALB remain disabled until explicitly enabled:

```powershell
terraform -chdir=infrastructure\terraform\api init `
  -backend-config="bucket=$stateBucket" `
  -backend-config="key=$projectName/$environment/api/terraform.tfstate" `
  -backend-config="region=$region" `
  -backend-config="use_lockfile=true"
terraform -chdir=infrastructure\terraform\api plan -var-file=dev.tfvars
terraform -chdir=infrastructure\terraform\api apply -var-file=dev.tfvars
```

Build and push both images using the repository URLs from the API root. Build the API image from the Node backend project root and the UI image from the Angular repository root:

```powershell
$apiRepository = terraform -chdir=infrastructure\terraform\api output -raw api_ecr_repository_url
$uiRepository = terraform -chdir=infrastructure\terraform\api output -raw ui_ecr_repository_url
$accountId = aws sts get-caller-identity --query Account --output text
$apiImageTag = "dev-1"
$uiImageTag = "dev-1"
$apiSource = "D:\IdeaProjects\async-file-processor-node"
$uiSource = "D:\path\to\fileprocessor-ui"
aws ecr get-login-password --region $region | docker login --username AWS --password-stdin "$accountId.dkr.ecr.$region.amazonaws.com"
docker build -t "${apiRepository}:$apiImageTag" $apiSource
docker push "${apiRepository}:$apiImageTag"
docker build -t "${uiRepository}:$uiImageTag" $uiSource
docker push "${uiRepository}:$uiImageTag"
```

Then enable both ECS services and provide an ACM certificate ARN from the same region and the public UI origin. The UI service uses `API_URL=/`, so browser API calls remain on the same origin. The ALB sends `/files` and `/jobs` paths to the Node.js API; other paths go to the Angular SSR UI. ALB health checks reach the API target directly, while ALB rules return 404 for public `/actuator` paths in both API-only and API/UI modes. Swagger is disabled by the production container's `NODE_ENV=production` setting.

```powershell
terraform -chdir=infrastructure\terraform\api plan -var-file=dev.tfvars `
  -var="api_service_enabled=true" `
  -var="ui_service_enabled=true" `
  -var="api_image_tag=$apiImageTag" `
  -var="ui_image_tag=$uiImageTag" `
  -var="api_certificate_arn=arn:aws:acm:eu-central-1:123456789012:certificate/replace-me" `
  -var="ui_origin=https://ui.example.com" `
  -var="ui_allowed_hosts=ui.example.com"
terraform -chdir=infrastructure\terraform\api apply -var-file=dev.tfvars `
  -var="api_service_enabled=true" `
  -var="ui_service_enabled=true" `
  -var="api_image_tag=$apiImageTag" `
  -var="ui_image_tag=$uiImageTag" `
  -var="api_certificate_arn=arn:aws:acm:eu-central-1:123456789012:certificate/replace-me" `
  -var="ui_origin=https://ui.example.com" `
  -var="ui_allowed_hosts=ui.example.com"
```

Configure `ui.example.com` to resolve to the `api_alb_dns_name` output. This single ALB serves both services; the `ui_ecs_service_name` output identifies the UI service. The optional API Gateway can proxy to the same ALB origin and writes structured access logs to a 14-day CloudWatch log group; CloudWatch ingestion and storage charges apply when enabled. API Gateway throttling is not configured; set an appropriate rate and burst limit before enabling it for untrusted traffic. The ALB and NAT gateway incur ongoing charges.

The API root also creates five alarms when only the API is enabled, and four additional UI alarms when the UI is enabled: ALB/API/UI 5xx, target health, and ECS API/UI CPU and memory. Standard CloudWatch alarm charges may apply beyond the account's free allowance. To notify an existing same-region SNS topic, pass `-var=alarm_sns_topic_arn=<topic-arn>` to both API `plan` and `apply`. Without a topic, alarms remain visible in CloudWatch without notifications.

Both ECR repositories are created even while ECS is disabled. Image tags are immutable and scan-on-push is enabled. No lifecycle policy expires images automatically because ECS task definitions and rollback revisions may still reference older tags. Operators should delete images only after confirming they are no longer used and the rollback window has passed; retaining them increases ECR storage cost. `ui_service_enabled` requires `api_service_enabled` because both ECS services share the cluster, VPC, ALB, and listener. When enabled, each service defaults to one task and a single NAT gateway serves the private subnets. This is a cost-oriented default, not an AZ-resilient egress or autoscaling configuration; adjust capacity and networking for production availability and traffic requirements. ECS API/UI containers run as non-root with read-only root filesystems and a task-local ephemeral writable `/tmp` volume for temporary files. `ui_allowed_hosts` must contain every hostname accepted by the Angular server. ALB access logs are retained for 30 days. GitHub Actions performs build/test and dependency checks, gates fixable HIGH/CRITICAL image vulnerabilities, and logs a non-blocking scan that includes unfixed HIGH/CRITICAL findings. Workflow actions and Docker base images are pinned by digest, and Terraform syntax is validated; Terraform is not yet scanned with an IaC security policy tool. Add that after reviewing findings and defining exceptions for intentional public ingress/egress. Deployment promotion remains operator-run.

## Teardown and validation

The API root defaults to preserving retained ALB logs and ECR images (`alb_logs_force_destroy=false`, `ecr_force_delete=false`). To intentionally destroy the API stack while those objects remain, the following flags permanently delete all retained ALB logs and all images in both ECR repositories. Export anything needed for audit or rollback first.

```powershell
terraform -chdir=infrastructure\terraform\api destroy -var-file=dev.tfvars `
  -var="alb_logs_force_destroy=true" `
  -var="ecr_force_delete=true"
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
