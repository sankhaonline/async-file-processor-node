# Architecture Diagram

This document describes the Node.js and NestJS backend variant, with the prerendered static Angular UI and AWS deployment. It is separate from the Java reference architecture. The diagrams group the user-facing request path, asynchronous processing, data stores, and cross-cutting concerns to keep the interaction map readable.

## Application Architecture

<!-- mermaid-checked: no \n, no em-dash/en-dash, no {} in labels, subgraphs are id["label"], arrows are -->|"label"|, all subgraphs closed by end, ids unique -->
```mermaid
flowchart TD
    subgraph WebEntry["Browser and web entry"]
        direction LR
        Browser["Browser client"]
        CloudFront["CloudFront distribution"]
        UI["Private S3 bucket with static Angular UI"]
        ALB["API application load balancer"]
        API["NestJS API on ECS"]
    end

    subgraph DataStores["Persistent data"]
        direction LR
        S3[("Amazon S3 uploads bucket")]
        Jobs[("Amazon DynamoDB jobs table")]
    end

    subgraph AsyncProcessing["Asynchronous processing"]
        direction LR
        Processor["Node.js 24 processor Lambda"]
        FailureQueue[("SQS processor failure queue")]
        FailureHandler["Node.js 24 failure handler"]
        HandlerDLQ[("SQS failure handler DLQ")]
    end

    subgraph CrossCutting["Cross-cutting concerns"]
        direction LR
        Correlation["Correlation ID middleware"]
        ExceptionFilter["Global API exception filter"]
        IAM["IAM task and Lambda roles"]
        CloudWatch["CloudWatch logs and alarms"]
    end

    Browser -->|"same-origin HTTPS requests"| CloudFront
    CloudFront -->|"static UI assets"| UI
    CloudFront -->|"HTTPS /files and /jobs"| ALB
    ALB -->|"API requests"| API
    API -->|"job and idempotency state"| Jobs
    API -->|"uploaded file"| S3
    S3 -->|"object created event"| Processor
    Processor -->|"reads source file"| S3
    Processor -->|"claims job and saves result"| Jobs
    Processor -->|"retry exhaustion"| FailureQueue
    FailureQueue -->|"triggers handler"| FailureHandler
    FailureHandler -->|"marks job failed"| Jobs
    FailureQueue -->|"handler retries exhausted"| HandlerDLQ

    Correlation -.->|"tags API requests"| API
    ExceptionFilter -.->|"formats API errors"| API
    IAM -.->|"authorizes data access"| API
    IAM -.->|"authorizes worker access"| Processor
    IAM -.->|"authorizes failure handling"| FailureHandler
    API -.->|"application logs"| CloudWatch
    Processor -.->|"runtime logs"| CloudWatch
    FailureHandler -.->|"runtime logs"| CloudWatch
```

### Technology Stack Summary

| Layer | Technology | Version | Purpose |
|---|---|---|---|
| Client | Browser and static Angular UI | Angular version is maintained in the UI project | Renders the upload and job-status experience |
| Edge delivery | Amazon CloudFront | AWS managed | Serves private S3 UI assets and proxies same-origin API paths over HTTPS |
| Web entry | Application Load Balancer | AWS managed | Routes API-origin requests to the NestJS service |
| API | Node.js, NestJS, TypeScript | Node.js 24.x, NestJS 12, TypeScript 6 | Accepts uploads, validates requests, and returns job status |
| File storage | Amazon S3 | AWS managed | Stores uploaded files and emits object-created events |
| Job storage | Amazon DynamoDB | AWS managed | Stores job records and idempotency mappings in one table |
| Background processing | AWS Lambda and Amazon SQS | Node.js 24.x | Processes S3 events and handles exhausted processing failures |
| Operations | Amazon CloudWatch and IAM | AWS managed | Collects logs, raises configured alarms, and grants workload permissions |
| Local development | S3Mock and DynamoDB Local | Versions set by local setup | Supplies local AWS-compatible storage without an AWS account |

### Data Storage & External Services

CloudFront serves the prerendered UI from a private S3 bucket and forwards `/files` and `/jobs` to the API ALB over HTTPS. This keeps browser requests same-origin without a deployed UI server. The NestJS API stores uploads in the separate private data bucket and job state in DynamoDB. An S3 object-created event starts the processor Lambda, which reads the file, applies the format-specific processor, and updates the job record. Failed Lambda invocations go to an SQS failure queue; a second Lambda marks eligible jobs as failed, and repeated handler failures move to its dead-letter queue. The DynamoDB table also stores hashed idempotency-key mappings. An HTTP API Gateway can optionally proxy to the API ALB and is omitted from the diagrams to keep the primary request path clear.

### Key Architectural Decisions

- The prerendered Angular UI is served from private S3 through CloudFront; the NestJS API runs on ECS Fargate behind an HTTPS ALB origin.
- File processing is asynchronous: S3 events trigger Lambda, while DynamoDB conditional updates and processing leases protect job state from duplicate events.
- This is the Node.js and NestJS implementation. The Java backend remains a separate behavior reference and is not part of this deployment path.

## Component Relationships

The component view follows the actual routing: the browser reaches CloudFront, which serves the static UI and routes API paths to the ALB and NestJS. Cross-cutting components are grouped beneath the main flow to reduce visual clutter.

<!-- mermaid-checked: no \n, no em-dash/en-dash, no {} in labels, subgraphs are id["label"], arrows are -->|"label"|, all subgraphs closed by end, ids unique -->
```mermaid
flowchart LR
    subgraph cSystem["Application components"]
        direction TB

        subgraph cMainFlow["Main request and processing flow"]
            direction LR

            subgraph cClient["Client"]
                cBrowser["Browser client"]
            end

            subgraph cIngress["Web entry"]
                cCloudFront["CloudFront distribution"]
                cUI["Private S3 static UI bucket"]
                cALB["API application load balancer"]
            end

            subgraph cNestAPI["NestJS API"]
                cFilesController["FilesController"]
                cUploadService["UploadService"]
                cValidationService["FileValidationService"]
                cJobsController["JobsController"]
                cJobService["JobService"]
                cJobRepository["DynamoJobRepository"]
            end

            subgraph cStorage["Data stores"]
                cS3[("S3 uploads bucket")]
                cDynamo[("DynamoDB jobs table")]
            end

            subgraph cWorkers["Asynchronous workers"]
                cProcessor["Processor Lambda"]
                cFailureQueue[("SQS failure queue")]
                cFailureHandler["Failure handler Lambda"]
                cHandlerDLQ[("Failure handler DLQ")]
            end
        end

        subgraph cCrossCutting["Cross-cutting concerns"]
            direction LR
            cCorrelation["Correlation ID middleware"]
            cExceptionFilter["Global exception filter"]
            cIAM["IAM task and Lambda roles"]
            cCloudWatch["CloudWatch logs and alarms"]
        end
    end

    cBrowser -->|"same-origin HTTPS requests"| cCloudFront
    cCloudFront -->|"static UI assets"| cUI
    cCloudFront -->|"HTTPS API paths"| cALB
    cALB -->|"POST files"| cFilesController
    cALB -->|"GET jobs"| cJobsController
    cFilesController -->|"delegates upload"| cUploadService
    cUploadService -->|"validates file"| cValidationService
    cUploadService -->|"creates job record"| cJobRepository
    cUploadService -->|"stores uploaded object"| cS3
    cJobsController -->|"delegates lookup"| cJobService
    cJobService -->|"reads job state"| cJobRepository
    cJobRepository -->|"reads and writes records"| cDynamo
    cS3 -->|"object created event"| cProcessor
    cProcessor -->|"reads source file"| cS3
    cProcessor -->|"claims and updates job"| cJobRepository
    cProcessor -->|"retry exhaustion"| cFailureQueue
    cFailureQueue -->|"triggers handler"| cFailureHandler
    cFailureHandler -->|"marks job failed"| cJobRepository
    cFailureQueue -->|"handler retries exhausted"| cHandlerDLQ

    cCorrelation -.->|"tags API requests"| cNestAPI
    cExceptionFilter -.->|"formats API errors"| cNestAPI
    cIAM -.->|"authorizes API access"| cNestAPI
    cIAM -.->|"authorizes worker access"| cWorkers
    cNestAPI -.->|"sends application logs"| cCloudWatch
    cWorkers -.->|"sends runtime logs"| cCloudWatch
```

### Component Inventory

| Component | Layer | Type | Responsibility |
|---|---|---|---|
| Browser client | Client | Browser application | Loads the UI and initiates upload and job-status requests |
| Static Angular UI | Presentation | Private S3 origin behind CloudFront | Serves prerendered browser assets |
| CloudFront distribution | Edge delivery | AWS CloudFront | Serves UI files and routes `/files` and `/jobs` over HTTPS to the API origin |
| API application load balancer | Web entry | AWS ALB | Forwards API-origin requests to the NestJS service |
| FilesController | API | NestJS controller | Accepts multipart file uploads |
| UploadService | API | NestJS service | Coordinates validation, idempotency, job creation, S3 upload, and response |
| FileValidationService | API | NestJS service | Checks upload presence, size, extension, MIME type, and UTF-8 content |
| JobsController | API | NestJS controller | Exposes job-status lookup |
| JobService | API | NestJS service | Reads job status and finalizes eligible expired processing jobs |
| DynamoJobRepository | Data access | Repository | Reads and writes job records and hashed idempotency mappings |
| S3 uploads bucket | Storage | Object storage | Stores source files and emits object-created events |
| DynamoDB jobs table | Storage | Single-table database | Stores job state, processing metadata, results, and idempotency mappings |
| Processor Lambda | Processing | Node.js Lambda handler | Claims jobs, reads and processes S3 objects, and records results |
| SQS failure queue | Processing | Queue | Receives exhausted asynchronous processor failures |
| Failure handler Lambda | Processing | Node.js Lambda handler | Marks eligible jobs failed after processor retries are exhausted |
| Failure handler DLQ | Processing | Dead-letter queue | Retains messages that the failure handler cannot process |
| Correlation ID middleware | Cross-cutting | Express middleware | Propagates or creates a request correlation ID |
| Global exception filter | Cross-cutting | NestJS exception filter | Converts API exceptions into structured HTTP error responses |
| IAM task and Lambda roles | Security | AWS IAM roles | Authorize application workloads to access AWS resources |
| CloudWatch logs and alarms | Operations | AWS observability | Stores runtime logs and monitors configured Lambda and SQS metrics |
