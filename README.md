# Async File Processor - Node.js Backend

TypeScript/NestJS rewrite of the Java backend. The existing Java implementation remains unchanged in the sibling [`async-file-processor-java`](../async-file-processor-java) project and is the behavior reference.

## Architecture

![Node.js architecture diagram](docs/node-architecture.drawio.png)

The [draw.io diagram](docs/node-architecture.drawio) is the editable source of truth.
The old [Graphviz file](docs/architecture.dot) is a historical snapshot and is
not kept in sync. The [detailed architecture notes](.github/modernize/assessment/engines/facts/architecture-diagram.md) include the component inventory and technology summary.
See [design_decision.md](design_decision.md) for the rationale, alternatives,
packaging, and deployment trade-offs behind the implemented design.

After editing the diagram, export the PNG in draw.io with **File > Export as >
PNG**, or use the draw.io desktop CLI from the project root:

```powershell
& 'C:\path\to\draw.io.exe' --export --format png --border 15 --scale 1.25 --output docs\node-architecture.drawio.png docs\node-architecture.drawio
```

CloudFront serves the prerendered UI from a private S3 bucket and routes `/files` and `/jobs` requests to the API ALB. No UI server is deployed.
S3 event delivery can begin before the upload response; the browser polls every
three seconds until completion, failure, or a request error. Polling may overlap
processing. An idempotent duplicate returns the existing job without an S3
write, and upload failures take a separate error/rollback path. Green arrows
show the normal flow, dashed red arrows show conditional failure paths, and
dotted gray arrows show the optional API Gateway route.

Malformed failure-destination messages now fail the Lambda invocation so SQS
can retry and eventually redrive them to the handler DLQ. Such a message may not
identify a job that can be marked failed; investigate DLQ messages and alarms.
This behavior takes effect when the updated Lambda bundle is deployed.

## Highlights

| Capability | Node.js implementation |
|---|---|
| API runtime | Node.js 24 LTS, TypeScript, NestJS 12 |
| Uploads | CSV, JSON, JSONL, and UTF-8 text up to 9 MiB |
| Persistence | Existing S3 bucket and DynamoDB single-table schema |
| Processing | S3-triggered Lambda; SQS failure-destination handler |
| Local development | Docker S3Mock and DynamoDB Local, plus a local S3-event worker |
| Idempotency | Atomic DynamoDB transaction keyed by SHA-256 of `X-Idempotency-Key` |

## API

| Method | Path | Behavior |
|---|---|---|
| `POST` | `/files` | Multipart upload with field `file`; optional `X-Idempotency-Key` |
| `GET` | `/jobs/{jobId}` | Current job status, result, and error |
| `GET` | `/actuator/health` | ECS/ALB health probe (target health check; not routed publicly) |
| `GET` | `/swagger-ui.html` | OpenAPI UI (non-production only) |

The upload response contains `jobId`, `status`, and `correlationId`. Job statuses are `PENDING`, `PROCESSING`, `DONE`, and `FAILED`. The DynamoDB schema is unchanged: job rows use `PK=JOB#{jobId}`, `SK=METADATA`; idempotency rows use `PK=IDEMPOTENCY#{sha256}`, `SK=METADATA`. Both item types include `expiresAtEpochSeconds` and expire after 30 days by default.

### Input rules

| Type | Summary |
|---|---|
| CSV | Reads the `amount` header and reports row counts, sum, and average |
| JSON | Accepts an object or array; each valid record has numeric `id` and string `name` |
| JSONL | Counts valid records and malformed/invalid lines |
| Text | Counts Unicode word tokens and returns up to five most frequent tokens |

Uploads must be non-empty, valid UTF-8, and no larger than 9 MiB. File extensions are case-insensitive; MIME types are also checked. Idempotency keys identify a logical upload and should not be reused for a different file.
`X-Idempotency-Key` is limited to 200 characters.

## Local setup

Prerequisites: Docker Desktop with Linux containers, Docker Compose, and Node.js 24.x.

1. Start Docker Desktop and verify it is ready:

   ```powershell
   docker info --format 'Docker engine: {{.ServerVersion}}'
   ```

2. From the Java reference project, start S3Mock and DynamoDB Local:

   ```powershell
   Set-Location D:\IdeaProjects\async-file-processor-java
   .\local\setup.ps1
   ```

   Wait for `Local services are ready.` This creates bucket `async-file-processor-local` and table `jobs`.

3. In a separate PowerShell window, install Node dependencies. Install cache, temp files, and `node_modules` stay on D::

   ```powershell
   Set-Location D:\IdeaProjects\async-file-processor-node
   .\scripts\install.ps1
   ```

4. In that window, configure the local AWS-compatible endpoints and start the event worker:

   ```powershell
   $env:AWS_ACCESS_KEY_ID = 'test'
   $env:AWS_SECRET_ACCESS_KEY = 'test'
   $env:AWS_REGION = 'eu-central-1'
   $env:APP_DYNAMODB_TABLE_NAME = 'jobs'
   $env:APP_S3_BUCKET = 'async-file-processor-local'
   $env:DYNAMODB_ENDPOINT = 'http://localhost:8000'
   $env:S3_ENDPOINT = 'http://localhost:9090'
   $env:LOCAL_PROCESSOR_PORT = '9001'
   npm run build
   npm run start:worker:local
   ```

5. In another PowerShell window, start the API with the same local settings and event endpoint:

   ```powershell
   Set-Location D:\IdeaProjects\async-file-processor-node
   $env:AWS_ACCESS_KEY_ID = 'test'
   $env:AWS_SECRET_ACCESS_KEY = 'test'
   $env:AWS_REGION = 'eu-central-1'
   $env:APP_DYNAMODB_TABLE_NAME = 'jobs'
   $env:APP_S3_BUCKET = 'async-file-processor-local'
   $env:DYNAMODB_ENDPOINT = 'http://localhost:8000'
   $env:S3_ENDPOINT = 'http://localhost:9090'
   $env:LOCAL_PROCESSING_EVENT_ENDPOINT = 'http://localhost:9001/events'
   $env:APP_CORS_ALLOWED_ORIGIN = 'http://localhost:4200'
   npm run start:prod
   ```

6. Verify health and upload a sample:

   ```powershell
   Invoke-RestMethod http://localhost:8080/actuator/health
   $uploadJson = curl.exe -sS -F "file=@D:\IdeaProjects\async-file-processor-java\local\db-verification-sample.txt" `
     http://localhost:8080/files
   $upload = $uploadJson | ConvertFrom-Json
   $upload
   Invoke-RestMethod "http://localhost:8080/jobs/$($upload.jobId)"
   ```

   The job should reach `DONE` and include the text word-count result. The API responds before processing finishes; if the immediate status is `PENDING` or `PROCESSING`, query again after a short wait.

7. Start the Angular UI from `D:\IdeaProjects\fileprocessor-ui` with `npm start` if you want to test the browser upload flow. The UI should target `http://localhost:8080`.

The local stack uses S3Mock and DynamoDB Local, not LocalStack. Because S3Mock has no bucket notifications, the API posts an S3-shaped event to the local worker. This worker invokes the same processing handler used by Lambda.

Stop the API/worker with `Ctrl+C`, then stop local dependencies from the Java project:

```powershell
docker stop fileprocessor-s3mock fileprocessor-dynamodb-local
```

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8080` | API listen port |
| `AWS_REGION` | `eu-central-1` | AWS SDK region |
| `APP_S3_BUCKET` | `async-file-processor-dev-uploads` locally; required in production | Upload bucket (`S3_BUCKET` is also accepted by the API) |
| `APP_DYNAMODB_TABLE_NAME` | `file-processing` locally; required in production | Jobs table (`JOBS_TABLE_NAME` is also accepted by worker handlers) |
| `DYNAMODB_ENDPOINT` | AWS endpoint | Optional DynamoDB-compatible local endpoint |
| `S3_ENDPOINT` | AWS endpoint | Optional S3-compatible local endpoint |
| `LOCAL_PROCESSING_EVENT_ENDPOINT` | unset | Optional local worker URL, normally `http://localhost:9001/events` |
| `LOCAL_PROCESSOR_PORT` | `9001` | Local worker listen port |
| `MAXIMUM_RETRIES` | `2` | Retry count after initial processing attempt |
| `MAX_FILE_SIZE_BYTES` | `10485760` | Processor-side maximum object size |
| `APP_RETENTION_DAYS` | `30` | Retention period written to job/idempotency TTL attributes |
| `APP_CORS_ALLOWED_ORIGIN` | `http://localhost:4200` | Exact allowed browser origin |

Development defaults are intentionally unavailable when `NODE_ENV=production` or in an AWS Lambda runtime; the API/Lambda fails if its required bucket or table is not configured.

The API and worker use the default AWS credential provider chain in deployed environments. The local-only test credentials above must never be used in AWS.

## Development and validation

```powershell
npm test
npm run test:coverage
npm run lint
npm run build
npm run build:lambdas
npm run build:release
```

`npm run build:lambdas` bundles `dist/lambda/processor.js` and `dist/lambda/failure-handler.js` for Node.js 24.

## AWS deployment

The Terraform configuration is under `infrastructure/terraform`. It keeps the existing shared S3/DynamoDB resources and ECS API while the prerendered UI is served through S3/CloudFront; the Node.js backend replaces the Java Lambda artifacts/runtime:

1. Build the API container from this project root and publish it to the API ECR repository.
2. Build the processor bundles:

   ```powershell
   npm run build:lambdas
   New-Item -ItemType Directory -Force .\lambda | Out-Null
   Compress-Archive -Path .\dist\lambda\processor.js -DestinationPath .\lambda\processor.zip -Force
   Compress-Archive -Path .\dist\lambda\failure-handler.js -DestinationPath .\lambda\failure-handler.zip -Force
   ```

3. Configure the Terraform backend and shared-state values as described in `infrastructure/terraform/README.md`, then plan/apply the `processor` and `api` roots.

The processor uses the original S3 event, DynamoDB job schema, 70-second lease, three total attempts, and SQS failure destination. This repository changes the backend runtime; the shared Angular client is statically hosted from S3 through CloudFront.
