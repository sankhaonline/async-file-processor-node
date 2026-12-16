# Node.js Backend Design Decisions

## Status and scope

This document records the significant architecture, packaging, infrastructure, and operational decisions for the Node.js/NestJS implementation of the asynchronous file processor. It describes the implementation as it exists now, including deliberate compromises. It is not a claim that the system is production-ready without additional security, availability, retention, and operational work.

This backend preserves the Java reference implementation's external API, S3 object shape, DynamoDB schema, job lifecycle, retry behavior, and Angular UI integration. Processor inputs also share a decimal-only CSV amount grammar and deterministic lexical tie-breaking when selecting top text tokens.

## Architecture summary

```text
Browser
  |
  v
Application Load Balancer
  |-- /files, /jobs --> NestJS API on ECS Fargate
  `-- other paths ----> Angular SSR UI on ECS Fargate

NestJS API --> S3 uploads bucket
     |             |
     |             `--> S3 ObjectCreated event
     |                         |
     |                         v
     |                  Node.js processor Lambda
     `--> DynamoDB jobs table <-- Node.js failure-handler Lambda
                                      ^
                                      |
                             SQS failure queue
                                      ^
                             async Lambda failure destination

Failure-handler queue --> redrive after 5 receives --> handler DLQ
```

API Gateway is optional. The primary browser path uses the shared ALB.

## Decision summary

| Area | Decision | Main reason | Main trade-off |
|---|---|---|---|
| Backend runtime | Node.js 24 and NestJS 12 | Typed TypeScript implementation with familiar modular HTTP services | Long-lived API still requires a container host |
| Synchronous API | ECS Fargate | Supports a conventional NestJS server and multipart uploads | Runs continuously and incurs compute/network cost |
| UI hosting | Angular SSR on a separate Fargate service | Preserves SSR and independent UI releases | Requires a second image and service |
| Request routing | One public ALB for UI and API | Same-origin browser behavior and one TLS endpoint | ALB is an always-on cost |
| Upload storage | Amazon S3 | Durable file storage and S3 event integration | At-least-once processing requires idempotency |
| Job storage | DynamoDB single table | Preserves Java schema/behavior with atomic idempotency | Different item types share one table; retention is asynchronous |
| Processing | Node.js Lambda | Small, fast-starting event function for intermittent workloads | Bounded execution and package/runtime limits |
| Failure handling | Second Lambda consuming SQS | Keeps exhausted-failure handling independent | More queues, functions, IAM, and operations |
| Lambda packaging | Separate esbuild bundles, no Layer | Produces small standalone ZIPs and avoids Layer coordination | Some dependencies are duplicated between ZIPs |
| Infrastructure | Terraform split across four roots | Independent deployment lifecycles and shared parity with Java | More backend/state coordination |

## 1. Preserve the Java external contract

### Decision

The Node backend intentionally preserves the Java implementation's API and storage contracts:

- `POST /files`
- `GET /jobs/{jobId}`
- `GET /actuator/health`
- Job states: `PENDING`, `PROCESSING`, `DONE`, `FAILED`
- S3 object key: `{jobId}/{fileName}`
- DynamoDB job and idempotency key formats
- 70-second processing lease and three total processor attempts

### Rationale

The rewrite is intended to validate a Node.js implementation against an existing behavior reference rather than create a second product. Preserving these contracts allows the same Angular UI, Terraform storage schema, local test data, and architectural flow to be used.

### Trade-off

Compatibility can constrain refactoring that would otherwise be idiomatic for a new Node application. Schema, retry, and error-state behavior are therefore changed only deliberately and, ideally, in both backend variants.

## 2. Use S3 for uploaded file content

### Decision

The NestJS API validates and writes each file to S3. The upload object is not stored in DynamoDB or sent directly to Lambda.

### Rationale

- S3 provides durable object storage independent of the API process.
- The object-created event naturally starts asynchronous processing after the file exists.
- Keeping files separate from job metadata avoids DynamoDB payload limits.
- Public access is blocked, AES-256 server-side encryption is used, and versioning is enabled.

### Alternatives considered

- **Presigned direct browser upload:** would remove NestJS from the data path, but requires upload-session authorization and changes the server-side validation and job-creation sequence.
- **Store content in DynamoDB or a relational database:** rejected because it is a poor fit for binary/file payloads.
- **Process during the request:** rejected because upload latency would include parsing and because processing reliability would depend on the web request/task.

### Trade-off

The API buffers and validates the multipart upload, so its memory and bandwidth are on the request path. The current 9 MiB content limit is a deliberate constraint. Multer also limits each request to one file and one multipart part with no text fields, preventing extra fields from bypassing the file-size bound through unbounded in-memory form data. S3 expires current objects after the configured period (30 days by default), removes noncurrent versions seven days after they become noncurrent, cleans up expired delete markers, and aborts incomplete multipart uploads after seven days. A version that remains current until expiration can therefore persist for roughly 37 days, plus S3 lifecycle processing delay; DynamoDB's 30-day TTL is asynchronous and is not an exact match for physical S3 deletion. The uploads bucket also rejects non-TLS requests.

## 3. Use DynamoDB single-table job storage

### Decision

The DynamoDB schema is unchanged from Java:

- Job row: `PK=JOB#{jobId}`, `SK=METADATA`
- Idempotency row: `PK=IDEMPOTENCY#{sha256(idempotencyKey)}`, `SK=METADATA`

When a key is supplied, the mapping row and complete job row are created atomically. The table uses on-demand billing, point-in-time recovery, and TTL on `expiresAtEpochSeconds`. No speculative GSI is provisioned. Duplicate requests for active or completed jobs return the existing job; if that job is `FAILED`, the API responds with HTTP 409, and a new attempt requires a new idempotency key.

### Rationale

- Direct key reads provide consistent, low-latency job lookup.
- A transactional conditional write prevents concurrent duplicate requests from creating multiple jobs.
- Reusing the existing schema maintains Java/Node parity and can avoid a data migration.
- The idempotency mapping is a separate identity because a generated job ID and the caller's logical-upload key serve different purposes.

### Alternatives considered

- **A relational database:** offers relational queries but changes the storage contract and introduces persistent database infrastructure/connections.
- **A GSI-only uniqueness check:** is not sufficient for race-safe job creation.
- **One item keyed directly by the idempotency hash:** changes job lookup semantics and complicates uploads without an idempotency key.

### Trade-offs

The idempotency mapping and job record share a 30-day default retention period. Reservation checks compare the mapping's expiry timestamp and can replace an expired mapping even while DynamoDB TTL cleanup is pending. TTL remains asynchronous for physical deletion; legacy mappings without an expiry timestamp remain reserved until backfilled or manually removed. The raw key is retained until its row expires and must never be a secret. The two-row design remains intentional: one row stores job state; one small row provides atomic duplicate detection.

Existing items without `expiresAtEpochSeconds` are intentionally readable but are not TTL-managed. A one-time backfill or explicit cleanup is required to migrate historical rows to the new policy.

## 4. Persist the job before uploading to S3

### Decision

The upload service creates the `PENDING` job (and mapping, if applicable) before writing the S3 object.

### Rationale

S3 may trigger the processor immediately after upload. The processor must be able to read and claim a job as soon as the event arrives.

### Trade-off

S3 and DynamoDB cannot participate in one distributed transaction. If the upload fails, the service attempts cleanup/rollback. Its idempotency mapping remains reserved for the failed job during retention; another request with that key receives HTTP 409, and starting a fresh attempt requires a new key. Some ambiguous infrastructure or process failures can leave records or objects that require operational reconciliation.

## 5. Use Node.js Lambda for file processing

### Decision

S3 `ObjectCreated:*` invokes a Node.js 24 Lambda whose entrypoint is `src/lambda/processor.ts`. It performs a conditional claim, reads the S3 object, processes the supported format, and updates the job.

### Rationale

- File processing is intermittent and event-driven, so request-based compute fits better than an always-running worker.
- Node.js 24 has a small, fast-starting package model for this workload.
- The processor is independent from NestJS HTTP lifecycle and can be deployed without restarting the API.
- Runtime code can share TypeScript domain/processing helpers while still producing a standalone artifact.

### Alternatives considered

- **Process in NestJS:** would couple parsing time and failures to the web request.
- **SQS/ECS worker:** offers longer execution and more control, but requires additional worker deployment/capacity for a small bounded workload.
- **Step Functions:** could model a more complex workflow, but is unnecessary for the current single-stage parser.

### Trade-offs

S3 delivery is at least once. A 70-second lease, conditional status transition, and attempt count prevent an active or terminal job from being processed concurrently. The 60-second Lambda timeout, one initial attempt plus two retries, and one-hour event-age limit bound failures. Reserved concurrency defaults to five processor executions and two failure-handler executions to limit burst consumption of account concurrency and bound processing cost. Increase these caps only after measuring throughput; throttled asynchronous events are retried and can accumulate age. In-memory parsing should not be extended to very large files without a streaming/chunked redesign.

## 6. Use a separate failure-handler Lambda and SQS queues

### Decision

Exhausted asynchronous processor failures are sent to an SQS queue. A separate Node.js Lambda marks eligible jobs `FAILED`. The handler consumes one message per batch, and its queue redrives to a second DLQ after five receives.

### Rationale

- The processor should continue retrying rather than prematurely mark a transient attempt failed.
- The failure handler receives the original asynchronous invocation context and job object key only after retries are exhausted.
- Independent roles and packages apply least privilege to the failure operation.
- A DLQ preserves malformed or repeatedly failing messages for investigation.

Malformed destination messages fail the handler invocation deliberately. This allows SQS retry/redrive rather than deleting evidence silently.

### Trade-off

The design adds two functions, two queues, IAM, logs, and alarms. Operators must inspect and explicitly decide how to replay or delete DLQ messages.

## 7. Bundle Lambda handlers with esbuild; do not use a Lambda Layer

### Decision

`scripts/build-lambdas.mjs` produces two separate CommonJS bundles:

- `dist/lambda/processor.js`
- `dist/lambda/failure-handler.js`

Each is zipped as its own Lambda artifact. Dependencies are bundled, so the function ZIPs do not require `node_modules`. Lambda Layers are not used.

The current source uses `bundle: true`, `platform: node`, `target: node24`, and no source maps.

### Rationale

- The two handlers are deployable independently.
- The bundles are self-contained and their ZIPs are small enough that duplicated shared code is negligible.
- A tree-shaken/bundled JavaScript package avoids uploading the complete `node_modules` graph.
- A Layer would add versioning, attachment, and compatibility surfaces without meaningful artifact-size or cold-start benefit at the current size.
- Keeping runtime dependencies inside each artifact makes local and deployed class/module resolution predictable.

### Alternatives considered

- **Full `node_modules` in each ZIP:** simpler conceptually but produces larger deployment packages.
- **Shared Node Lambda Layer:** would reduce duplicated libraries if the bundles were much larger or if a stable set of many shared native/vendor dependencies existed. For this project, the operational overhead is greater than the saving.
- **Externalize AWS SDK v3 into a Layer/runtime assumption:** could reduce source bytes, but creates a version-coupling decision and changes how dependencies are tested locally.
- **One bundle with two entry handlers:** rejected because separate deployments should remain independently versioned and minimally scoped.

### Reconsider when

Use a Layer if package-size analysis shows material duplication, a shared native module cannot be reliably bundled, or a large stable dependency set has a release cycle independent from both handlers. Validate cold starts before assuming the Layer improves runtime performance.

## 8. Run NestJS on ECS Fargate

### Decision

The API is a containerized NestJS 12 application on ECS Fargate. The Angular SSR UI is a separate Fargate service. Tasks run in private subnets, and the API and UI are stored in separate immutable ECR repositories.

### Rationale

- NestJS is a conventional, long-lived HTTP server suited to multipart requests and middleware.
- Fargate removes EC2 host patching and node-capacity management.
- Separate API/UI tasks allow independent scaling, resources, health checks, and releases.
- Immutable ECR tags provide reproducible deployments and scan-on-push adds basic hygiene. Images do not expire automatically because task definitions may still reference older tags; operators must prune unused images after the rollback window, trading higher storage use for reliable rollback availability.

### Alternatives considered

- **NestJS on Lambda/API Gateway:** would require testing cold-start and multipart/proxy behavior and would change the current long-lived server model.
- **ECS on EC2:** adds host operations without a current need for custom compute control.
- **Combine API and UI container:** reduces service count but couples release and resource lifecycles.
- **Static S3/CloudFront UI:** only appropriate if SSR is removed.

### Trade-offs

Fargate is billed while tasks are running and is not selected as a scale-to-zero API platform. The default is one task per service. Autoscaling and a resilient minimum task count are not configured.

## 9. Share one Application Load Balancer

### Decision

The public ALB sends `/files` and `/jobs` to NestJS; all other paths go to Angular SSR. The ALB health check calls the API target directly and is not a public path rule. Swagger UI is enabled only when `NODE_ENV` is not `production`, so the production API does not expose its schema or interactive documentation. HTTP redirects to HTTPS, and ACM provides the configured certificate.

### Rationale

- The browser uses one origin, eliminating browser-to-API CORS for the normal path.
- The API and UI share one DNS/TLS endpoint.
- The ALB independently health-checks the two services.

### Alternatives considered

- Separate load balancers would increase cost and origin/CORS complexity.
- A UI-only CloudFront distribution would be possible after changing away from the selected SSR model.

### Trade-off

The ALB continues to charge while the test stack exists. It requires an ACM certificate and DNS for public use.

## 10. Use private subnets and one NAT gateway

### Decision

The ECS services run in private subnets across two availability zones and use one shared NAT gateway for outbound traffic.

### Rationale

This avoids public task IPs and keeps the ALB as the only public workload ingress. A single NAT gateway is the simplest and lowest-cost NAT design for the reference environment.

### Trade-off

The NAT gateway is a cost and availability concentration point. Production availability may require one NAT gateway per AZ, VPC endpoints for frequently used AWS services, or a documented non-NAT egress strategy.

## 11. Keep API Gateway optional

### Decision

The HTTP API is created only when `api_origin` is configured. It proxies all paths to that HTTPS origin.

### Rationale

The ALB already serves the required request path. API Gateway is provided for optional clients or future gateway features rather than creating an unused second public route.

### Trade-off

The proxy adds an integration timeout and payload constraints. No API authorization, custom throttling, usage plans, or WAF is configured.

## 12. Split Terraform into four independent roots

### Decision

Terraform is split into:

1. `bootstrap`: versioned/encrypted S3 state bucket.
2. `shared`: upload bucket and jobs table.
3. `processor`: two Node functions, queues, IAM, notifications, logs, and alarms.
4. `api`: ECR, optional ECS/VPC/ALB, and optional API Gateway.

### Rationale

- Each concern has a narrower lifecycle and state blast radius.
- Shared storage remains stable while backend implementation artifacts change.
- The processor and ECS container roots can be applied independently.
- S3 native lock files avoid a separate lock table.

### Trade-off

Operators must coordinate remote-state keys, naming variables, apply order, and teardown order. Existing deployments need state migration rather than applying a changed state layout blindly.

## 13. Local development and parity

### Decision

Local development uses S3Mock and DynamoDB Local. Because S3Mock does not provide the required bucket notification path, the NestJS API posts an S3-shaped event to a local Node worker endpoint when `LOCAL_PROCESSING_EVENT_ENDPOINT` is set.

### Rationale

The same processor handler is exercised locally without running LocalStack, ALB, API Gateway, or real AWS. This keeps the local stack light while retaining handler behavior.

### Trade-off

The local transport is not an exact emulation of S3/Lambda delivery, asynchronous retries, IAM, VPC behavior, or SQS redrive. AWS smoke tests remain necessary before deployment sign-off.

## 14. Security and observability

### Decisions

- Processor and failure handler have distinct IAM roles.
- ECS task and execution IAM roles are separate.
- ECS API/UI containers run as non-root with read-only root filesystems; each task has an ephemeral writable `/tmp` scratch volume for runtime temporary files.
- S3 public access is blocked and buckets are encrypted.
- Logs are retained for 14 days.
- ALB access logs are retained for 30 days in an encrypted private bucket.
- CloudWatch alarms cover processor errors, handler errors, failure-queue messages, handler DLQ messages, ALB/API/UI 5xx responses, target health, and ECS API/UI CPU and memory.
- SNS alarm notification is optional.
- Incoming `X-Correlation-Id` values are trimmed and accepted only when they contain 1–128 ASCII letters, digits, periods, underscores, or hyphens; other values are replaced with a generated UUID before being echoed or logged. This bounds and sanitizes a client-controlled diagnostic field, at the cost of not preserving arbitrary upstream trace identifiers.
- API and UI responses include baseline security headers; CSP is limited to `frame-ancestors 'none'` to avoid breaking Angular SSR scripts. HSTS is sent by the HTTPS-facing production path.
- ECR scan-on-push and immutable tags are enabled.

### Known gaps

There is no application authentication, authorization, WAF, rate limiting policy, autoscaling, or dashboard. CORS configuration is not an authentication mechanism. The application must not be treated as a hardened public upload service without these controls. ECS task security groups retain broad outbound access through the NAT gateway to keep the test topology simple; production egress restriction would require VPC endpoints or another controlled egress layer, with additional cost and configuration. GitHub Actions runs build/test, npm audit across production and development dependencies, Terraform formatting/validation, and Trivy image scans. Fixable HIGH/CRITICAL image findings fail CI; a second non-blocking scan logs all HIGH/CRITICAL findings, including unfixed ones, for review. Workflow actions and Docker base images are pinned to immutable commit/image digests; Dependabot also tracks GitHub Actions. Terraform is not yet scanned with an IaC security policy tool; add one after establishing reviewed findings and exceptions for intentional public ingress/egress. Deployment promotion and rollback remain operator-run.

Job-status responses return persisted exception messages as `errorMessage` values. This is useful for the reference UI, but may expose provider or implementation details; a public deployment should return client-safe error codes/messages and keep detailed causes in correlated server-side logs.

The API and Lambda handlers use development bucket/table defaults only outside production. In production or an AWS Lambda runtime, `APP_S3_BUCKET` and `APP_DYNAMODB_TABLE_NAME` (or the supported legacy aliases) must be set; missing configuration fails rather than silently targeting development resources.

## 15. Cost controls

### Decisions

- ECS/VPC/ALB creation is disabled by default.
- Lambda, DynamoDB, and SQS use event/pay-per-use operation.
- One task is configured per enabled ECS service.
- One NAT gateway is shared across the environment.
- Processor and failure-handler Lambdas have reserved concurrency defaults of five and two.
- The jobs table has DynamoDB deletion protection enabled by default; disable it only for an intentional disposable-stack teardown.
- The optional account-wide monthly AWS Budget is disabled by default; enable it once per account with an owner-selected threshold and notification address.
- Logs expire after 14 days.
- ECR uses immutable tags and scan-on-push without automatic image expiration. Keeping tagged images avoids expiring an image still referenced by an active or rollback ECS task definition; operators must prune only after the rollback window, so ECR storage can grow.
- The ALB log bucket is not force-emptied by default during Terraform destroy; an explicit opt-in is required to delete retained logs early.
- The Node API and Angular containers run as non-root users.

### Trade-offs

Fargate, ALB, NAT, and public IPv4 resources accrue ongoing charges while present. For short tests, explicitly disable or destroy the web stack after validation. The Lambda-only/storage deployment has much smaller cost exposure than enabling the full UI/API environment.

ECR repositories and the uploads bucket also require explicit destructive opt-ins during teardown. `ecr_force_delete` removes all images, and `uploads_force_destroy` removes current and noncurrent object versions; both default to `false` to protect deployment and user data. The opt-in makes disposable-stack cleanup easier but permanently deletes retained artifacts/data.

## Known constraints and future improvements

### Authentication and authorization

Authentication is intentionally not implemented in the current reference deployment. Upload and job-result routes are publicly reachable through the ALB, and job UUID secrecy is not authorization.

Before public production use:

1. authenticate users with Cognito, OIDC, or the organization's identity provider;
2. record a user/tenant subject on each job;
3. authorize each job lookup against that subject;
4. add per-principal upload quotas, rate limiting, and WAF/bot controls;
5. define privileged administrative access for DLQ investigation.

### Presigned S3 uploads for 300 MB to 1 GB

The 9 MiB direct NestJS multipart path should not simply be increased to 300 MB or 1 GB. The API container, API Gateway, ALB, memory buffering, and Lambda parser would then become unsuitable bottlenecks.

A future large-file path should:

1. authenticate and authorize the caller;
2. create a pending upload session/job;
3. return a short-lived presigned S3 URL or multipart-upload part URLs with constrained key, content type, size, and checksum;
4. upload directly from the browser to S3;
5. confirm multipart completion and treat the S3 event as the authoritative trigger;
6. validate expected ownership, size, checksum, metadata, and MIME type before processing;
7. stream or process chunks in ECS/Batch/Step Functions rather than loading the entire object into Lambda memory;
8. define resumability, abandoned-upload cleanup, malware scanning, cancellation, deduplication, and retention.

This removes the NestJS/Fargate upload bottleneck but adds upload-session state and stronger completion/object validation.

## Frequently asked questions

### Why do we need both Node.js and NestJS?

They are different layers of the implementation:

- Node.js is the JavaScript runtime.
- NestJS is the application framework running on Node.js.

The relationship is similar to Java and Spring Boot: Spring Boot is not a replacement runtime for Java, and NestJS is not a replacement runtime for Node.js. NestJS provides modules, dependency injection, controllers, validation/error integration, OpenAPI, and middleware conventions that raw Node.js does not supply.

### Could the API use plain Express instead of NestJS?

Yes. NestJS already uses an Express HTTP adapter in this project, so plain Express would reduce framework abstraction and dependency weight. NestJS is retained because the API benefits from structured modules, decorators, dependency injection, Swagger integration, and a clear mapping to the conventional Java/Spring service.

### Why use an Angular SSR server instead of pure SSG?

The Angular project is **SSR-capable**, but all routes currently use `RenderMode.Prerender`. Its application route output is therefore generated at build time, similar to SSG. The Node/Express server remains because it:

- serves the browser assets and prerendered application,
- exposes `/healthz` for ECS/ALB health checks, and
- creates `/runtime-config.json` from `API_URL` at runtime.

A pure S3/CloudFront SSG deployment would be reasonable if runtime API configuration were replaced with a build-time value or another configuration service.

### Why does a Node backend still deploy a separate Node process for Angular?

The two Node processes have different responsibilities and dependency/release lifecycles:

- NestJS handles business HTTP APIs and AWS writes.
- Angular's Node server serves the UI and its runtime configuration.

Sharing one process could proxy or serve both, but would couple their routing, build output, scaling, health, and deployments. A single same-origin ALB already provides the user-facing connection between them.

### Why must `NG_ALLOWED_HOSTS` be configured for production?

Angular's server validates incoming host headers. Terraform therefore passes `ui_allowed_hosts` as `NG_ALLOWED_HOSTS` and checks that it includes the hostname from `ui_origin`. This prevents custom-domain and ALB requests from failing the SSR host check without opening the server to every host with `*`.

### Why is the Angular UI on ECS rather than S3 and CloudFront?

ECS preserves the SSR-capable server and dynamic `/runtime-config.json`. This lets one immutable UI image be promoted between environments. S3/CloudFront would be a better cost and operational fit for a purely static client, but would require removing or relocating the server-only endpoints.

### Why use both the NestJS API and Lambda functions?

They handle different event shapes and timing:

- NestJS handles synchronous HTTP requests, multipart validation, and status queries.
- Lambda handles asynchronous S3 file-processing events.

The API could run workers or the API could be moved to Lambda, but that would either tie processing to a long-lived web task or redesign multipart handling, cold-start behavior, and the framework lifecycle.

### Why are there two Lambda functions?

One function processes files; the second handles exhausted failure envelopes and marks eligible jobs `FAILED`. Separation gives each function a narrow IAM policy, independent package, timeout, memory, alarms, and retry behavior. Combining them would make deployment and failure responsibilities share one runtime boundary.

### Why does Node not use Lambda Layers?

esbuild produces two small, self-contained ZIPs. Bundling removes the need to upload all of `node_modules`, and the duplicated dependency bytes are currently small enough that a Layer would add more version/attachment complexity than value. A Layer would be revisited if a large, stable shared or native dependency grows beyond what can be bundled efficiently.

### Is esbuild responsible for dead-code removal?

The build uses esbuild's bundling pipeline, so reachable dependencies are packaged into each entrypoint rather than copying the entire installed dependency tree. The configuration does not enable a separate minimizer, but standalone entrypoint bundling still avoids shipping the complete application and development dependency graph.

### Why are the processor and failure handler separate ZIPs?

AWS invokes them as separate functions with different triggers and permissions. Separate ZIPs ensure that a processor change does not unnecessarily publish new failure-handler package content and that each package can be rolled back independently.

### Why retain TypeScript for Lambda instead of writing plain JavaScript?

The handler shares repository, model, logger, and processor types with the rest of the application. TypeScript catches interface mismatches at build time while esbuild emits runtime-compatible CommonJS JavaScript. No TypeScript compiler is needed in the Lambda runtime.

### Why use DynamoDB instead of PostgreSQL or MongoDB?

The main access patterns are direct reads by job ID and atomic reservation of a hashed idempotency key. DynamoDB fits those patterns with on-demand scaling and no database server to operate. A relational database is more suitable if complex joins, ad hoc reporting, relational constraints, or multi-entity transactions become primary requirements.

### Why maintain two DynamoDB rows for an idempotent upload?

The job row stores complete processing state under the generated `jobId`. The mapping row reserves the caller's hashed idempotency key and points to that job. The two identities remain separate, and the transaction guarantees that only one request can reserve the key.

### Why not store the file contents in DynamoDB?

The system accepts binary-ish text/file payloads, and the processor needs to read a durable object. S3 is optimized for this purpose and emits the trigger; DynamoDB is better suited to small state and result records.

### Why are job and idempotency rows configured with TTL?

The reference DynamoDB policy is 30 days by default. Both rows receive `expiresAtEpochSeconds`, and S3 current objects expire after the same configured period. S3 noncurrent versions remain for seven days after becoming noncurrent and expired delete markers are cleaned up; thus a version that stays current until expiration can persist for about 37 days plus lifecycle delay. This separates duplicate-detection lifetime from exact physical object deletion. DynamoDB TTL is also asynchronous, so expired data can remain briefly. DynamoDB deletion protection is separate from PITR and must be explicitly disabled before intentionally destroying the shared stack.

### Why hash the idempotency key in the partition key?

The hashed value avoids directly placing the caller's raw key in the table key and creates a stable, bounded lookup value. The current job row still retains the raw key for implementation traceability, so keys must not be secrets.

### Why use S3 notifications rather than sending a job to SQS from NestJS?

A successful S3 write is the durable condition that the file is available. Using the S3 event avoids publishing a separate queue message as another non-atomic upload operation. SQS is still used for exhausted processor failures because that path needs durable redrive and inspection behavior.

### Why can the API return before processing finishes?

That is the intended asynchronous contract. The API returns a `PENDING` job ID after persistence/upload; the browser polls for state changes. Returning only after completion would make request duration and reliability depend on Lambda processing, retries, and background load.

### Why poll instead of using WebSockets or SSE?

The current status is small and updates infrequently. Three-second polling is easy to implement, stateless, proxy-friendly, and sufficient for the small-file reference workload. WebSockets or SSE would add connection state and an event-delivery service without reducing meaningful work at the current scale.

### Why are processing records in memory rather than streamed?

The supported maximum is intentionally 9 MiB and the formats require simple summaries. In-memory parsing keeps the processor understandable. Large files should switch to streaming/chunking, object-range reads, Step Functions, Batch, or another durable workflow before the limits are raised.

### Why use Fargate for the NestJS API instead of Lambda?

NestJS is currently a conventional long-running HTTP server with multipart handling, middleware, and OpenAPI. Fargate allows that model to run unchanged. Lambda could reduce idle compute but requires validation of payload/proxy limits, initialization behavior, and any framework adapter changes.

### Why use one ALB for both services?

The browser gets one origin and TLS endpoint. `/files` and `/jobs` go to NestJS; other paths go to Angular. The ALB health probe reaches the API target directly, so it does not need a public path rule. Swagger is enabled only outside production. This avoids a second public endpoint and normal cross-origin CORS for browser requests.

### Why is API Gateway optional rather than the primary ingress?

The ALB already handles the application's routing. API Gateway is an optional proxy layer, not a prerequisite. When `api_origin` is configured, its stage writes structured access logs to a 14-day CloudWatch log group, incurring CloudWatch ingestion/storage charges. No stage throttling is configured because the appropriate request budget depends on the client workload; establish a rate/burst limit before exposing it to untrusted traffic. Authentication and abuse controls remain production requirements.

### Why use a public ALB plus private Fargate tasks?

The ALB terminates public traffic and only forwards allowed routes/ports to private tasks. The tasks do not receive public IP addresses. This separates ingress from application runtime networking.

### Why is one NAT gateway enough for this environment?

It minimizes cost and configuration for a reference deployment. It also means outbound egress is dependent on one gateway placement/AZ. Production resilience may require one NAT gateway per AZ or VPC endpoints.

### Why are ECS services disabled by default?

Fargate, ALB, NAT, and public IPv4 resources incur idle cost. The storage and event-processing roots can be tested independently, while the API/UI web stack is enabled only when an end-to-end browser test is needed.

### Why keep an optional S3/DynamoDB local endpoint in the Node clients?

Endpoint environment variables allow the same repository and handlers to run against S3Mock and DynamoDB Local. Production clients continue to use the AWS default endpoint when overrides are absent.

### Why is the local event worker not LocalStack?

The project only needs a small S3-shaped event path for the existing services. A lightweight local worker avoids introducing a broader emulator stack. It does not reproduce IAM, Lambda retries, SQS redrive, VPC networking, or CloudWatch behavior, so an AWS smoke test remains necessary.

### Why combine point-in-time recovery with retention lifecycle rules?

Point-in-time recovery protects against accidental mutation, while TTL and S3 lifecycle rules enforce the selected retention policy. They solve different problems: recovery is for mistakes; lifecycle rules are for normal deletion.

### Why are logs limited to 14 days?

That duration provides a useful short debugging window without indefinite development/test log growth. It should be changed if operational or compliance requirements demand longer retention.

### Why are no authentication, WAF, rate limits, dashboards, or autoscaling included?

They require assumptions about users, abuse patterns, availability targets, and operational ownership. The current repository is a reference implementation and intentionally records these as production gaps rather than selecting arbitrary policies.

### Why are both Java and Node implementations maintained?

The Java codebase is the behavioral reference and the Node codebase evaluates a TypeScript/NestJS alternative. They can share the UI, API contract, storage schema, and infrastructure intent without forcing the team to choose a backend before comparing operations, development experience, and runtime cost.

## Revisit triggers

Re-evaluate these decisions if:

- Files become large enough to make in-memory Lambda processing unsuitable.
- Upload traffic makes Fargate throttling or autoscaling necessary.
- Public access requires authentication, tenant isolation, malware scanning, rate limits, or WAF.
- Idempotency and records need a defined TTL and lifecycle policy.
- The team wants multi-AZ NAT resilience or VPC endpoints.
- Lambda bundle analysis shows significant shared dependency growth.
- Authentication, ownership, rate limiting, malware scanning, and WAF are required.
- Uploads move above 9 MiB and require presigned/multipart S3 delivery.
- Java and Node behavior intentionally diverges; update the contract and both design records.
- Production operations require dashboards, automated deployments, canary releases, or automated DLQ replay governance.
