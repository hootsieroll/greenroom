import { fileURLToPath } from "node:url";
import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
  Validations,
} from "aws-cdk-lib";
import { AccessLogFormat } from "aws-cdk-lib/aws-apigateway";
import {
  HttpApi,
  HttpMethod,
  HttpStage,
  LogGroupLogDestination,
} from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import { SubnetType } from "aws-cdk-lib/aws-ec2";
import {
  Architecture,
  Code,
  Function as LambdaFunction,
  LoggingFormat,
  Runtime,
} from "aws-cdk-lib/aws-lambda";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import type { Construct } from "constructs";
import { APP_DB_USER, DB_PORT, type GreenroomDataStack } from "./data-stack.js";

/**
 * One Lambda bundle per apps/api entry point, built by `pnpm --filter @greenroom/api build`
 * (tsc, then esbuild) into `apps/api/dist-lambda/<name>/` (see apps/api/scripts/bundle.mjs).
 */
export const lambdaBundleDir = (name: string): string =>
  fileURLToPath(new URL(`../../apps/api/dist-lambda/${name}/`, import.meta.url));

export const API_BUNDLE_DIR = lambdaBundleDir("api");

/**
 * Stage-wide throttle for the public API until ADR-009 sets real limits. API Gateway
 * applies it per account and stage, not per client: it caps cost and database load.
 */
export const THROTTLE = { rateLimit: 20, burstLimit: 40 };

export const API_TIMEOUT = Duration.seconds(29); // HTTP API integrations stop at 30 s.
export const API_MEMORY_MB = 1024; // More memory = more CPU = faster Nest cold starts.

export interface GreenroomApiStackProps extends StackProps {
  readonly data: GreenroomDataStack;
}

/**
 * The public, read-only REST API (ADR-001): one Lambda running the NestJS app in the
 * isolated VPC, behind an HTTP API. It reaches only the database, as `greenroom_app`
 * with RDS IAM auth, so it needs no NAT, no endpoints and no secrets.
 */
export class GreenroomApiStack extends Stack {
  readonly httpApi: HttpApi;
  readonly handler: LambdaFunction;

  constructor(scope: Construct, id: string, props: GreenroomApiStackProps) {
    super(scope, id, props);
    const { data } = props;

    const functionLogs = new LogGroup(this, "ApiFunctionLogs", {
      retention: RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    this.handler = new LambdaFunction(this, "ApiFunction", {
      description: "Greenroom REST API (NestJS)",
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      code: Code.fromAsset(API_BUNDLE_DIR),
      handler: "index.handler",
      memorySize: API_MEMORY_MB,
      timeout: API_TIMEOUT,
      vpc: data.vpc,
      vpcSubnets: { subnetType: SubnetType.PRIVATE_ISOLATED },
      securityGroups: [data.dbClientSecurityGroup],
      environment: {
        DB_HOST: data.cluster.clusterEndpoint.hostname,
        DB_PORT: String(DB_PORT),
        DB_NAME: data.databaseName,
        DB_USER: APP_DB_USER,
        // Loads the RDS certificate authorities so TLS to Aurora is verified.
        NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
        NODE_OPTIONS: "--enable-source-maps",
        NO_COLOR: "1",
      },
      logGroup: functionLogs,
      loggingFormat: LoggingFormat.JSON,
    });
    data.grantConnect(this.handler);

    const accessLogs = new LogGroup(this, "ApiAccessLogs", {
      retention: RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    this.httpApi = new HttpApi(this, "HttpApi", {
      apiName: "greenroom-api",
      description: "Greenroom public read-only REST API",
      createDefaultStage: false,
    });
    // Nest answers CORS itself (any origin, GET/HEAD), preflight included.
    this.httpApi.addRoutes({
      path: "/{proxy+}",
      methods: [HttpMethod.GET, HttpMethod.HEAD, HttpMethod.OPTIONS],
      integration: new HttpLambdaIntegration("ApiIntegration", this.handler),
    });

    const stage = new HttpStage(this, "DefaultStage", {
      httpApi: this.httpApi,
      stageName: "$default",
      autoDeploy: true,
      throttle: THROTTLE,
      accessLogSettings: {
        destination: new LogGroupLogDestination(accessLogs),
        format: AccessLogFormat.custom(
          JSON.stringify({
            requestId: "$context.requestId",
            ip: "$context.identity.sourceIp",
            time: "$context.requestTime",
            method: "$context.httpMethod",
            path: "$context.path",
            status: "$context.status",
            bytes: "$context.responseLength",
            latencyMs: "$context.responseLatency",
            integrationLatencyMs: "$context.integrationLatency",
            integrationError: "$context.integrationErrorMessage",
            userAgent: "$context.identity.userAgent",
          }),
        ),
      },
    });

    new CfnOutput(this, "ApiUrl", { value: stage.url, description: "Base URL of the REST API." });

    // ---- cdk-nag: acknowledged findings (granular IDs, so new ones still fail synth) ----
    Validations.of(this.httpApi).acknowledge({
      id: "AwsSolutions-APIG4",
      reason:
        "Public, anonymous, read-only API by design (ADR-001); abuse is limited by stage throttling until ADR-009.",
    });
    for (const policy of ["AWSLambdaBasicExecutionRole", "AWSLambdaVPCAccessExecutionRole"]) {
      Validations.of(this.handler).acknowledge({
        id: `AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/${policy}]`,
        reason:
          "AWS-maintained minimum for a VPC Lambda: write its logs, create and delete its network interfaces.",
      });
    }
    Validations.of(this.handler).acknowledge({
      id: "AwsSolutions-L1",
      reason:
        "Node.js 24 is an LTS runtime supported into 2028; moving to a newer one is a deliberate, tested change.",
    });
  }
}
