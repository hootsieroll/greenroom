# infra

AWS CDK app (TypeScript). One stack per concern:

| Stack | Contents |
| --- | --- |
| `Ci` | GitHub OIDC provider, deploy and PR roles, $25/month budget |
| `Data` | VPC (private isolated subnets, no NAT), RDS PostgreSQL, S3 snapshots |
| `Api` | NestJS Lambdas, HTTP API, SQS + DLQ |
| `Agent` | ECR image, AgentCore Runtime, Gateway, EventBridge Scheduler |
| `Web` | Next.js hosting (ADR-004) |
| `Observability` | Dashboards, alarms, log retention |

The CDK CLI is installed as a dev dependency here, so no global `cdk` is needed.
Every resource is tagged `project=greenroom`.

Not scaffolded yet. See [ADR-001](../docs/adr/0001-overall-architecture.md).
