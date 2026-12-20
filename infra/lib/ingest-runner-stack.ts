import { CfnOutput, Fn, Stack, Validations, type StackProps } from "aws-cdk-lib";
import { Effect, Policy, PolicyStatement, User } from "aws-cdk-lib/aws-iam";
import type { Construct } from "constructs";
import { SNAPSHOTS_PREFIX, type GreenroomDataStack } from "./data-stack.js";
import { INGEST_METRIC_NAMESPACE } from "./ingest-alerts.js";
import type { GreenroomIngestStack } from "./ingest-stack.js";

export const RUNNER_USER_NAME = "greenroom-ingest-runner";

export interface GreenroomIngestRunnerStackProps extends StackProps {
  readonly data: GreenroomDataStack;
  readonly ingest: GreenroomIngestStack;
}

/**
 * The identity of the daily ingest job on the Mac mini (docs/running-on-the-mini.md).
 *
 * An IAM user, because the job runs outside AWS with nobody there to sign in. It may call
 * the ingest tools, keep page snapshots and report a successful pass, nothing else. Its
 * access key is created by hand and never here: a key made by CDK would end up in
 * CloudFormation.
 *
 * Temporary: delete this stack when ingestion moves to Bedrock (ADR-011).
 */
export class GreenroomIngestRunnerStack extends Stack {
  readonly user: User;

  constructor(scope: Construct, id: string, props: GreenroomIngestRunnerStackProps) {
    super(scope, id, props);
    const { data, ingest } = props;

    // Read outputs those stacks already have, so this stack changes nothing in them.
    this.addStackDependency(data);
    this.addStackDependency(ingest);
    const gatewayArn = Fn.getStackOutput(ingest.stackName, "GatewayArn");
    const bucketName = Fn.getStackOutput(data.stackName, "ArtifactsBucketName");
    const bucketArn = `arn:${this.partition}:s3:::${bucketName}`;

    this.user = new User(this, "Runner", { userName: RUNNER_USER_NAME });
    const policy = new Policy(this, "RunnerPolicy", {
      users: [this.user],
      statements: [
        new PolicyStatement({
          sid: "CallIngestTools",
          effect: Effect.ALLOW,
          actions: ["bedrock-agentcore:InvokeGateway"],
          resources: [gatewayArn],
        }),
        new PolicyStatement({
          sid: "ReadAndWriteSnapshots",
          effect: Effect.ALLOW,
          actions: ["s3:GetObject", "s3:PutObject"],
          resources: [`${bucketArn}/${SNAPSHOTS_PREFIX}*`],
        }),
        // Without it S3 answers "forbidden" instead of "not found" for a missing snapshot.
        new PolicyStatement({
          sid: "TellMissingSnapshotsFromForbiddenOnes",
          effect: Effect.ALLOW,
          actions: ["s3:ListBucket"],
          resources: [bucketArn],
        }),
        // The "last pass succeeded" heartbeat the alarm watches. PutMetricData can't be
        // limited by resource, only by namespace.
        new PolicyStatement({
          sid: "ReportSuccessfulPasses",
          effect: Effect.ALLOW,
          actions: ["cloudwatch:PutMetricData"],
          resources: ["*"],
          conditions: { StringEquals: { "cloudwatch:namespace": INGEST_METRIC_NAMESPACE } },
        }),
      ],
    });

    new CfnOutput(this, "RunnerUserName", { value: this.user.userName });

    Validations.of(policy).acknowledge({
      id:
        `AwsSolutions-IAM5[Resource::arn:${this.partition}:s3:::` +
        `{"Fn::GetStackOutput":{"StackName":"${data.stackName}","OutputName":"ArtifactsBucketName"}}` +
        `/${SNAPSHOTS_PREFIX}*]`,
      reason:
        "Snapshot names are content hashes, so they can't be listed here; only the snapshots/ prefix is covered.",
    });
    Validations.of(policy).acknowledge({
      id: "AwsSolutions-IAM5[Resource::*]",
      reason: `cloudwatch:PutMetricData has no resource type; a condition limits it to the ${INGEST_METRIC_NAMESPACE} namespace.`,
    });
  }
}
