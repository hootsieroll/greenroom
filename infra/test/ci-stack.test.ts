import { readFileSync } from "node:fs";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { PolicyStatement } from "aws-cdk-lib/aws-iam";
import { describe, expect, it } from "vitest";
import { buildApp } from "../lib/app.js";
import { BUDGET_LIMIT_USD } from "../lib/ci-stack.js";

const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const EMAIL = "budget-alerts@example.com";

// Synthesize with the same feature flags as `cdk synth`.
const cdkJson = JSON.parse(readFileSync(new URL("../cdk.json", import.meta.url), "utf8")) as {
  context: Record<string, unknown>;
};

function makeApp(context: Record<string, unknown> = {}): App {
  return new App({ context: { ...cdkJson.context, ...context } });
}

function synthCi(env: NodeJS.ProcessEnv = {}) {
  const app = makeApp();
  const { ci } = buildApp(app, {
    env: {
      CDK_DEFAULT_ACCOUNT: ACCOUNT,
      CDK_DEFAULT_REGION: REGION,
      GREENROOM_BUDGET_EMAIL: EMAIL,
      ...env,
    },
  });
  return { app, ci, template: Template.fromStack(ci) };
}

const { ci, template } = synthCi();

/** Find the single role with this RoleName and return its CloudFormation properties. */
function roleProps(roleName: string) {
  const roles = template.findResources("AWS::IAM::Role", { Properties: { RoleName: roleName } });
  const entries = Object.values(roles);
  expect(entries).toHaveLength(1);
  return (entries[0] as { Properties: Record<string, unknown> }).Properties;
}

function trustStatement(subject: string) {
  return [
    {
      Effect: "Allow",
      Action: "sts:AssumeRoleWithWebIdentity",
      Principal: { Federated: { Ref: template.getResourceId("AWS::IAM::OIDCProvider") } },
      Condition: {
        StringEquals: {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": subject,
        },
      },
    },
  ];
}

describe("GitHub OIDC provider", () => {
  it("is the native AWS::IAM::OIDCProvider for GitHub Actions with the STS audience", () => {
    template.resourceCountIs("AWS::IAM::OIDCProvider", 1);
    template.hasResourceProperties("AWS::IAM::OIDCProvider", {
      Url: "https://token.actions.githubusercontent.com",
      ClientIdList: ["sts.amazonaws.com"],
    });
    // The legacy construct uses a Lambda-backed custom resource; we must not.
    template.resourceCountIs("Custom::AWSCDKOpenIdConnectProvider", 0);
    template.resourceCountIs("AWS::Lambda::Function", 0);
  });
});

describe("deploy role", () => {
  const props = roleProps("greenroom-github-deploy");

  it("trusts only main of hootsieroll/greenroom, with exact aud and sub (no wildcards)", () => {
    expect(props.AssumeRolePolicyDocument).toEqual({
      Version: "2012-10-17",
      Statement: trustStatement("repo:hootsieroll@411764/greenroom@1486341837:ref:refs/heads/main"),
    });
  });

  it("can only assume this account's CDK bootstrap roles", () => {
    expect(props.Policies).toEqual([
      {
        PolicyName: "AssumeCdkBootstrapRoles",
        PolicyDocument: {
          Version: "2012-10-17",
          Statement: [
            {
              Sid: "AssumeCdkBootstrapRoles",
              Effect: "Allow",
              Action: "sts:AssumeRole",
              Resource: `arn:aws:iam::${ACCOUNT}:role/cdk-hnb659fds-*-${ACCOUNT}-${REGION}`,
            },
          ],
        },
      },
    ]);
    expect(props.ManagedPolicyArns).toBeUndefined();
    expect(props.PermissionsBoundary).toBeUndefined();
  });

  it("has a one-hour max session", () => {
    expect(props.MaxSessionDuration).toBe(3600);
  });
});

describe("PR role", () => {
  const props = roleProps("greenroom-github-pr");

  it("trusts only pull_request tokens from hootsieroll/greenroom, with exact aud and sub", () => {
    expect(props.AssumeRolePolicyDocument).toEqual({
      Version: "2012-10-17",
      Statement: trustStatement("repo:hootsieroll@411764/greenroom@1486341837:pull_request"),
    });
  });

  it("can only assume the CDK lookup role and invoke Bedrock models, nothing else", () => {
    expect(props.Policies).toEqual([
      {
        PolicyName: "PullRequestChecks",
        PolicyDocument: {
          Version: "2012-10-17",
          Statement: [
            {
              Sid: "AssumeCdkLookupRole",
              Effect: "Allow",
              Action: "sts:AssumeRole",
              Resource: `arn:aws:iam::${ACCOUNT}:role/cdk-hnb659fds-lookup-role-${ACCOUNT}-${REGION}`,
            },
            {
              Sid: "InvokeBedrockForEvals",
              Effect: "Allow",
              Action: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
              Resource: [
                "arn:aws:bedrock:*::foundation-model/*",
                `arn:aws:bedrock:${REGION}:${ACCOUNT}:inference-profile/*`,
              ],
            },
          ],
        },
      },
    ]);
    expect(props.ManagedPolicyArns).toBeUndefined();
    expect(props.MaxSessionDuration).toBe(3600);
  });
});

describe("IAM surface of the stack", () => {
  it("has exactly two roles and no separately attached policies", () => {
    template.resourceCountIs("AWS::IAM::Role", 2);
    template.resourceCountIs("AWS::IAM::Policy", 0);
    template.resourceCountIs("AWS::IAM::ManagedPolicy", 0);
  });

  it("exports both role ARNs", () => {
    template.hasOutput("DeployRoleArn", {
      Value: {
        "Fn::GetAtt": [
          template.getResourceId("AWS::IAM::Role", {
            Properties: { RoleName: "greenroom-github-deploy" },
          }),
          "Arn",
        ],
      },
    });
    template.hasOutput("PrRoleArn", {
      Value: {
        "Fn::GetAtt": [
          template.getResourceId("AWS::IAM::Role", {
            Properties: { RoleName: "greenroom-github-pr" },
          }),
          "Arn",
        ],
      },
    });
  });
});

describe("budget", () => {
  it("is a $25 monthly cost budget", () => {
    expect(BUDGET_LIMIT_USD).toBe(25);
    template.resourceCountIs("AWS::Budgets::Budget", 1);
    template.hasResourceProperties("AWS::Budgets::Budget", {
      Budget: {
        BudgetType: "COST",
        TimeUnit: "MONTHLY",
        BudgetLimit: { Amount: 25, Unit: "USD" },
      },
    });
  });

  it("emails at 50/80/100% actual and 100% forecasted", () => {
    const budget = Object.values(template.findResources("AWS::Budgets::Budget"))[0] as {
      Properties: {
        NotificationsWithSubscribers: {
          Notification: Record<string, unknown>;
          Subscribers: unknown[];
        }[];
      };
    };
    const notifications = budget.Properties.NotificationsWithSubscribers;
    expect(
      notifications.map((n) => [n.Notification.NotificationType, n.Notification.Threshold]),
    ).toEqual([
      ["ACTUAL", 50],
      ["ACTUAL", 80],
      ["ACTUAL", 100],
      ["FORECASTED", 100],
    ]);
    for (const n of notifications) {
      expect(n.Notification).toMatchObject({
        ComparisonOperator: "GREATER_THAN",
        ThresholdType: "PERCENTAGE",
      });
      expect(n.Subscribers).toEqual([{ SubscriptionType: "EMAIL", Address: EMAIL }]);
    }
  });
});

describe("budget email", () => {
  it("fails synth with a clear message when neither context nor env sets it", () => {
    expect(() => buildApp(makeApp(), { env: { CDK_DEFAULT_ACCOUNT: ACCOUNT } })).toThrow(
      /No budget alert email\. Set GREENROOM_BUDGET_EMAIL=.* or pass -c budgetEmail=/,
    );
  });

  it("rejects a blank value", () => {
    expect(() => buildApp(makeApp(), { env: { GREENROOM_BUDGET_EMAIL: "  " } })).toThrow(
      /No budget alert email/,
    );
  });

  it("reads the email from context budgetEmail, ahead of the environment", () => {
    const { ci: stack } = buildApp(makeApp({ budgetEmail: "from-context@example.com" }), {
      env: { GREENROOM_BUDGET_EMAIL: "from-env@example.com" },
    });
    Template.fromStack(stack).hasResourceProperties("AWS::Budgets::Budget", {
      NotificationsWithSubscribers: Match.arrayWith([
        Match.objectLike({
          Subscribers: [{ SubscriptionType: "EMAIL", Address: "from-context@example.com" }],
        }),
      ]),
    });
  });
});

describe("app", () => {
  it("tags every taggable resource project=greenroom", () => {
    for (const type of ["AWS::IAM::OIDCProvider", "AWS::IAM::Role"]) {
      for (const resource of Object.values(template.findResources(type))) {
        expect((resource as { Properties: { Tags: unknown } }).Properties.Tags).toContainEqual({
          Key: "project",
          Value: "greenroom",
        });
      }
    }
    template.hasResourceProperties("AWS::Budgets::Budget", {
      ResourceTags: Match.arrayWith([{ Key: "project", Value: "greenroom" }]),
    });
  });

  it("enables termination protection and targets us-east-1", () => {
    expect(ci.terminationProtection).toBe(true);
    expect(ci.region).toBe(REGION);
    expect(ci.account).toBe(ACCOUNT);
  });

  it("refuses any region other than us-east-1", () => {
    expect(() =>
      buildApp(makeApp(), {
        env: { CDK_DEFAULT_REGION: "us-west-2", GREENROOM_BUDGET_EMAIL: EMAIL },
      }),
    ).toThrow(/us-east-1 only/);
  });

  it("synthesizes without an account (env-agnostic), cdk-nag acknowledgments included", () => {
    const app = makeApp();
    buildApp(app, { env: { GREENROOM_BUDGET_EMAIL: EMAIL } });
    expect(() => app.synth()).not.toThrow();
  });
});

describe("cdk-nag (AwsSolutions)", () => {
  it("passes with only the three acknowledged wildcards", () => {
    const { app } = synthCi();
    expect(() => app.synth()).not.toThrow();
  });

  it("still fails synth when a new, unacknowledged wildcard is added", () => {
    const app = makeApp();
    const { ci: stack } = buildApp(app, {
      env: { CDK_DEFAULT_ACCOUNT: ACCOUNT, GREENROOM_BUDGET_EMAIL: EMAIL },
    });
    stack.prRole.addToPrincipalPolicy(
      new PolicyStatement({ actions: ["s3:GetObject"], resources: ["*"] }),
    );
    expect(() => app.synth()).toThrow(
      /wildcard permissions[\s\S]*GreenroomCi\/GitHubPrRole\/DefaultPolicy/,
    );
  });
});
