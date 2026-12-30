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
| Uploads | Direct multipart/form-data uploads up to 9 MiB; authenticated presigned S3 multipart uploads up to 1 GiB |
| Persistence | Existing S3 bucket and DynamoDB single-table schema |
| Processing | S3-triggered Lambda; SQS failure-destination handler |
| Local development | Docker S3Mock, DynamoDB Local and Keycloak, plus a local S3-event worker |
| Idempotency | Atomic DynamoDB transaction scoped to the authenticated owner and `X-Idempotency-Key` |

## API

| Method | Path | Behavior |
|---|---|---|
| `POST` | `/files` | Multipart upload with field `file`; optional `X-Idempotency-Key` |
| `POST` | `/files/multipart/initiate` | Reserve a job and create an S3 multipart upload |
| `POST` | `/files/multipart/{jobId}/parts` | Return presigned PUT URLs for requested part numbers |
| `POST` | `/files/multipart/{jobId}/complete` | Complete the upload with ordered part numbers and ETags |
| `DELETE` | `/files/multipart/{jobId}` | Abort an active multipart upload |
| `GET` | `/jobs/{jobId}` | Current job status, result, and error |
| `GET` | `/actuator/health` | ECS/ALB health probe (target health check; not routed publicly) |
| `GET` | `/swagger-ui.html` | OpenAPI UI (non-production only) |

`/files` and `/jobs` require a bearer access token. Jobs and idempotency keys
are scoped to the token issuer and subject. Requests for another user's job
and for legacy jobs without an owner receive `404`. The health endpoint remains
public for the load balancer.

The upload response contains `jobId`, `status`, and `correlationId`. Job statuses are `PENDING`, `PROCESSING`, `DONE`, and `FAILED`. Job rows use `PK=JOB#{jobId}`, `SK=METADATA`; idempotency rows use `PK=IDEMPOTENCY#{sha256}`, `SK=METADATA`. Both item types include `expiresAtEpochSeconds` and expire after 30 days by default. Job rows additionally use temporary upload-reservation and processing-claim attributes.

### Authentication configuration

The local default is the Keycloak realm
`http://localhost:8081/realms/fileprocessor` with API audience
`fileprocessor-api`. Set `APP_AUTH_ISSUER` and `APP_AUTH_AUDIENCE` to override
those values. Production requires both explicitly and requires an HTTPS issuer.
This OIDC mode expects a Keycloak-compatible JWKS endpoint at
`/protocol/openid-connect/certs` and RS256-signed access tokens carrying the
configured audience.

For Cognito, set `APP_AUTH_PROVIDER=cognito`, `APP_AUTH_ISSUER` to the user
pool issuer, `APP_AUTH_CLIENT_ID` to the app client ID, and
`APP_AUTH_REQUIRED_SCOPE` to the required resource-server scope. Cognito
tokens must have `token_use=access`, the configured `client_id`, and that
scope. All modes validate the signature, issuer, expiration, and subject.
Configuration or key-service errors fail closed. Provisioning Cognito and
testing a deployment against AWS are still pending. Before enabling the Node
ECS API, configure the corresponding API Terraform variables `auth_provider`,
`auth_issuer`, and either `auth_audience` (OIDC) or `auth_client_id` and
`auth_required_scope` (Cognito). The stack does not create an identity
provider or configure the browser client.

### Input rules

| Type | Summary |
|---|---|
| CSV | Reads the `amount` header and reports row counts, sum, and average |
| JSON | Accepts an object or array; each valid record has numeric `id` and string `name` |
| JSONL | Counts valid records and malformed/invalid lines |
| Text | Counts Unicode word tokens and returns up to five most frequent tokens |

CSV `sum` and `average` are decimal strings; the average is rounded to 34
significant digits using half-even rounding. Counts remain numbers.

Direct `/files` uploads must be non-empty, valid UTF-8, and no larger than 9 MiB; the Multer/direct-request limit remains 9 MiB. Files larger than 9 MiB and no larger than 1 GiB use the multipart lifecycle. Multipart initiation validates the file name, MIME type, and declared byte size; UTF-8 is validated incrementally by the processor after S3 completion. File extensions are case-insensitive. Idempotency keys identify a logical upload and should not be reused for different content.
`X-Idempotency-Key` is limited to 200 characters.
CSV, JSON, JSON Lines, and text objects are parsed from an S3 byte stream and aggregated
incrementally, avoiding a full-object byte or string buffer for 1 GiB uploads.

Multipart clients initiate with `{fileName,fileSizeBytes,contentType}`, then send
up to 100 part numbers at a time to the signing endpoint. Each part is 16 MiB
except the last; PUT each returned URL directly to S3 and retain the response
`ETag`. Complete with all parts in order as `{parts:[{partNumber,eTag}]}` or
abort the session. Presigned part URLs expire after 15 minutes, while the
server-side session defaults to 24 hours; request fresh part URLs before they
expire and complete or abort within the session lifetime. All lifecycle
operations are scoped to the authenticated owner.

### Upload and processing recovery

The API creates the job with an upload reservation before writing to S3: five minutes for direct uploads and 24 hours by default for multipart sessions. A duplicate direct request while the reservation is active receives `503`; a duplicate multipart initiation with the same owner-scoped key resumes the existing session. A status lookup or duplicate upload after the deadline checks S3: an existing object releases the reservation; a confirmed missing object aborts any incomplete multipart upload and marks the still-pending job `FAILED`. A duplicate of a failed job returns `409`; use a new key for a new attempt. Reconciliation is on demand, not scheduled. A late upload whose reservation was failed does not report success.

The recovery update checks the reservation and processing-attempt count atomically. S3 access or transient errors are surfaced rather than mistaken for missing objects. Rows created before reservations were introduced lack the marker and retain their prior behavior; investigate already-stranded legacy jobs separately. In local mode, recovery of an existing object also replays the synthetic processing event; the local worker queue is in memory and is not durable across worker restarts.

Each processing claim has a unique token. Completion and failure writes require `PROCESSING` status and the matching token, preventing an old worker from overwriting a newer claim. Upload rollback first conditionally fails only a pending job with no processing attempts, then deletes its uploaded object version; it does not delete an object after processing has begun. Cleanup is best-effort, and ambiguous failures or late uploads can leave an object behind.

The API role needs multipart abort, `s3:GetObject`, and bucket-scoped `s3:ListBucket` alongside write permissions: S3 may return `403` instead of `404` for a missing object without list permission. Completed job records store the S3 object version. S3-event processing and S3 reads select that version, so stale events cannot process a later or different object version. The upload bucket also exposes `ETag` and permits browser `PUT` from configured CORS origins. Apply the API IAM and shared CORS changes before deploying the updated API. Deploy updated processors before relying on token and version fencing, and allow old invocations to finish.

## Local setup

Prerequisites: Docker Desktop with Linux containers, Docker Compose, and Node.js 24.x.

The Java sibling includes the
[local Keycloak provider](../async-file-processor-java/local/keycloak-compose.yml).
Start it with `local\setup-keycloak.ps1` in that project. The Angular UI does
now obtains, refreshes, and sends access tokens through the authorization-code
flow with PKCE. The Java and Node APIs both enforce owner-scoped bearer-token
access. The UI's checked-in runtime configuration targets this local Keycloak
realm; replace it before a deployed build.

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

6. Browser testing through the Angular UI:

   Start the UI from `D:\IdeaProjects\fileprocessor-ui` with `npm start`, open
   `http://localhost:4200`, sign in with the local Keycloak user, and upload a
   sample. The login callback redirects to the same origin and the UI forwards
   the access token to the API.

   For command-line verification, obtain a Keycloak access token using the
   authorization-code flow with PKCE
   for the `fileprocessor-ui` client and its configured callback URI. Keep the
   token private, assign it to `$accessToken` in the current PowerShell
   session, and verify health and upload a sample:

   ```powershell
   Invoke-RestMethod http://localhost:8080/actuator/health
   $uploadJson = curl.exe -sS -H "Authorization: Bearer $accessToken" -F "file=@D:\IdeaProjects\async-file-processor-java\local\db-verification-sample.txt" `
     http://localhost:8080/files
   $upload = $uploadJson | ConvertFrom-Json
   $upload
   Invoke-RestMethod "http://localhost:8080/jobs/$($upload.jobId)" -Headers @{ Authorization = "Bearer $accessToken" }
   ```

   The job should reach `DONE` and include the text word-count result. The API responds before processing finishes; if the immediate status is `PENDING` or `PROCESSING`, query again after a short wait.

7. Upload a file larger than 9 MiB through the UI to exercise the presigned
   multipart path. Uploads above 1 GiB should be rejected before initiation.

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
| `MAX_FILE_SIZE_BYTES` | `1073741824` | Processor-side maximum object size |
| `APP_MULTIPART_SESSION_SECONDS` | `86400` | Server-tracked multipart upload session lifetime |
| `PROCESSING_LEASE_SECONDS` | `960` | Processor claim lease; must exceed the Lambda execution timeout |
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

The reservation integration tests are skipped by default. With DynamoDB Local
and S3Mock running on the local setup ports, run them in a separate PowerShell
window:

```powershell
$env:UPLOAD_INTEGRATION_TEST = 'true'
$env:DYNAMODB_ENDPOINT = 'http://127.0.0.1:8000'
$env:S3_ENDPOINT = 'http://127.0.0.1:9090'
npm test -- src\jobs\upload-reservation.integration.spec.ts
```

The tests accept only localhost endpoints and create and remove their own
table and bucket using dummy credentials.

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
