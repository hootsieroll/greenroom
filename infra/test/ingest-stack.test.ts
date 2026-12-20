import { readFileSync } from "node:fs";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { buildApp } from "../lib/app.js";
import { APP_DB_USER } from "../lib/data-stack.js";
import {
  INGEST_METRIC_NAMESPACE,
  NO_SUCCESS_ALARM_HOURS,
  PASS_SUCCEEDED_METRIC,
} from "../lib/ingest-alerts.js";
import {
  GATEWAY_NAME,
  MAX_RECEIVE_COUNT,
  TOOLS,
  WORKER_BATCH_SIZE,
  WORKER_MAX_CONCURRENCY,
  toolDefinition,
  type ToolName,
} from "../lib/ingest-stack.js";

const ENV = {
  CDK_DEFAULT_ACCOUNT: "123456789012",
  CDK_DEFAULT_REGION: "us-east-1",
  GREENROOM_BUDGET_EMAIL: "ci@example.com",
};
const cdkJson = JSON.parse(readFileSync(new URL("../cdk.json", import.meta.url), "utf8")) as {
  context: Record<string, unknown>;
};

const { ingest } = buildApp(new App({ context: cdkJson.context }), { env: ENV });
const template = Template.fromStack(ingest);

type Resource = { Properties: Record<string, unknown>; DependsOn?: string[] };
const resources = (type: string) =>
  Object.entries(template.findResources(type)) as [string, Resource][];
const functionNamed = (logicalPrefix: string): Resource => {
  const found = resources("AWS::Lambda::Function").filter(([id]) => id.startsWith(logicalPrefix));
  expect(found).toHaveLength(1);
  return (found[0] as [string, Resource])[1];
};
type VpcConfig = { SubnetIds: unknown[]; SecurityGroupIds: unknown[] };

describe("GreenroomIngest", () => {
  it("has five arm64 Node.js 24 Lambdas, one per apps/api bundle", () => {
    const fns = resources("AWS::Lambda::Function").map(([, r]) => r.Properties);
    expect(fns).toHaveLength(5);
    for (const fn of fns) {
      expect(fn).toMatchObject({
        Runtime: "nodejs24.x",
        Architectures: ["arm64"],
        Handler: "index.handler",
      });
    }
  });

  it("puts the database tools and the worker in the VPC with only the database client group", () => {
    for (const prefix of [
      "LookupEventsFunction",
      "GetSourcesFunction",
      "RecordSourceFetchFunction",
      "IngestWorkerFunction",
    ]) {
      const fn = functionNamed(prefix).Properties as {
        VpcConfig: VpcConfig;
        Environment: { Variables: Record<string, unknown> };
      };
      expect(fn.VpcConfig.SubnetIds).toHaveLength(2);
      expect(fn.VpcConfig.SecurityGroupIds).toHaveLength(1);
      expect(JSON.stringify(fn.VpcConfig.SecurityGroupIds)).toContain("DbClientSecurityGroup");
      expect(fn.Environment.Variables).toMatchObject({
        DB_USER: APP_DB_USER,
        NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
      });
    }
  });

  it("runs submit_event_candidates outside the VPC, with no database access", () => {
    const fn = functionNamed("SubmitEventCandidatesFunction").Properties;
    expect(fn.VpcConfig).toBeUndefined();
    expect(JSON.stringify(fn.Environment)).toContain("QUEUE_URL");
    expect(JSON.stringify(fn.Environment)).not.toContain("DB_HOST");
  });

  it("grants rds-db:connect as greenroom_app to the four database Lambdas, and no secret", () => {
    const connects = resources("AWS::IAM::Policy").filter(([, r]) =>
      JSON.stringify(r.Properties.PolicyDocument).includes("rds-db:connect"),
    );
    expect(connects).toHaveLength(4);
    for (const [, r] of connects) {
      expect(JSON.stringify(r.Properties.PolicyDocument)).toContain(`/${APP_DB_USER}`);
    }
    expect(JSON.stringify(template.toJSON())).not.toContain("secretsmanager:GetSecretValue");
  });

  it("encrypts both queues, enforces TLS and redrives to the DLQ", () => {
    const queues = resources("AWS::SQS::Queue").map(([, r]) => r.Properties);
    expect(queues).toHaveLength(2);
    for (const q of queues) expect(q.SqsManagedSseEnabled).toBe(true);
    const main = queues.find((q) => q.RedrivePolicy) as {
      RedrivePolicy: { maxReceiveCount: number };
      VisibilityTimeout: number;
    };
    expect(main.RedrivePolicy.maxReceiveCount).toBe(MAX_RECEIVE_COUNT);
    expect(main.VisibilityTimeout).toBeGreaterThanOrEqual(6 * 120);
    template.resourceCountIs("AWS::SQS::QueuePolicy", 2);
    template.hasResourceProperties("AWS::SQS::QueuePolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: "Deny",
            Condition: { Bool: { "aws:SecureTransport": "false" } },
          }),
        ]),
      },
    });
  });

  it("feeds the worker from the queue with partial batch failures and capped concurrency", () => {
    template.resourceCountIs("AWS::Lambda::EventSourceMapping", 1);
    template.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      BatchSize: WORKER_BATCH_SIZE,
      FunctionResponseTypes: ["ReportBatchItemFailures"],
      ScalingConfig: { MaximumConcurrency: WORKER_MAX_CONCURRENCY },
    });
  });

  it("lets only the submit Lambda send to the queue", () => {
    const senders = resources("AWS::IAM::Policy").filter(([, r]) =>
      JSON.stringify(r.Properties.PolicyDocument).includes("sqs:SendMessage"),
    );
    expect(senders).toHaveLength(1);
    expect(JSON.stringify(senders[0]?.[1].Properties.Roles)).toContain(
      "SubmitEventCandidatesFunction",
    );
  });

  it("serves the four tools from an MCP Gateway with IAM inbound auth", () => {
    template.resourceCountIs("AWS::BedrockAgentCore::Gateway", 1);
    template.hasResourceProperties("AWS::BedrockAgentCore::Gateway", {
      Name: GATEWAY_NAME,
      ProtocolType: "MCP",
      // AWS refuses to create a Gateway whose MCP configuration is empty.
      ProtocolConfiguration: { Mcp: { SupportedVersions: ["2025-11-25", "2025-06-18"] } },
      AuthorizerType: "AWS_IAM",
    });
    const targets = resources("AWS::BedrockAgentCore::GatewayTarget").map(([, r]) => r.Properties);
    expect(targets.map((t) => t.Name).sort()).toEqual(Object.values(TOOLS).sort());
    const toolNames = targets.map(
      (t) =>
        (
          t as {
            TargetConfiguration: {
              Mcp: { Lambda: { ToolSchema: { InlinePayload: { Name: string }[] } } };
            };
          }
        ).TargetConfiguration.Mcp.Lambda.ToolSchema.InlinePayload[0]?.Name,
    );
    expect(toolNames.sort()).toEqual(Object.keys(TOOLS).sort());
  });

  it("lets the Gateway invoke the tool Lambdas and nothing else", () => {
    const [policyId, policy] = resources("AWS::IAM::Policy").find(([id]) =>
      id.startsWith("ToolsGatewayServiceRole"),
    ) as [string, Resource];
    const statements = (policy.Properties.PolicyDocument as { Statement: { Action: string }[] })
      .Statement;
    expect(statements.map((s) => s.Action)).toEqual(["lambda:InvokeFunction"]);
    expect(JSON.stringify(statements)).not.toContain("IngestWorkerFunction");
    for (const [, target] of resources("AWS::BedrockAgentCore::GatewayTarget")) {
      expect(target.DependsOn).toContain(policyId); // permission first, then the target
    }
  });

  it("keeps every log group for 30 days", () => {
    const groups = resources("AWS::Logs::LogGroup");
    expect(groups).toHaveLength(5);
    for (const [, g] of groups) expect(g.Properties.RetentionInDays).toBe(30);
  });
});

describe("GreenroomIngest alarms", () => {
  const topicId = template.getResourceId("AWS::SNS::Topic");
  const alarms = resources("AWS::CloudWatch::Alarm");

  it("emails the budget address through one TLS-only topic", () => {
    expect(resources("AWS::SNS::Topic")).toHaveLength(1);
    template.resourceCountIs("AWS::SNS::Subscription", 1);
    template.hasResourceProperties("AWS::SNS::Subscription", {
      Protocol: "email",
      Endpoint: ENV.GREENROOM_BUDGET_EMAIL,
      TopicArn: { Ref: topicId },
    });
    template.hasResourceProperties("AWS::SNS::TopicPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: "Deny",
            Condition: { Bool: { "aws:SecureTransport": "false" } },
          }),
        ]),
      },
    });
  });

  it("has two standard-resolution alarms, both emailing on ALARM and on OK", () => {
    expect(alarms).toHaveLength(2); // the free tier covers 10
    for (const [, alarm] of alarms) {
      expect(alarm.Properties.AlarmActions).toEqual([{ Ref: topicId }]);
      expect(alarm.Properties.OKActions).toEqual([{ Ref: topicId }]);
      expect(alarm.Properties.Period as number).toBeGreaterThanOrEqual(60);
    }
  });

  it("alarms after 30 hours with no successful pass, counting silence as failure", () => {
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: "greenroom-ingest-no-successful-pass",
      Namespace: INGEST_METRIC_NAMESPACE,
      MetricName: PASS_SUCCEEDED_METRIC,
      Statistic: "Sum",
      Period: 3600,
      EvaluationPeriods: NO_SUCCESS_ALARM_HOURS,
      DatapointsToAlarm: NO_SUCCESS_ALARM_HOURS,
      Threshold: 1,
      ComparisonOperator: "LessThanThreshold",
      TreatMissingData: "breaching",
    });
    expect(NO_SUCCESS_ALARM_HOURS).toBe(30);
    // CloudWatch's limit for alarms with periods of an hour or more: 7 days in all.
    expect(NO_SUCCESS_ALARM_HOURS * 3600).toBeLessThanOrEqual(7 * 24 * 3600);
  });

  it("alarms on any message in the dead-letter queue", () => {
    const dlqId = resources("AWS::SQS::Queue").find(([id]) => id.startsWith("CandidatesDlq"))?.[0];
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: "greenroom-ingest-dead-letters",
      Namespace: "AWS/SQS",
      MetricName: "ApproximateNumberOfMessagesVisible",
      Dimensions: [{ Name: "QueueName", Value: { "Fn::GetAtt": [dlqId, "QueueName"] } }],
      Statistic: "Maximum",
      Threshold: 1,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
      TreatMissingData: "notBreaching",
    });
  });
});

describe("tool schemas from the contract", () => {
  it.each(Object.keys(TOOLS) as ToolName[])("%s keeps the contract's properties", (tool) => {
    const emitted = JSON.parse(
      readFileSync(
        new URL(`../../packages/contracts/schema/tools/${tool}.input.schema.json`, import.meta.url),
        "utf8",
      ),
    ) as { properties: Record<string, unknown>; required?: string[] };
    const def = toolDefinition(tool);
    expect(def.name).toBe(tool);
    expect(Object.keys(def.inputSchema.properties ?? {})).toEqual(Object.keys(emitted.properties));
    expect(def.inputSchema.required ?? []).toEqual(emitted.required ?? []);
  });

  it("folds enums and constants into descriptions", () => {
    const candidate =
      toolDefinition("submit_event_candidates").inputSchema.properties?.candidates?.items;
    expect(candidate?.properties?.status?.description).toContain('"cancelled"');
    expect(candidate?.properties?.schemaVersion?.description).toContain('Always "1"');
  });
});
