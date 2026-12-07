import { CfnOutput, Duration, Stack, Token, Validations, type StackProps } from "aws-cdk-lib";
import { CfnBudget } from "aws-cdk-lib/aws-budgets";
import {
  Effect,
  OidcProviderNative,
  OpenIdConnectPrincipal,
  PolicyDocument,
  PolicyStatement,
  Role,
} from "aws-cdk-lib/aws-iam";
import type { Construct } from "constructs";

/** GitHub Actions' OIDC issuer and the audience aws-actions/configure-aws-credentials requests. */
export const GITHUB_OIDC_HOST = "token.actions.githubusercontent.com";
export const GITHUB_OIDC_AUDIENCE = "sts.amazonaws.com";

/** The only repository allowed to assume the CI roles (by name, for descriptions). */
export const GITHUB_REPO = "hootsieroll/greenroom";

/**
 * The same repository in GitHub's immutable subject form
 * `owner@<owner id>/repo@<repo id>`. The repo uses immutable OIDC subjects, so a renamed
 * or re-created repository with the same name gets a different `sub` and is not trusted.
 * The numeric IDs are public (`gh api repos/hootsieroll/greenroom --jq .id`).
 */
export const GITHUB_REPO_SUBJECT = "hootsieroll@411764/greenroom@1486341837";

/** `sub` claims GitHub puts in the OIDC token (immutable subject, no environments). */
export const DEPLOY_SUBJECT = `repo:${GITHUB_REPO_SUBJECT}:ref:refs/heads/main`;
export const PR_SUBJECT = `repo:${GITHUB_REPO_SUBJECT}:pull_request`;

/** Monthly cost budget, ADR-001 "Cost". */
export const BUDGET_LIMIT_USD = 25;

/** CDK's default bootstrap qualifier (`cdk bootstrap` without --qualifier). */
const BOOTSTRAP_QUALIFIER = "hnb659fds";

export interface GreenroomCiStackProps extends StackProps {
  /** Where AWS Budgets sends alerts. Never committed: the repo is public. */
  readonly budgetEmail: string;
}

/**
 * GitHub Actions access to AWS and the account's cost guard rail:
 * an OIDC provider for GitHub, a deploy role for `main`, a read-mostly role for
 * pull requests, and a $25/month budget with email alerts.
 *
 * The deploy role holds no deploy permissions of its own. It may only assume the
 * CDK bootstrap roles, so what CI can change is exactly what `cdk deploy` can.
 */
export class GreenroomCiStack extends Stack {
  readonly deployRole: Role;
  readonly prRole: Role;

  constructor(scope: Construct, id: string, props: GreenroomCiStackProps) {
    super(scope, id, { terminationProtection: true, ...props });

    if (!props.budgetEmail.trim()) {
      throw new Error("GreenroomCiStack: budgetEmail must be a non-empty email address.");
    }

    const github = new OidcProviderNative(this, "GitHubOidcProvider", {
      url: `https://${GITHUB_OIDC_HOST}`,
      clientIds: [GITHUB_OIDC_AUDIENCE],
      // No thumbprints: IAM validates GitHub's certificate against its own
      // trusted CA store and ignores thumbprints for this provider.
    });

    const githubPrincipal = (subject: string) =>
      new OpenIdConnectPrincipal(github, {
        StringEquals: {
          [`${GITHUB_OIDC_HOST}:aud`]: GITHUB_OIDC_AUDIENCE,
          [`${GITHUB_OIDC_HOST}:sub`]: subject,
        },
      });

    const bootstrapRoleArn = (name: string) =>
      `arn:${this.partition}:iam::${this.account}:role/cdk-${BOOTSTRAP_QUALIFIER}-${name}-${this.account}-${this.region}`;
    const bootstrapRolesArn = bootstrapRoleArn("*");
    const foundationModelsArn = `arn:${this.partition}:bedrock:*::foundation-model/*`;
    const inferenceProfilesArn = `arn:${this.partition}:bedrock:${this.region}:${this.account}:inference-profile/*`;

    // ---- Deploy role: main branch only ----
    this.deployRole = new Role(this, "GitHubDeployRole", {
      roleName: "greenroom-github-deploy",
      description: `GitHub Actions deploys from ${GITHUB_REPO}@main. Can only assume the CDK bootstrap roles.`,
      assumedBy: githubPrincipal(DEPLOY_SUBJECT),
      maxSessionDuration: Duration.hours(1),
      inlinePolicies: {
        AssumeCdkBootstrapRoles: new PolicyDocument({
          statements: [
            new PolicyStatement({
              sid: "AssumeCdkBootstrapRoles",
              effect: Effect.ALLOW,
              actions: ["sts:AssumeRole"],
              resources: [bootstrapRolesArn],
            }),
          ],
        }),
      },
    });

    // ---- PR role: pull requests, `cdk diff` and agent evals ----
    this.prRole = new Role(this, "GitHubPrRole", {
      roleName: "greenroom-github-pr",
      description: `GitHub Actions pull-request checks for ${GITHUB_REPO}: cdk diff (lookup role) and Bedrock evals.`,
      assumedBy: githubPrincipal(PR_SUBJECT),
      maxSessionDuration: Duration.hours(1),
      inlinePolicies: {
        PullRequestChecks: new PolicyDocument({
          statements: [
            new PolicyStatement({
              sid: "AssumeCdkLookupRole",
              effect: Effect.ALLOW,
              actions: ["sts:AssumeRole"],
              resources: [bootstrapRoleArn("lookup-role")],
            }),
            new PolicyStatement({
              sid: "InvokeBedrockForEvals",
              effect: Effect.ALLOW,
              actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
              resources: [
                // Cross-region inference profiles route to foundation models in
                // other US regions, so the model ARN's region is a wildcard.
                foundationModelsArn,
                inferenceProfilesArn,
              ],
            }),
          ],
        }),
      },
    });

    // ---- Budget ----
    const subscribers = [{ subscriptionType: "EMAIL", address: props.budgetEmail }];
    const alert = (notificationType: "ACTUAL" | "FORECASTED", threshold: number) => ({
      notification: {
        notificationType,
        comparisonOperator: "GREATER_THAN",
        threshold,
        thresholdType: "PERCENTAGE",
      },
      subscribers,
    });

    new CfnBudget(this, "MonthlyBudget", {
      budget: {
        budgetName: "greenroom-monthly",
        budgetType: "COST",
        timeUnit: "MONTHLY",
        budgetLimit: { amount: BUDGET_LIMIT_USD, unit: "USD" },
      },
      notificationsWithSubscribers: [
        alert("ACTUAL", 50),
        alert("ACTUAL", 80),
        alert("ACTUAL", 100),
        alert("FORECASTED", 100),
      ],
    });

    new CfnOutput(this, "DeployRoleArn", {
      description: "Set as GitHub repo variable AWS_DEPLOY_ROLE_ARN",
      value: this.deployRole.roleArn,
    });
    new CfnOutput(this, "PrRoleArn", {
      description: "Set as GitHub repo variable AWS_PR_ROLE_ARN",
      value: this.prRole.roleArn,
    });

    // ---- cdk-nag: acknowledge exactly the three intended wildcards ----
    // Each finding is acknowledged by its granular ID, so any new wildcard
    // added to these roles still fails synth.
    Validations.of(this.deployRole).acknowledge({
      id: this.wildcardFinding(bootstrapRolesArn),
      reason:
        "The wildcard is the bootstrap role name (deploy, file-publishing, image-publishing, lookup), pinned to this account, region and the default qualifier. All deploy power is delegated to CDK's bootstrap roles by design.",
    });
    Validations.of(this.prRole).acknowledge({
      id: this.wildcardFinding(foundationModelsArn),
      reason:
        "Evals pick models at run time; only InvokeModel actions are granted. Cross-region inference profiles route to models in other US regions, hence the region wildcard.",
    });
    Validations.of(this.prRole).acknowledge({
      id: this.wildcardFinding(inferenceProfilesArn),
      reason:
        "Evals invoke models through this account's inference profiles in this region; only InvokeModel actions are granted.",
    });
  }

  /** The ID cdk-nag gives an AwsSolutions-IAM5 finding for `resource`, with unresolved pseudo parameters as it renders them. */
  private wildcardFinding(resource: string): string {
    const pseudo: [string, string][] = [
      [this.partition, "<AWS::Partition>"],
      [this.account, "<AWS::AccountId>"],
      [this.region, "<AWS::Region>"],
    ];
    let rendered = resource;
    for (const [value, placeholder] of pseudo) {
      if (Token.isUnresolved(value)) rendered = rendered.split(value).join(placeholder);
    }
    return `AwsSolutions-IAM5[Resource::${rendered}]`;
  }
}
