import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  Validations,
  type StackProps,
} from "aws-cdk-lib";
import {
  FlowLogDestination,
  FlowLogTrafficType,
  IpAddresses,
  Port,
  SecurityGroup,
  SubnetType,
  Vpc,
  type ISecurityGroup,
  type IVpc,
} from "aws-cdk-lib/aws-ec2";
import type { IGrantable, Grant } from "aws-cdk-lib/aws-iam";
import {
  AuroraPostgresEngineVersion,
  CfnDBCluster,
  ClusterInstance,
  Credentials,
  DatabaseCluster,
  DatabaseClusterEngine,
  EngineLifecycleSupport,
  type Endpoint,
} from "aws-cdk-lib/aws-rds";
import {
  BlockPublicAccess,
  Bucket,
  BucketEncryption,
  ObjectOwnership,
  type IBucket,
} from "aws-cdk-lib/aws-s3";
import { Secret, type ISecret } from "aws-cdk-lib/aws-secretsmanager";
import type { Construct } from "constructs";

/**
 * Aurora PostgreSQL version. 17.9 is the RDS default for aurora-postgresql in us-east-1
 * (2026-12) and reports ServerlessV2FeaturesSupport MinCapacity 0, so it can auto-pause
 * (auto-pause needs >= 16.3 / 15.7 / 14.12 / 13.15).
 */
export const AURORA_ENGINE_VERSION = AuroraPostgresEngineVersion.VER_17_9;

/** Two AZs: Aurora's subnet group must span at least two. */
export const AVAILABILITY_ZONES = ["us-east-1a", "us-east-1b"];

/** ADR-003: scale to 0 ACU (auto-pause) and cap at 2 ACU. */
export const MIN_ACU = 0;
export const MAX_ACU = 2;
export const AUTO_PAUSE_AFTER = Duration.minutes(10);

export const DATABASE_NAME = "greenroom";
/** Master user, for administration and migrations only. Apps connect with IAM auth. */
export const ADMIN_USERNAME = "greenroom_admin";
/** Database user the API Lambdas connect as (IAM auth). Created by the first migration's runbook. */
export const APP_DB_USER = "greenroom_app";
export const DB_PORT = 5432;
export const BACKUP_RETENTION_DAYS = 7;

/** S3 prefixes in the artifacts bucket. */
export const SNAPSHOTS_PREFIX = "snapshots/";
export const FLOW_LOGS_PREFIX = "vpc-flow-logs/";

export type GreenroomDataStackProps = StackProps;

/**
 * The data layer (ADR-001, ADR-003): a VPC with only private isolated subnets
 * (no NAT, no internet gateway), an Aurora PostgreSQL Serverless v2 cluster that
 * scales to zero, and the S3 bucket for raw source snapshots.
 *
 * Later stacks take this stack's typed properties (`vpc`, `cluster`,
 * `dbClientSecurityGroup`, `adminSecret`, `artifactsBucket`), never SSM strings.
 */
export class GreenroomDataStack extends Stack {
  readonly vpc: IVpc;
  readonly cluster: DatabaseCluster;
  /** Attached to the cluster. Allows 5432 only from `dbClientSecurityGroup`. */
  readonly dbSecurityGroup: ISecurityGroup;
  /** Attach to anything that must reach the database (API Lambdas, migration Lambda). */
  readonly dbClientSecurityGroup: ISecurityGroup;
  /** RDS-managed master credentials in Secrets Manager. Admin and migrations only. */
  readonly adminSecret: ISecret;
  /** Raw source snapshots (EventCandidate.source.snapshotKey) and VPC flow logs. */
  readonly artifactsBucket: IBucket;
  readonly databaseName = DATABASE_NAME;

  constructor(scope: Construct, id: string, props: GreenroomDataStackProps = {}) {
    super(scope, id, { terminationProtection: true, ...props });

    // ---- Artifacts bucket ----
    const bucket = new Bucket(this, "ArtifactsBucket", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      minimumTLSVersion: 1.2,
      encryption: BucketEncryption.S3_MANAGED,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      versioned: false,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        { id: "abort-incomplete-uploads", abortIncompleteMultipartUploadAfter: Duration.days(1) },
        // Raw pages and flyers are kept for replay and evals, then dropped.
        { id: "expire-snapshots", prefix: SNAPSHOTS_PREFIX, expiration: Duration.days(365) },
        { id: "expire-flow-logs", prefix: FLOW_LOGS_PREFIX, expiration: Duration.days(30) },
      ],
    });
    this.artifactsBucket = bucket;

    // ---- VPC: private isolated subnets only ----
    // No public subnet means no internet gateway; natGateways: 0 means no NAT.
    // Lambdas reach AWS services through VPC endpoints, added by the stacks that need them.
    const vpc = new Vpc(this, "Vpc", {
      ipAddresses: IpAddresses.cidr("10.40.0.0/16"),
      availabilityZones: AVAILABILITY_ZONES,
      natGateways: 0,
      subnetConfiguration: [
        { name: "isolated", subnetType: SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
      flowLogs: {
        rejected: {
          destination: FlowLogDestination.toS3(bucket, FLOW_LOGS_PREFIX),
          trafficType: FlowLogTrafficType.REJECT,
        },
      },
    });
    this.vpc = vpc;

    // ---- Security groups ----
    const dbSecurityGroup = new SecurityGroup(this, "DbSecurityGroup", {
      vpc,
      description: "Greenroom Aurora cluster. Inbound 5432 from DbClientSecurityGroup only.",
      allowAllOutbound: false,
    });
    const dbClientSecurityGroup = new SecurityGroup(this, "DbClientSecurityGroup", {
      vpc,
      description: "Attach to Lambdas that connect to the Greenroom database.",
      allowAllOutbound: false,
    });
    dbSecurityGroup.addIngressRule(
      dbClientSecurityGroup,
      Port.tcp(DB_PORT),
      "PostgreSQL from database clients",
    );
    dbClientSecurityGroup.addEgressRule(dbSecurityGroup, Port.tcp(DB_PORT), "PostgreSQL to Aurora");
    this.dbSecurityGroup = dbSecurityGroup;
    this.dbClientSecurityGroup = dbClientSecurityGroup;

    // ---- Aurora PostgreSQL Serverless v2 ----
    const cluster = new DatabaseCluster(this, "Cluster", {
      engine: DatabaseClusterEngine.auroraPostgres({ version: AURORA_ENGINE_VERSION }),
      writer: ClusterInstance.serverlessV2("writer", {
        autoMinorVersionUpgrade: true,
        // Performance Insights would add cost and is not needed at this size.
        enablePerformanceInsights: false,
      }),
      serverlessV2MinCapacity: MIN_ACU,
      serverlessV2MaxCapacity: MAX_ACU,
      serverlessV2AutoPauseDuration: AUTO_PAUSE_AFTER,
      vpc,
      vpcSubnets: { subnetType: SubnetType.PRIVATE_ISOLATED },
      securityGroups: [dbSecurityGroup],
      port: DB_PORT,
      defaultDatabaseName: DATABASE_NAME,
      // RDS creates the secret and rotates it itself: no rotation Lambda, and so
      // no Secrets Manager VPC endpoint is needed for rotation.
      credentials: Credentials.fromUsername(ADMIN_USERNAME),
      manageMasterUserPassword: true,
      iamAuthentication: true,
      // RDS Data API: admin SQL over HTTPS (`aws rds-data`) with the master secret, so a
      // person can reach this isolated cluster without a bastion, NAT or VPN. Calls are
      // authorized by IAM (rds-data:* plus secretsmanager:GetSecretValue on the secret)
      // and cost nothing while idle.
      enableDataApi: true,
      // Encrypted with the AWS managed aws/rds key: a customer managed key costs $1/month.
      storageEncrypted: true,
      deletionProtection: true,
      removalPolicy: RemovalPolicy.SNAPSHOT,
      backup: { retention: Duration.days(BACKUP_RETENTION_DAYS), preferredWindow: "07:00-07:30" },
      preferredMaintenanceWindow: "sun:08:00-sun:08:30",
      copyTagsToSnapshot: true,
      // Never slide into paid RDS Extended Support when 17 reaches end of standard support.
      engineLifecycleSupport: EngineLifecycleSupport.OPEN_SOURCE_RDS_EXTENDED_SUPPORT_DISABLED,
    });
    this.cluster = cluster;

    const cfnCluster = cluster.node.defaultChild as CfnDBCluster;
    this.adminSecret = Secret.fromSecretCompleteArn(
      this,
      "AdminSecret",
      cfnCluster.attrMasterUserSecretSecretArn,
    );

    new CfnOutput(this, "ClusterEndpoint", {
      description: "Aurora writer endpoint (private; reachable only from DbClientSecurityGroup).",
      value: cluster.clusterEndpoint.hostname,
    });
    new CfnOutput(this, "AdminSecretArn", {
      description: "RDS-managed master credentials (admin and migrations only).",
      value: cfnCluster.attrMasterUserSecretSecretArn,
    });
    new CfnOutput(this, "ArtifactsBucketName", { value: bucket.bucketName });

    this.acknowledgeNagFindings(bucket);
  }

  /**
   * Fixed AZs instead of a context lookup: with an explicit account, the default
   * looks them up and caches the result, account ID included, in cdk.context.json.
   */
  override get availabilityZones(): string[] {
    return AVAILABILITY_ZONES;
  }

  /** The writer endpoint the API connects to (hostname and port). */
  get clusterEndpoint(): Endpoint {
    return this.cluster.clusterEndpoint;
  }

  /** Let `grantee` connect as `dbUser` with RDS IAM auth (`rds-db:connect`). */
  grantConnect(grantee: IGrantable, dbUser: string = APP_DB_USER): Grant {
    return this.cluster.grantConnect(grantee, dbUser);
  }

  private acknowledgeNagFindings(bucket: Bucket): void {
    Validations.of(this.vpc).acknowledge({
      id: "CloudFormation-Validate::W3010",
      reason:
        "AZs are fixed on purpose so synth needs no context lookup (see availabilityZones); us-east-1a and 1b exist in every account.",
    });
    Validations.of(bucket).acknowledge({
      id: "AwsSolutions-S1",
      reason:
        "Server access logs would need a second bucket and add cost; the bucket is private, SSL-only and written only by Greenroom's own roles.",
    });
  }
}
