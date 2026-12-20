import { readFileSync } from "node:fs";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { buildApp } from "../lib/app.js";
import { INGEST_METRIC_NAMESPACE } from "../lib/ingest-alerts.js";
import { RUNNER_USER_NAME } from "../lib/ingest-runner-stack.js";

const cdkJson = JSON.parse(readFileSync(new URL("../cdk.json", import.meta.url), "utf8")) as {
  context: Record<string, unknown>;
};
const { data, ingest, ingestRunner } = buildApp(new App({ context: cdkJson.context }), {
  env: {
    CDK_DEFAULT_ACCOUNT: "123456789012",
    CDK_DEFAULT_REGION: "us-east-1",
    GREENROOM_BUDGET_EMAIL: "ci@example.com",
  },
});
const template = Template.fromStack(ingestRunner);

const output = (StackName: string, OutputName: string) => ({
  "Fn::GetStackOutput": { StackName, OutputName },
});
const bucket = output("GreenroomData", "ArtifactsBucketName");

describe("GreenroomIngestRunner", () => {
  it("creates one user and one policy, with no access key, password or group", () => {
    const types = Object.values(template.toJSON().Resources as Record<string, { Type: string }>)
      .map((r) => r.Type)
      .filter((type) => type !== "AWS::CDK::Metadata");
    expect(types.sort()).toEqual(["AWS::IAM::Policy", "AWS::IAM::User"]);
    const [user] = Object.values(template.findResources("AWS::IAM::User"));
    expect(user?.Properties).toEqual({
      UserName: RUNNER_USER_NAME,
      Tags: [{ Key: "project", Value: "greenroom" }],
    });
  });

  it("may only call the ingest tools, keep snapshots and report successful passes", () => {
    const [policy] = Object.values(template.findResources("AWS::IAM::Policy"));
    expect(policy?.Properties.Users).toEqual([{ Ref: template.getResourceId("AWS::IAM::User") }]);
    expect(policy?.Properties.PolicyDocument.Statement).toEqual([
      {
        Sid: "CallIngestTools",
        Effect: "Allow",
        Action: "bedrock-agentcore:InvokeGateway",
        Resource: output("GreenroomIngest", "GatewayArn"),
      },
      {
        Sid: "ReadAndWriteSnapshots",
        Effect: "Allow",
        Action: ["s3:GetObject", "s3:PutObject"],
        Resource: { "Fn::Join": ["", ["arn:aws:s3:::", bucket, "/snapshots/*"]] },
      },
      {
        Sid: "TellMissingSnapshotsFromForbiddenOnes",
        Effect: "Allow",
        Action: "s3:ListBucket",
        Resource: { "Fn::Join": ["", ["arn:aws:s3:::", bucket]] },
      },
      {
        Sid: "ReportSuccessfulPasses",
        Effect: "Allow",
        Action: "cloudwatch:PutMetricData",
        Resource: "*",
        Condition: { StringEquals: { "cloudwatch:namespace": INGEST_METRIC_NAMESPACE } },
      },
    ]);
  });

  it("reads outputs the other stacks really have", () => {
    Template.fromStack(data).hasOutput("ArtifactsBucketName", {});
    Template.fromStack(ingest).hasOutput("GatewayArn", {});
  });
});
