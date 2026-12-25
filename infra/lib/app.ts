import { App, Tags, Validations } from "aws-cdk-lib";
import { AwsSolutionsChecks } from "cdk-nag";
import { GreenroomApiStack } from "./api-stack.js";
import { GreenroomCiStack } from "./ci-stack.js";
import { GreenroomDataStack } from "./data-stack.js";
import { GreenroomIngestRunnerStack } from "./ingest-runner-stack.js";
import { GreenroomIngestStack } from "./ingest-stack.js";
import { GreenroomWebStack } from "./web-stack.js";

export const REGION = "us-east-1";
/** The website's address. */
export const WEB_DOMAIN_NAME = "greenroom.jayhoots.com";
export const BUDGET_EMAIL_CONTEXT_KEY = "budgetEmail";
export const BUDGET_EMAIL_ENV_VAR = "GREENROOM_BUDGET_EMAIL";

export interface BuildAppOptions {
  /** Environment to read GREENROOM_BUDGET_EMAIL and CDK_DEFAULT_* from. Defaults to process.env. */
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * The budget alert address comes from `-c budgetEmail=…` or GREENROOM_BUDGET_EMAIL,
 * never from the repo (it is public).
 */
export function resolveBudgetEmail(app: App, env: NodeJS.ProcessEnv): string {
  const fromContext: unknown = app.node.tryGetContext(BUDGET_EMAIL_CONTEXT_KEY);
  const email = (typeof fromContext === "string" ? fromContext : env[BUDGET_EMAIL_ENV_VAR])?.trim();
  if (!email) {
    throw new Error(
      `No budget alert email. Set ${BUDGET_EMAIL_ENV_VAR}=you@example.com or pass ` +
        `-c ${BUDGET_EMAIL_CONTEXT_KEY}=you@example.com (it is not stored in the repo).`,
    );
  }
  return email;
}

/** Adds every Greenroom stack to `app`. Shared by bin/greenroom.ts and the tests. */
export function buildApp(
  app: App,
  options: BuildAppOptions = {},
): {
  ci: GreenroomCiStack;
  data: GreenroomDataStack;
  api: GreenroomApiStack;
  ingest: GreenroomIngestStack;
  ingestRunner: GreenroomIngestRunnerStack;
  web: GreenroomWebStack;
} {
  const env = options.env ?? process.env;

  const region = env.CDK_DEFAULT_REGION ?? REGION;
  if (region !== REGION) {
    throw new Error(`Greenroom deploys to ${REGION} only; the CLI resolved region ${region}.`);
  }
  // Account comes from the caller's credentials (--profile greenroom); it is
  // never written in the repo. Without credentials the stack is env-agnostic.
  const stackEnv = { account: env.CDK_DEFAULT_ACCOUNT || undefined, region };

  const budgetEmail = resolveBudgetEmail(app, env);

  const ci = new GreenroomCiStack(app, "GreenroomCi", {
    env: stackEnv,
    description:
      "Greenroom CI: GitHub OIDC provider, deploy and PR roles, monthly budget (ADR-001).",
    budgetEmail,
  });

  const data = new GreenroomDataStack(app, "GreenroomData", {
    env: stackEnv,
    description:
      "Greenroom data: isolated VPC (no NAT), Aurora PostgreSQL Serverless v2, artifacts bucket (ADR-003).",
  });

  const api = new GreenroomApiStack(app, "GreenroomApi", {
    env: stackEnv,
    description: "Greenroom API: NestJS REST Lambda in the VPC behind an HTTP API (ADR-001).",
    data,
  });

  const ingest = new GreenroomIngestStack(app, "GreenroomIngest", {
    env: stackEnv,
    description:
      "Greenroom ingest: AgentCore Gateway (MCP tools), candidates queue + DLQ, ingest worker, alarms (ADR-001).",
    data,
    alertEmail: budgetEmail,
  });

  const ingestRunner = new GreenroomIngestRunnerStack(app, "GreenroomIngestRunner", {
    env: stackEnv,
    description:
      "Greenroom ingest runner: limited IAM user for the daily job on the Mac mini (ADR-011).",
    data,
    ingest,
  });

  const web = new GreenroomWebStack(app, "GreenroomWeb", {
    env: stackEnv,
    description:
      "Greenroom web: Next.js static export in a private S3 bucket behind CloudFront (ADR-004).",
    domainName: WEB_DOMAIN_NAME,
  });

  Tags.of(app).add("project", "greenroom");
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));

  return { ci, data, api, ingest, ingestRunner, web };
}
