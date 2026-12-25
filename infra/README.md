# infra

AWS CDK app (TypeScript), workspace package `@greenroom/infra`. One stack per concern
([ADR-001](../docs/adr/0001-overall-architecture.md)):

| Stack                   | Contents                                                              | Status |
| ----------------------- | --------------------------------------------------------------------- | ------ |
| `GreenroomCi`           | GitHub OIDC provider, deploy and PR roles, $25/month budget           | live   |
| `GreenroomData`         | Isolated VPC (no NAT/IGW), Aurora PostgreSQL Serverless v2, S3 bucket | live   |
| `GreenroomApi`          | NestJS REST Lambda in the VPC, HTTP API                               | live   |
| `GreenroomIngest`       | AgentCore Gateway + 4 MCP tool Lambdas, SQS + DLQ, worker, 2 alarms   | live   |
| `GreenroomIngestRunner` | Limited IAM user for the daily job on the Mac mini                    | live   |
| `GreenroomWeb`          | Next.js static export in private S3 behind CloudFront (ADR-004)       | live   |
| `Agent`                 | ECR image, AgentCore Runtime, EventBridge Scheduler                   | later  |
| `Observability`         | Dashboards (the ingest alarms are in `GreenroomIngest`)               | later  |

The CDK CLI (`aws-cdk`) is a dev dependency, so no global `cdk` is needed. The app runs from
source with `tsx` (see `cdk.json`); nothing is compiled. Every resource is tagged
`project=greenroom`, and every synth runs the [cdk-nag](https://github.com/cdklabs/cdk-nag)
AwsSolutions checks: an unacknowledged finding fails synth.

The account ID is never in the repo. It comes from your credentials (`--profile greenroom`) via
`CDK_DEFAULT_ACCOUNT`; the region is fixed to `us-east-1` and synth refuses any other.

## `GreenroomCi`

What GitHub Actions may do in AWS, and the cost guard rail.

- **OIDC provider** for `token.actions.githubusercontent.com`, audience `sts.amazonaws.com`
  (native `AWS::IAM::OIDCProvider`, no custom resource).
- **`greenroom-github-deploy`**: assumable only by a GitHub token with
  `sub = repo:hootsieroll@411764/greenroom@1486341837:ref:refs/heads/main` (exact match; the
  repo uses GitHub's immutable OIDC subjects, `owner@<id>/repo@<id>`, so a renamed or re-created
  repo cannot match). Its only permission is
  `sts:AssumeRole` on this account's CDK bootstrap roles (`cdk-hnb659fds-*-<account>-us-east-1`),
  so CI can change exactly what `cdk deploy` can and nothing more. Sessions last at most an hour.
- **`greenroom-github-pr`**: assumable only with `sub = repo:hootsieroll@411764/greenroom@1486341837:pull_request`.
  It may assume the CDK _lookup_ role (read-only, for `cdk diff`) and call
  `bedrock:InvokeModel` / `InvokeModelWithResponseStream` (agent evals). Nothing else.
- **Budget** `greenroom-monthly`: $25/month of cost; emails at 50%, 80% and 100% of actual spend
  and at 100% of forecast.
- Termination protection is on. Outputs: `DeployRoleArn`, `PrRoleArn`.

### Budget alert email

The repo is public, so the alert address is never committed. Synth fails without it. Give it as
an environment variable or as context:

```bash
export GREENROOM_BUDGET_EMAIL=you@example.com
# or: … cdk synth -c budgetEmail=you@example.com
```

Every command that runs the app needs it, including `cdk bootstrap`, `diff` and `deploy`.

## `GreenroomData`

The data layer ([ADR-003](../docs/adr/0003-database-hosting.md),
[ADR-010](../docs/adr/0010-data-model.md)). Schema and migrations live in
[`packages/db`](../packages/db/README.md).

- **VPC** `10.40.0.0/16`, two private isolated `/24` subnets in `us-east-1a` and `us-east-1b`.
  No public subnet, no internet gateway, no NAT, no routes beyond the VPC: anything that needs
  an AWS service from inside adds a VPC endpoint in its own stack. Rejected traffic is logged
  to the artifacts bucket (`vpc-flow-logs/`, 30 days). The AZs are fixed in code so synth
  never looks them up (a lookup would write the account ID into `cdk.context.json`).
- **Aurora PostgreSQL 17.9 Serverless v2**, one writer, `0`–`2` ACU, auto-pause after 10
  minutes idle. IAM database auth on; RDS Data API on (admin SQL from outside the VPC, see
  below); storage encrypted with the AWS managed `aws/rds` key;
  deletion protection; `Snapshot` on delete or replacement; 7-day backups (07:00–07:30 UTC),
  maintenance Sunday 08:00 UTC; auto minor upgrades on; Performance Insights off; RDS Extended
  Support opted out. Database `greenroom`, master user `greenroom_admin`.
- **Master secret**: RDS-managed (`ManageMasterUserPassword`), so RDS creates and rotates it in
  Secrets Manager with no rotation Lambda and no Secrets Manager endpoint. Admin and migrations
  only; apps use IAM auth.
- **Security groups**: `DbSecurityGroup` on the cluster admits 5432 only from
  `DbClientSecurityGroup`. Later stacks put that client group on their Lambdas; nothing else
  can reach the database.
- **Artifacts bucket**: raw source snapshots (`snapshots/`, expire after 365 days, the
  `EventCandidate.source.snapshotKey`), flow logs. Block public access, SSL only (TLS 1.2+),
  S3-managed encryption, bucket-owner-enforced, retained on stack delete.
- Termination protection on. Outputs: `ClusterEndpoint`, `AdminSecretArn`,
  `ArtifactsBucketName`.

### For later stacks

`GreenroomDataStack` exposes typed properties, never SSM parameters. Later stacks take the
whole stack as a prop and use what they need, as `GreenroomApi` does:

```ts
new LambdaFunction(this, "Fn", {
  vpc: data.vpc,
  vpcSubnets: { subnetType: SubnetType.PRIVATE_ISOLATED },
  securityGroups: [data.dbClientSecurityGroup],
  environment: { DB_HOST: data.clusterEndpoint.hostname, DB_NAME: data.databaseName },
  // …
});
data.grantConnect(fn); // rds-db:connect as greenroom_app
```

`adminSecret` (the RDS-managed master secret) is for the migration Lambda only.

### Cost

us-east-1 list prices (Pricing API, 2026-12): $0.12 per ACU-hour, $0.10 per GB-month of
storage, $0.40 per secret.

| Item                            | Idle month | Notes                                            |
| ------------------------------- | ---------- | ------------------------------------------------ |
| Aurora compute                  | $0         | Paused: no ACU charge                            |
| Aurora storage (< 1 GB)         | ~$0.10     | Plus I/O requests while active (Aurora Standard) |
| Backups (7 days)                | $0         | Free up to 100% of cluster storage               |
| RDS-managed secret              | $0.40      |                                                  |
| VPC, subnets, security groups   | $0         | No NAT, no endpoints in this stack               |
| Flow logs (rejects only) and S3 | < $0.05    |                                                  |
| **Total idle**                  | **~$0.55** |                                                  |

Active time adds about $0.06–0.12 per hour at 0.5–1 ACU, and every wake keeps the writer up
for at least the 10-minute pause timer. About an hour a day of activity is ~$2–4 a month.

### Before the first deploy

- **Paid plan required.** On the AWS Free plan, Aurora can be created only in _express
  configuration_, which CDK 2.278 cannot place in this VPC, so CloudFormation will reject this
  cluster until the account is on the Paid plan (see ADR-003's 2026-12-08 note).
  `infra-deploy.yml` deploys every stack on push to `main`, so upgrade before this lands.
- After the first deploy, create the `greenroom_app` database role (see
  [`packages/db`](../packages/db/README.md#database-users-run-once-per-database-by-hand-as-the-master-user)).
- Deletion protection and termination protection must both be turned off before the stack can
  be destroyed; the cluster then leaves a final snapshot and the bucket stays.

### Admin SQL through the Data API

The cluster has no route in from outside its VPC, so admin SQL goes through the RDS Data API
as the master user. Any IAM principal with `rds-data:ExecuteStatement` and read access to the
master secret can run it, so keep both off app roles. A call to a paused cluster wakes it; the
first one may fail with `DatabaseResumingException`, so retry after ~15 seconds.

```bash
CLUSTER_ARN=$(aws rds describe-db-clusters --profile greenroom \
  --query "DBClusters[?starts_with(DBClusterIdentifier,'greenroomdata-')].DBClusterArn | [0]" --output text)
SECRET_ARN=$(aws cloudformation describe-stacks --stack-name GreenroomData --profile greenroom \
  --query "Stacks[0].Outputs[?OutputKey=='AdminSecretArn'].OutputValue" --output text)
aws rds-data execute-statement --profile greenroom --resource-arn "$CLUSTER_ARN" \
  --secret-arn "$SECRET_ARN" --database greenroom --sql "SELECT version()"
```

## `GreenroomApi`

The public read-only REST API ([`apps/api`](../apps/api/README.md)).

- **Lambda** `ApiFunction`: Node.js 24, arm64, 1024 MB, 29 s timeout, code from
  `apps/api/dist-lambda/api/` (build `@greenroom/api` first; Turborepo does it before `infra`
  tests). Runs in the isolated subnets with only `DbClientSecurityGroup`, so it can reach
  the database and nothing else. Connects as `greenroom_app` with RDS IAM auth
  (`grantConnect`); the runtime CA bundle (`NODE_EXTRA_CA_CERTS`) lets it verify Aurora's
  certificate. JSON logs, 30 days.
- **HTTP API** `greenroom-api`: `GET`, `HEAD` and `OPTIONS` on `/{proxy+}` to the Lambda;
  CORS is answered by the app. `$default` stage, auto-deployed, throttled to 20 requests/s
  (burst 40) for the whole stage until ADR-009 sets per-client limits. JSON access logs,
  30 days.
- Output: `ApiUrl`.
- cdk-nag: APIG4 (no authorizer: anonymous read-only by design), IAM4 for the two AWS
  managed Lambda execution policies, L1 (Node.js 24 LTS on purpose) are acknowledged.

Cost at demo traffic: Lambda and HTTP API stay within or near the free tier (HTTP API is
$1 per million requests); logs are a few cents. Each request after a quiet spell also wakes
Aurora (see `GreenroomData` cost).

## `GreenroomIngest`

The ingest write path ([ADR-001](../docs/adr/0001-overall-architecture.md) §2–3): what the
Python agents call, and what turns their candidates into events. Code in
[`apps/api`](../apps/api/README.md#ingest-tools-agentcore-gateway); takes `data` as a prop like
`GreenroomApi`.

- **AgentCore Gateway** `greenroom-ingest-tools` (the stable `aws-bedrockagentcore` L2 in
  aws-cdk-lib 2.278): MCP protocol, **IAM inbound auth** (callers sign with SigV4 and need
  `bedrock-agentcore:InvokeGateway`; `grantInvokeTools(grantee)` grants it, for the Agent
  stack's runtime role later). Exception level `DEBUG`, so a tool's error message (which
  contract fields were wrong) reaches the agent. Its service role may only invoke the four
  tool Lambdas.
- **Four Lambda targets**, one per tool; the target name is the bundle name, so MCP clients
  see `lookup-events___lookup_events`, `get-sources___get_sources`,
  `submit-event-candidates___submit_event_candidates` and
  `record-source-fetch___record_source_fetch`. Each tool's schema is built at synth
  time from the emitted contract schema (`packages/contracts/schema/tools/*.input.schema.json`).
  A Gateway Lambda tool schema keeps only `type`, `description`, `properties`, `required` and
  `items`, so enums, constants and date-time formats are written into the descriptions; the
  Lambdas validate the full contract.
  - `LookupEventsFunction`, `GetSourcesFunction`, `RecordSourceFetchFunction`: 1024 MB, 30 s
    (Aurora may be resuming), in
    the isolated subnets with `DbClientSecurityGroup`, `greenroom_app` over IAM auth.
  - `SubmitEventCandidatesFunction`: 256 MB, 15 s, **outside the VPC** (reaches SQS with no
    NAT or endpoint); may only `sqs:SendMessage` to the candidates queue.
- **`CandidatesQueue`** (4-day retention, 12-minute visibility timeout = 6 × the worker
  timeout) with **`CandidatesDlq`** (14 days) after 3 receives. Both SQS-managed SSE and
  TLS-only.
- **`IngestWorkerFunction`**: 1024 MB, 2 min, in the VPC like the readers. SQS event source:
  batches of 5, partial batch failures (`ReportBatchItemFailures`), at most 2 concurrent
  instances (the lowest Lambda allows) to bound database connections. It needs no SQS access
  from inside the VPC: the Lambda service polls the queue.
- JSON logs, 30 days, for all five functions.
- **Alarms** (`lib/ingest-alerts.ts`), emailing the budget address (`GREENROOM_BUDGET_EMAIL`)
  through one TLS-only SNS topic, on ALARM and again on OK:
  - `greenroom-ingest-no-successful-pass`: no `Greenroom/Ingest` `PassSucceeded` metric for
    30 hours (30 one-hour periods, missing data counts as breaching). The daily job on the
    mini sends the metric after each good pass, so silence means something broke, whatever
    it was. It goes off minutes after the first deploy, before any pass has reported.
  - `greenroom-ingest-dead-letters`: any message visible in `CandidatesDlq` (5-minute max).
  - AWS emails a confirmation link first; nothing is delivered until it is clicked.
- Outputs: `GatewayUrl`, `GatewayArn`, `CandidatesQueueUrl`, `CandidatesDlqUrl`,
  `AlertsTopicArn`.
- cdk-nag: L1 and IAM4 (the AWS managed Lambda execution policies) per function as in
  `GreenroomApi`; SQS3 on the DLQ (it is the DLQ); IAM5 for `<function-arn>:*` on each tool
  Lambda in the Gateway role (CDK's `grantInvoke` covers versions and aliases), one finding ID
  per function; SNS2 on the alert topic (no KMS: CloudWatch can't publish to a topic encrypted
  with the AWS managed key, and a customer managed key costs $1/month).

Cost: the two standard alarms, one custom metric, a few `PutMetricData` calls a day and the
occasional email are all inside the CloudWatch and SNS free tiers (10 alarms, 10 metrics, 1,000
emails a month); past them it would be $0.10 per alarm and $0.30 for the metric a month. At a
daily run, Lambda and SQS stay in the free tier; Gateway is billed per MCP call
(a few hundred calls a day is cents a month, estimate to be replaced by the cost report). Each
worker or reader invocation may wake Aurora (see `GreenroomData` cost).

## `GreenroomIngestRunner`

The IAM user `greenroom-ingest-runner`, for the daily ingest job on the Mac mini
([details](../docs/running-on-the-mini.md#aws-credentials-for-the-job)). It may call the Gateway's
tools, read and write `snapshots/` in the artifacts bucket, list that bucket, and send
CloudWatch metrics in the `Greenroom/Ingest` namespace only (the success heartbeat). It has no
console password, and its access key is made by hand so the key never reaches CloudFormation.
It reads the other stacks' existing outputs with `Fn::GetStackOutput`, so it changes nothing in
them. Delete the access key before deleting the stack: IAM won't delete a user that has one.

cdk-nag: two IAM5 findings, for the `snapshots/*` wildcard and for `PutMetricData`, which has
no resource type (a namespace condition limits it). Cost: $0.

## `GreenroomWeb`

The public website ([`apps/web`](../apps/web/README.md), [ADR-004](../docs/adr/0004-nextjs-hosting.md)).
The site is a Next.js static export; every page fetches its data from `GreenroomApi` in the
visitor's browser, so nothing here runs when nobody visits.

- **Bucket**: private (block public access, no website hosting), SSE-S3, SSL-only (TLS 1.2+),
  bucket-owner-enforced, retained on stack delete (its files are rebuildable).
- **CloudFront**: origin access control (only this distribution may `s3:GetObject`), HTTPS only
  (HTTP redirects), HTTP/2 and 3, compression, price class 100 (North America and Europe).
  - `/_next/static/*` (hashed file names): AWS managed `CachingOptimized`; objects carry
    `Cache-Control: public, max-age=31536000, immutable`.
  - Everything else (HTML, RSC payloads): own cache policy, query string not in the key
    (`/event/?id=…` is the same HTML for every id); objects carry
    `public, max-age=0, s-maxage=300, must-revalidate`, so browsers revalidate and edges keep
    a copy for 5 minutes.
  - A viewer-request **CloudFront Function** maps `/explore/` to `/explore/index.html` and
    redirects `/explore` (query string kept) to `/explore/`; files pass through.
  - S3 answers 403 for a missing key (no `ListBucket`), so 403 and 404 show `/404.html` as 404.
  - **Security headers** (response headers policy): HSTS (2 years), a Content-Security-Policy
    (`connect-src` allows `*.execute-api.us-east-1.amazonaws.com`; scripts and styles need
    `'unsafe-inline'` for Next.js's inline bootstrap), `X-Frame-Options: DENY`, `nosniff`,
    `strict-origin-when-cross-origin`, a restrictive `Permissions-Policy`.
- **Address**: <https://greenroom.jayhoots.com>, set by `WEB_DOMAIN_NAME` in `lib/app.ts`, with a
  free ACM certificate and TLS 1.2 or newer. DNS for `jayhoots.com` is at Netlify, not in this
  account, so two CNAME records are kept there by hand: the certificate's validation record
  (leave it in place, ACM renews with it) and `greenroom` → the `DistributionDomainName` output.
  Changing the address creates a new certificate, and the deploy waits until its validation
  record is in DNS. The `*.cloudfront.net` address keeps working.
- **Upload**: two `BucketDeployment`s from `apps/web/out`. Hashed assets go first and are never
  pruned (a page still open from the last release keeps loading its chunks); then the pages,
  pruned, followed by one CloudFront invalidation of `/*` (one path; the first 1,000 a month are
  free). The CDK-managed copy Lambda runs only during a deploy; its logs are kept 30 days.
- **API URL**: baked in at build time from `NEXT_PUBLIC_API_URL`, which defaults to the live
  `GreenroomApi` stage (`apps/web/src/lib/api.ts`). If that HttpApi is ever replaced, update the
  default. The API already allows any origin (CORS), so the site needs nothing from it.
- `@greenroom/web` is a dev dependency of this package, so Turborepo builds the export before
  the infra tests, as it builds the API bundle. Synth fails if `apps/web/out` is missing.
- Outputs: `SiteUrl`, `DistributionDomainName`, `DistributionId`, `SiteBucketName`.
  The deploy workflow writes the site URL to its job summary.

Cost: ~$0/month at demo traffic. CloudFront's always-free tier covers 1 TB out and 10 M
requests a month, CloudFront Functions 2 M invocations; the site is ~1.4 MB in S3 (well under
a cent). The certificate is free, and DNS stays at Netlify, so there is no Route 53 zone to pay
for.

cdk-nag: S1 (no access logs on the site bucket), CFR1 (no geo restriction), CFR2 (no WAF: about
$6+/month for static files), CFR3 (no CloudFront access logs, for now), and the
BucketDeployment handler's IAM4/IAM5/L1 findings (CDK's own grants on the two buckets and
`cloudfront:CreateInvalidation`).

## Scripts

Run from the repo root (`corepack pnpm --filter @greenroom/infra <script>`) or inside `infra/`:

| Script      | Does                                                       |
| ----------- | ---------------------------------------------------------- |
| `synth`     | `cdk synth` to `cdk.out/` (runs cdk-nag)                   |
| `diff`      | `cdk diff` against what is deployed                        |
| `deploy`    | `cdk deploy`                                               |
| `test`      | vitest + `aws-cdk-lib/assertions` on the synthesized stack |
| `typecheck` | `tsc --noEmit`                                             |
| `lint`      | ESLint                                                     |

`test`, `typecheck` and `lint` run with the rest of the repo under `pnpm test` / `typecheck` /
`lint` (Turborepo). `synth` is also a Turborepo task (uncached).

## One-time setup: bootstrap and first deploy

Done once, by hand, from your machine with the `greenroom` profile (`aws login` first). After
this, GitHub Actions deploys through the roles this stack creates.

1. Bootstrap CDK in the account and region. This creates the `cdk-hnb659fds-*` roles the deploy
   role delegates to:

   ```bash
   aws login --profile greenroom
   export GREENROOM_BUDGET_EMAIL=you@example.com
   corepack pnpm --filter @greenroom/infra exec cdk bootstrap --profile greenroom
   ```

2. Deploy the CI stack:

   ```bash
   corepack pnpm --filter @greenroom/infra exec cdk deploy GreenroomCi --profile greenroom
   ```

   Review the IAM changes the CLI prints before you approve them. AWS Budgets then emails the
   address to confirm the subscription.

3. Copy the two stack outputs into the GitHub repository as **variables** (Settings → Secrets
   and variables → Actions → Variables). Role ARNs are not secrets:

   | Variable              | Stack output    |
   | --------------------- | --------------- |
   | `AWS_DEPLOY_ROLE_ARN` | `DeployRoleArn` |
   | `AWS_PR_ROLE_ARN`     | `PrRoleArn`     |

   ```bash
   aws cloudformation describe-stacks --stack-name GreenroomCi --profile greenroom \
     --query "Stacks[0].Outputs" --output table
   ```

## How GitHub Actions uses the roles

Each workflow job that needs AWS asks GitHub for an OIDC token (`permissions: id-token: write`)
and exchanges it for short-lived credentials with `aws-actions/configure-aws-credentials` in
`us-east-1`. No access keys are stored anywhere.

| Workflow                                                    | Trigger                                                              | Role                       | Runs                                                          |
| ----------------------------------------------------------- | -------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------- |
| [`infra-diff.yml`](../.github/workflows/infra-diff.yml)     | pull request touching `infra/**`, `apps/**`, `packages/**`, lockfile | `vars.AWS_PR_ROLE_ARN`     | `cdk diff --all --method=template` → job summary              |
| [`infra-deploy.yml`](../.github/workflows/infra-deploy.yml) | push to `main` on the same paths, or manual run                      | `vars.AWS_DEPLOY_ROLE_ARN` | infra tests, then `cdk deploy --all --require-approval never` |

- **Deploy**: the deploy role can only assume the CDK bootstrap roles; the CDK CLI assumes the
  deploy and publishing roles itself. Runs are serialized (`concurrency: infra-deploy`) and never
  cancelled mid-update. A manual run from any branch but `main` is skipped, since the role trusts
  only `refs/heads/main`.
- **Diff**: `--method=template` because the PR role reaches only the lookup role, which cannot
  create change sets. Pull requests from forks and Dependabot get no OIDC token or secrets, so
  the job is skipped for them.
- Both workflows synth the app, so they need the budget email: an Actions **secret**
  `GREENROOM_BUDGET_EMAIL`, exposed as an env var. Each job fails early with a clear error if
  the secret or its role variable is missing.

The `sub` claims assume GitHub's immutable subject format and no deployment environments. If a
workflow later uses `environment:`, the `sub` becomes `repo:…:environment:<name>` and the trust
policy must change with it.

## cdk-nag acknowledgments

`GreenroomData` acknowledges one finding, AwsSolutions-S1 (no server access logs on the
artifacts bucket: a second bucket for a private, SSL-only bucket written by our own roles is
not worth it), and the CloudFormation validator warning W3010 (hard-coded AZs, on purpose; see
above).

In `GreenroomCi`, three AwsSolutions-IAM5 (wildcard) findings are acknowledged, each by its exact finding ID so a
new wildcard still fails synth (see `lib/ci-stack.ts`):

| Role   | Resource                                                          | Why                                                                                          |
| ------ | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| deploy | `arn:aws:iam::<account>:role/cdk-hnb659fds-*-<account>-us-east-1` | The wildcard is the bootstrap role name; deploy power is delegated to CDK's roles by design. |
| PR     | `arn:aws:bedrock:*::foundation-model/*`                           | Evals pick models at run time; cross-region inference profiles route to other US regions.    |
| PR     | `arn:aws:bedrock:us-east-1:<account>:inference-profile/*`         | Evals invoke models through this account's inference profiles.                               |
