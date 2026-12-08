import { readFileSync } from "node:fs";
import { App, Stack, Validations } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { Function as LambdaFunction, Code, Runtime } from "aws-cdk-lib/aws-lambda";
import { describe, expect, it } from "vitest";
import { buildApp } from "../lib/app.js";
import {
  APP_DB_USER,
  AVAILABILITY_ZONES,
  BACKUP_RETENTION_DAYS,
  DATABASE_NAME,
  MAX_ACU,
  MIN_ACU,
} from "../lib/data-stack.js";

const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const ENV = {
  CDK_DEFAULT_ACCOUNT: ACCOUNT,
  CDK_DEFAULT_REGION: REGION,
  GREENROOM_BUDGET_EMAIL: "ci@example.com",
};

const cdkJson = JSON.parse(readFileSync(new URL("../cdk.json", import.meta.url), "utf8")) as {
  context: Record<string, unknown>;
};
const makeApp = () => new App({ context: cdkJson.context });

function synthData() {
  const app = makeApp();
  const { data } = buildApp(app, { env: ENV });
  return { app, data, template: Template.fromStack(data) };
}

const { data, template } = synthData();

type Resource = { Properties: Record<string, unknown> };
const only = (type: string): Resource => {
  const all = Object.values(template.findResources(type)) as Resource[];
  expect(all).toHaveLength(1);
  return all[0] as Resource;
};

describe("VPC", () => {
  it("has no NAT gateway, internet gateway or egress-only gateway", () => {
    for (const type of [
      "AWS::EC2::NatGateway",
      "AWS::EC2::InternetGateway",
      "AWS::EC2::VPCGatewayAttachment",
      "AWS::EC2::EgressOnlyInternetGateway",
      "AWS::EC2::EIP",
    ]) {
      template.resourceCountIs(type, 0);
    }
  });

  it("has exactly two subnets, both private isolated, in two AZs, with no public IPs", () => {
    const subnets = Object.values(template.findResources("AWS::EC2::Subnet")) as Resource[];
    expect(subnets).toHaveLength(2);
    expect(subnets.map((s) => s.Properties.AvailabilityZone).sort()).toEqual(AVAILABILITY_ZONES);
    for (const subnet of subnets) {
      expect(subnet.Properties.MapPublicIpOnLaunch).toBe(false);
      expect(subnet.Properties.Tags).toContainEqual({
        Key: "aws-cdk:subnet-type",
        Value: "Isolated",
      });
    }
  });

  it("has no route to the internet", () => {
    // Isolated subnets get the implicit local route only.
    template.resourceCountIs("AWS::EC2::Route", 0);
  });

  it("logs rejected traffic to the artifacts bucket", () => {
    template.hasResourceProperties("AWS::EC2::FlowLog", {
      LogDestinationType: "s3",
      TrafficType: "REJECT",
    });
  });

  it("synthesizes without a context lookup (no account ID in cdk.context.json)", () => {
    expect(data.availabilityZones).toEqual(AVAILABILITY_ZONES);
    const app = makeApp();
    buildApp(app, { env: ENV });
    expect(app.synth().manifest.missing ?? []).toEqual([]);
  });
});

describe("Aurora cluster", () => {
  const cluster = only("AWS::RDS::DBCluster");

  it("is Aurora PostgreSQL Serverless v2 scaling to 0 ACU with auto-pause and a small max", () => {
    expect(MIN_ACU).toBe(0);
    expect(MAX_ACU).toBeLessThanOrEqual(4);
    expect(cluster.Properties).toMatchObject({
      Engine: "aurora-postgresql",
      EngineVersion: "17.9",
      ServerlessV2ScalingConfiguration: {
        MinCapacity: 0,
        MaxCapacity: MAX_ACU,
        SecondsUntilAutoPause: 600,
      },
      DatabaseName: DATABASE_NAME,
    });
    template.resourceCountIs("AWS::RDS::DBInstance", 1);
    template.hasResourceProperties("AWS::RDS::DBInstance", {
      DBInstanceClass: "db.serverless",
      PubliclyAccessible: false,
      EnablePerformanceInsights: false,
    });
  });

  it("has IAM database auth, encrypted storage and deletion protection", () => {
    expect(cluster.Properties).toMatchObject({
      EnableIAMDatabaseAuthentication: true,
      StorageEncrypted: true,
      DeletionProtection: true,
    });
  });

  it("enables the RDS Data API for admin access from outside the VPC", () => {
    expect(cluster.Properties).toMatchObject({ EnableHttpEndpoint: true });
  });

  it("snapshots on removal or replacement and keeps 7 days of backups", () => {
    template.hasResource("AWS::RDS::DBCluster", {
      DeletionPolicy: "Snapshot",
      UpdateReplacePolicy: "Snapshot",
    });
    expect(cluster.Properties.BackupRetentionPeriod).toBe(BACKUP_RETENTION_DAYS);
  });

  it("keeps its master password in an RDS-managed Secrets Manager secret", () => {
    expect(cluster.Properties).toMatchObject({
      ManageMasterUserPassword: true,
      MasterUsername: "greenroom_admin",
    });
    expect(cluster.Properties.MasterUserPassword).toBeUndefined();
    // RDS creates and rotates the secret, so the template has no secret or rotation Lambda.
    template.resourceCountIs("AWS::SecretsManager::Secret", 0);
    template.resourceCountIs("AWS::SecretsManager::RotationSchedule", 0);
  });

  it("opts out of paid RDS Extended Support", () => {
    expect(cluster.Properties.EngineLifecycleSupport).toBe(
      "open-source-rds-extended-support-disabled",
    );
  });

  it("does not use RDS Proxy (it would keep the cluster from pausing)", () => {
    template.resourceCountIs("AWS::RDS::DBProxy", 0);
  });
});

describe("security groups", () => {
  it("lets only the client security group reach the cluster, on 5432", () => {
    template.resourceCountIs("AWS::EC2::SecurityGroupIngress", 1);
    template.hasResourceProperties("AWS::EC2::SecurityGroupIngress", {
      IpProtocol: "tcp",
      FromPort: 5432,
      ToPort: 5432,
      GroupId: { "Fn::GetAtt": [Match.stringLikeRegexp("^DbSecurityGroup"), "GroupId"] },
      SourceSecurityGroupId: {
        "Fn::GetAtt": [Match.stringLikeRegexp("^DbClientSecurityGroup"), "GroupId"],
      },
    });
  });

  it("has no CIDR-based ingress anywhere", () => {
    for (const sg of Object.values(
      template.findResources("AWS::EC2::SecurityGroup"),
    ) as Resource[]) {
      for (const rule of (sg.Properties.SecurityGroupIngress ?? []) as Record<string, unknown>[]) {
        expect(rule.CidrIp).toBeUndefined();
        expect(rule.CidrIpv6).toBeUndefined();
      }
    }
  });

  it("can be used by a Lambda in another stack, with IAM connect as the app user", () => {
    const app = makeApp();
    const { data: dataStack } = buildApp(app, { env: ENV });
    const api = new Stack(app, "FakeApi", { env: { account: ACCOUNT, region: REGION } });
    const fn = new LambdaFunction(api, "Fn", {
      runtime: Runtime.NODEJS_22_X,
      handler: "index.handler",
      code: Code.fromInline("exports.handler = async () => {}"),
      vpc: dataStack.vpc,
      securityGroups: [dataStack.dbClientSecurityGroup],
    });
    dataStack.grantConnect(fn);
    // The stand-in Lambda's own findings are not what this test is about.
    for (const id of [
      "AwsSolutions::AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole]",
      "AwsSolutions::AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole]",
      "AwsSolutions::AwsSolutions-L1",
    ]) {
      Validations.of(fn).acknowledge({ id, reason: "Test stand-in for the Api stack." });
    }
    const apiTemplate = Template.fromStack(api);
    apiTemplate.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: "rds-db:connect",
            Resource: Match.objectLike({
              "Fn::Join": Match.arrayWith([
                Match.arrayWith([Match.stringLikeRegexp(`:dbuser:`), `/${APP_DB_USER}`]),
              ]),
            }),
          }),
        ]),
      },
    });
    apiTemplate.hasResourceProperties("AWS::Lambda::Function", {
      VpcConfig: Match.objectLike({ SecurityGroupIds: Match.anyValue() }),
    });
  });
});

describe("artifacts bucket", () => {
  const bucket = only("AWS::S3::Bucket");

  it("blocks all public access and is encrypted", () => {
    expect(bucket.Properties).toMatchObject({
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } },
        ],
      },
    });
  });

  it("denies non-TLS requests", () => {
    template.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: "Deny",
            Action: "s3:*",
            Condition: { Bool: { "aws:SecureTransport": "false" } },
          }),
        ]),
      },
    });
  });

  it("expires snapshots, flow logs and incomplete uploads", () => {
    const rules = (bucket.Properties.LifecycleConfiguration as { Rules: Record<string, unknown>[] })
      .Rules;
    expect(rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          Id: "abort-incomplete-uploads",
          AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
        }),
        expect.objectContaining({
          Id: "expire-snapshots",
          Prefix: "snapshots/",
          ExpirationInDays: 365,
        }),
        expect.objectContaining({
          Id: "expire-flow-logs",
          Prefix: "vpc-flow-logs/",
          ExpirationInDays: 30,
        }),
      ]),
    );
  });

  it("is retained when the stack is deleted", () => {
    template.hasResource("AWS::S3::Bucket", { DeletionPolicy: "Retain" });
  });
});

describe("stack", () => {
  it("has termination protection and exports the endpoint, secret and bucket", () => {
    expect(data.terminationProtection).toBe(true);
    template.hasOutput("ClusterEndpoint", {});
    template.hasOutput("AdminSecretArn", {});
    template.hasOutput("ArtifactsBucketName", {});
  });

  it("tags taggable resources project=greenroom", () => {
    for (const type of ["AWS::EC2::VPC", "AWS::RDS::DBCluster", "AWS::S3::Bucket"]) {
      expect(only(type).Properties.Tags).toContainEqual({ Key: "project", Value: "greenroom" });
    }
  });

  it("passes cdk-nag with only the documented acknowledgments", () => {
    const { app } = synthData();
    expect(() => app.synth()).not.toThrow();
  });
});
