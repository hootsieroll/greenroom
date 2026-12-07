# infra

AWS CDK app (TypeScript), workspace package `@greenroom/infra`. One stack per concern
([ADR-001](../docs/adr/0001-overall-architecture.md)):

| Stack           | Contents                                                             | Status  |
| --------------- | -------------------------------------------------------------------- | ------- |
| `GreenroomCi`   | GitHub OIDC provider, deploy and PR roles, $25/month budget          | written |
| `Data`          | VPC (private isolated subnets, no NAT), RDS PostgreSQL, S3 snapshots | later   |
| `Api`           | NestJS Lambdas, HTTP API, SQS + DLQ                                  | later   |
| `Agent`         | ECR image, AgentCore Runtime, Gateway, EventBridge Scheduler         | later   |
| `Web`           | Next.js hosting (ADR-004)                                            | later   |
| `Observability` | Dashboards, alarms, log retention                                    | later   |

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

| Workflow                                                    | Trigger                                                             | Role                       | Runs                                                          |
| ----------------------------------------------------------- | ------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------- |
| [`infra-diff.yml`](../.github/workflows/infra-diff.yml)     | pull request touching `infra/**`, `packages/contracts/**`, lockfile | `vars.AWS_PR_ROLE_ARN`     | `cdk diff --all --method=template` → job summary              |
| [`infra-deploy.yml`](../.github/workflows/infra-deploy.yml) | push to `main` on the same paths, or manual run                     | `vars.AWS_DEPLOY_ROLE_ARN` | infra tests, then `cdk deploy --all --require-approval never` |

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

Three AwsSolutions-IAM5 (wildcard) findings are acknowledged, each by its exact finding ID so a
new wildcard still fails synth (see `lib/ci-stack.ts`):

| Role   | Resource                                                          | Why                                                                                          |
| ------ | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| deploy | `arn:aws:iam::<account>:role/cdk-hnb659fds-*-<account>-us-east-1` | The wildcard is the bootstrap role name; deploy power is delegated to CDK's roles by design. |
| PR     | `arn:aws:bedrock:*::foundation-model/*`                           | Evals pick models at run time; cross-region inference profiles route to other US regions.    |
| PR     | `arn:aws:bedrock:us-east-1:<account>:inference-profile/*`         | Evals invoke models through this account's inference profiles.                               |
