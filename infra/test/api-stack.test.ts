import { readFileSync } from "node:fs";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { API_MEMORY_MB, THROTTLE } from "../lib/api-stack.js";
import { buildApp } from "../lib/app.js";
import { APP_DB_USER, DATABASE_NAME } from "../lib/data-stack.js";

const ENV = {
  CDK_DEFAULT_ACCOUNT: "123456789012",
  CDK_DEFAULT_REGION: "us-east-1",
  GREENROOM_BUDGET_EMAIL: "ci@example.com",
};
const cdkJson = JSON.parse(readFileSync(new URL("../cdk.json", import.meta.url), "utf8")) as {
  context: Record<string, unknown>;
};

const { api } = buildApp(new App({ context: cdkJson.context }), { env: ENV });
const template = Template.fromStack(api);

type Resource = { Properties: Record<string, unknown> };
const only = (type: string): Resource => {
  const all = Object.values(template.findResources(type)) as Resource[];
  expect(all).toHaveLength(1);
  return all[0] as Resource;
};

describe("GreenroomApi", () => {
  it("runs one arm64 Node.js 24 Lambda from the api bundle", () => {
    const fn = only("AWS::Lambda::Function").Properties;
    expect(fn).toMatchObject({
      Runtime: "nodejs24.x",
      Architectures: ["arm64"],
      Handler: "index.handler",
      MemorySize: API_MEMORY_MB,
      Timeout: 29,
    });
  });

  it("puts the Lambda in the isolated subnets with only the database client security group", () => {
    const fn = only("AWS::Lambda::Function").Properties as {
      VpcConfig: { SubnetIds: unknown[]; SecurityGroupIds: unknown[] };
    };
    expect(fn.VpcConfig.SubnetIds).toHaveLength(2);
    expect(fn.VpcConfig.SecurityGroupIds).toHaveLength(1);
    expect(JSON.stringify(fn.VpcConfig.SecurityGroupIds)).toContain("DbClientSecurityGroup");
  });

  it("connects as greenroom_app over verified TLS, with no password or secret", () => {
    const fn = only("AWS::Lambda::Function").Properties as {
      Environment: { Variables: Record<string, unknown> };
    };
    expect(fn.Environment.Variables).toMatchObject({
      DB_USER: APP_DB_USER,
      DB_NAME: DATABASE_NAME,
      DB_PORT: "5432",
      NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
    });
    expect(Object.keys(fn.Environment.Variables)).not.toContain("DATABASE_URL");
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: "rds-db:connect",
            Effect: "Allow",
            Resource: Match.objectLike({
              "Fn::Join": Match.arrayWith([Match.arrayWith([`/${APP_DB_USER}`])]),
            }),
          }),
        ]),
      },
    });
    expect(JSON.stringify(template.toJSON())).not.toContain("secretsmanager:GetSecretValue");
  });

  it("serves GET, HEAD and OPTIONS on every path, and nothing else", () => {
    const routes = Object.values(template.findResources("AWS::ApiGatewayV2::Route")).map(
      (r) => (r as Resource).Properties.RouteKey,
    );
    expect(routes.sort()).toEqual(["GET /{proxy+}", "HEAD /{proxy+}", "OPTIONS /{proxy+}"]);
  });

  it("throttles the default stage and writes JSON access logs", () => {
    const stage = only("AWS::ApiGatewayV2::Stage").Properties as {
      StageName: string;
      AutoDeploy: boolean;
      DefaultRouteSettings: { ThrottlingRateLimit: number; ThrottlingBurstLimit: number };
      AccessLogSettings: { Format: string };
    };
    expect(stage.StageName).toBe("$default");
    expect(stage.AutoDeploy).toBe(true);
    expect(stage.DefaultRouteSettings).toMatchObject({
      ThrottlingRateLimit: THROTTLE.rateLimit,
      ThrottlingBurstLimit: THROTTLE.burstLimit,
    });
    expect(JSON.parse(stage.AccessLogSettings.Format)).toMatchObject({
      requestId: "$context.requestId",
      status: "$context.status",
    });
  });

  it("keeps function and access logs for 30 days", () => {
    const groups = Object.values(template.findResources("AWS::Logs::LogGroup"));
    expect(groups).toHaveLength(2);
    for (const g of groups) expect((g as Resource).Properties.RetentionInDays).toBe(30);
  });

  it("outputs the API URL", () => {
    template.hasOutput("ApiUrl", {});
  });
});
