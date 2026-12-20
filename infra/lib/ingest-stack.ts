import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  Validations,
  type StackProps,
} from "aws-cdk-lib";
import {
  Gateway,
  GatewayAuthorizer,
  GatewayExceptionLevel,
  GatewayProtocol,
  MCPProtocolVersion,
  SchemaDefinitionType,
  ToolSchema,
  type SchemaDefinition,
  type ToolDefinition,
} from "aws-cdk-lib/aws-bedrockagentcore";
import { SubnetType } from "aws-cdk-lib/aws-ec2";
import type { Grant, IGrantable } from "aws-cdk-lib/aws-iam";
import {
  Architecture,
  Code,
  Function as LambdaFunction,
  LoggingFormat,
  Runtime,
  type CfnFunction,
  type FunctionProps,
} from "aws-cdk-lib/aws-lambda";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { Queue, QueueEncryption } from "aws-cdk-lib/aws-sqs";
import type { Construct } from "constructs";
import { lambdaBundleDir } from "./api-stack.js";
import { APP_DB_USER, DB_PORT, type GreenroomDataStack } from "./data-stack.js";
import { IngestAlerts } from "./ingest-alerts.js";

/** Emitted, flattened tool schemas from `@greenroom/contracts` (ADR-005). */
export const TOOL_SCHEMA_DIR = fileURLToPath(
  new URL("../../packages/contracts/schema/tools/", import.meta.url),
);

/** The Gateway tools: MCP tool name → bundle folder in apps/api/dist-lambda/. */
export const TOOLS = {
  lookup_events: "lookup-events",
  get_sources: "get-sources",
  submit_event_candidates: "submit-event-candidates",
  record_source_fetch: "record-source-fetch",
} as const;
export type ToolName = keyof typeof TOOLS;

export const GATEWAY_NAME = "greenroom-ingest-tools";

/** Deliveries before a message moves to the dead-letter queue. */
export const MAX_RECEIVE_COUNT = 3;
export const WORKER_TIMEOUT = Duration.minutes(2);
/** AWS guidance for SQS event sources: at least 6 × the function timeout. */
export const QUEUE_VISIBILITY_TIMEOUT = Duration.minutes(12);
export const WORKER_BATCH_SIZE = 5;
/** The lowest SQS event source concurrency Lambda allows; caps database connections. */
export const WORKER_MAX_CONCURRENCY = 2;
/** Tool Lambdas that read the database; Aurora may need ~15 s to resume. */
export const DB_TOOL_TIMEOUT = Duration.seconds(30);

export interface GreenroomIngestStackProps extends StackProps {
  readonly data: GreenroomDataStack;
  /** Where the ingest alarms send email (the budget address). Never committed. */
  readonly alertEmail: string;
}

/**
 * The ingest write path (ADR-001 §2–3): the AgentCore Gateway the Python agents call over
 * MCP, its four tool Lambdas, the candidates queue with its dead-letter queue, and the
 * ingest worker that turns candidates into deduplicated events.
 *
 * - `lookup_events`, `get_sources`, `record_source_fetch` and the worker run in the
 *   isolated VPC and connect as
 *   `greenroom_app` with RDS IAM auth, like the REST API.
 * - `submit_event_candidates` runs outside the VPC, so it reaches SQS with no NAT gateway
 *   and no interface endpoint. The worker needs no SQS access from inside the VPC: the
 *   Lambda service polls the queue for it.
 */
export class GreenroomIngestStack extends Stack {
  readonly gateway: Gateway;
  readonly queue: Queue;
  readonly deadLetterQueue: Queue;
  readonly worker: LambdaFunction;
  readonly tools: Record<ToolName, LambdaFunction>;
  readonly alerts: IngestAlerts;

  constructor(scope: Construct, id: string, props: GreenroomIngestStackProps) {
    super(scope, id, props);
    const { data } = props;

    // ---- Queues ----
    this.deadLetterQueue = new Queue(this, "CandidatesDlq", {
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
    });
    this.queue = new Queue(this, "CandidatesQueue", {
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(4),
      visibilityTimeout: QUEUE_VISIBILITY_TIMEOUT,
      deadLetterQueue: { queue: this.deadLetterQueue, maxReceiveCount: MAX_RECEIVE_COUNT },
    });

    // ---- Lambdas ----
    const dbEnvironment = {
      DB_HOST: data.cluster.clusterEndpoint.hostname,
      DB_PORT: String(DB_PORT),
      DB_NAME: data.databaseName,
      DB_USER: APP_DB_USER,
      // Loads the RDS certificate authorities so TLS to Aurora is verified.
      NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
    };
    const inVpc: Partial<FunctionProps> = {
      vpc: data.vpc,
      vpcSubnets: { subnetType: SubnetType.PRIVATE_ISOLATED },
      securityGroups: [data.dbClientSecurityGroup],
    };
    const fn = (
      id: string,
      bundle: string,
      description: string,
      props: Partial<FunctionProps> & Pick<FunctionProps, "memorySize" | "timeout">,
    ): LambdaFunction => {
      const logGroup = new LogGroup(this, `${id}Logs`, {
        retention: RetentionDays.ONE_MONTH,
        removalPolicy: RemovalPolicy.DESTROY,
      });
      const f = new LambdaFunction(this, id, {
        description,
        runtime: Runtime.NODEJS_24_X,
        architecture: Architecture.ARM_64,
        code: Code.fromAsset(lambdaBundleDir(bundle)),
        handler: "index.handler",
        logGroup,
        loggingFormat: LoggingFormat.JSON,
        ...props,
        environment: { NODE_OPTIONS: "--enable-source-maps", NO_COLOR: "1", ...props.environment },
      });
      Validations.of(f).acknowledge({
        id: "AwsSolutions-L1",
        reason:
          "Node.js 24 is an LTS runtime supported into 2028; moving to a newer one is a deliberate, tested change.",
      });
      const managed = props.vpc
        ? ["AWSLambdaBasicExecutionRole", "AWSLambdaVPCAccessExecutionRole"]
        : ["AWSLambdaBasicExecutionRole"];
      for (const policy of managed) {
        Validations.of(f).acknowledge({
          id: `AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/${policy}]`,
          reason: props.vpc
            ? "AWS-maintained minimum for a VPC Lambda: write its logs, create and delete its network interfaces."
            : "AWS-maintained minimum for a Lambda: write its logs.",
        });
      }
      return f;
    };

    const lookupEvents = fn(
      "LookupEventsFunction",
      TOOLS.lookup_events,
      "Greenroom MCP tool lookup_events (read-only)",
      { ...inVpc, memorySize: 1024, timeout: DB_TOOL_TIMEOUT, environment: dbEnvironment },
    );
    const getSources = fn(
      "GetSourcesFunction",
      TOOLS.get_sources,
      "Greenroom MCP tool get_sources (read-only)",
      { ...inVpc, memorySize: 1024, timeout: DB_TOOL_TIMEOUT, environment: dbEnvironment },
    );
    const submit = fn(
      "SubmitEventCandidatesFunction",
      TOOLS.submit_event_candidates,
      "Greenroom MCP tool submit_event_candidates: validate and enqueue (outside the VPC)",
      {
        memorySize: 256,
        timeout: Duration.seconds(15),
        environment: { QUEUE_URL: this.queue.queueUrl },
      },
    );
    const recordSourceFetch = fn(
      "RecordSourceFetchFunction",
      TOOLS.record_source_fetch,
      "Greenroom MCP tool record_source_fetch (updates Source fetch state)",
      { ...inVpc, memorySize: 1024, timeout: DB_TOOL_TIMEOUT, environment: dbEnvironment },
    );
    for (const dbTool of [lookupEvents, getSources, recordSourceFetch]) data.grantConnect(dbTool);
    this.queue.grantSendMessages(submit);
    this.tools = {
      lookup_events: lookupEvents,
      get_sources: getSources,
      submit_event_candidates: submit,
      record_source_fetch: recordSourceFetch,
    };

    this.worker = fn(
      "IngestWorkerFunction",
      "ingest-worker",
      "Greenroom ingest worker: validate, normalize, dedupe, upsert",
      { ...inVpc, memorySize: 1024, timeout: WORKER_TIMEOUT, environment: dbEnvironment },
    );
    data.grantConnect(this.worker);
    this.worker.addEventSource(
      new SqsEventSource(this.queue, {
        batchSize: WORKER_BATCH_SIZE,
        reportBatchItemFailures: true,
        maxConcurrency: WORKER_MAX_CONCURRENCY,
      }),
    );

    // ---- AgentCore Gateway (MCP, IAM inbound auth) ----
    this.gateway = new Gateway(this, "ToolsGateway", {
      gatewayName: GATEWAY_NAME,
      description: "Greenroom ingest tools for the ingest agents (ADR-001).",
      // AgentCore rejects an empty MCP configuration, which is what `mcp()` alone sends.
      // 2025-11-25 is the newest version the Python client's initialize handshake offers.
      protocolConfiguration: GatewayProtocol.mcp({
        supportedVersions: [MCPProtocolVersion.MCP_2025_11_25, MCPProtocolVersion.MCP_2025_06_18],
      }),
      authorizerConfiguration: GatewayAuthorizer.usingAwsIam(),
      // Returns the tool Lambdas' error messages (contract validation problems) to the
      // agent, so it can fix a bad call. Only IAM principals of this account can call it.
      exceptionLevel: GatewayExceptionLevel.DEBUG,
    });
    for (const [tool, bundle] of Object.entries(TOOLS) as [ToolName, string][]) {
      const target = this.gateway.addLambdaTarget(`${bundle}-target`, {
        gatewayTargetName: bundle,
        description: toolDefinition(tool).description.slice(0, 200),
        lambdaFunction: this.tools[tool],
        toolSchema: ToolSchema.fromInline([toolDefinition(tool)]),
      });
      // CDK doesn't order these itself: the role must be allowed to invoke the Lambda first.
      target.node.addDependency(this.gateway.role);
    }

    new CfnOutput(this, "GatewayUrl", {
      value: this.gateway.gatewayUrl ?? "",
      description: "MCP endpoint of the ingest tools Gateway (SigV4, service bedrock-agentcore).",
    });
    new CfnOutput(this, "GatewayArn", { value: this.gateway.gatewayArn });
    new CfnOutput(this, "CandidatesQueueUrl", { value: this.queue.queueUrl });
    new CfnOutput(this, "CandidatesDlqUrl", { value: this.deadLetterQueue.queueUrl });

    // ---- Alarms ----
    this.alerts = new IngestAlerts(this, "Alerts", {
      email: props.alertEmail,
      deadLetterQueue: this.deadLetterQueue,
    });
    new CfnOutput(this, "AlertsTopicArn", { value: this.alerts.topic.topicArn });

    this.acknowledgeNagFindings();
  }

  /** Lets `grantee` (the agents' runtime role, later) call the Gateway's tools. */
  grantInvokeTools(grantee: IGrantable): Grant {
    return this.gateway.grantInvoke(grantee);
  }

  private acknowledgeNagFindings(): void {
    Validations.of(this.deadLetterQueue).acknowledge({
      id: "AwsSolutions-SQS3",
      reason: "This is the dead-letter queue of CandidatesQueue; it needs none of its own.",
    });
    // The Gateway's service role may invoke each tool Lambda and its versions and aliases
    // (`<arn>:*`, added by grantInvoke). One finding per function, so a new wildcard still fails.
    for (const tool of Object.values(this.tools)) {
      const logicalId = this.getLogicalId(tool.node.defaultChild as CfnFunction);
      Validations.of(this.gateway).acknowledge({
        id: `AwsSolutions-IAM5[Resource::<${logicalId}.Arn>:*]`,
        reason:
          "The Gateway's service role invokes this tool Lambda; `:*` covers only its own versions and aliases (CDK grantInvoke).",
      });
    }
  }
}

// ---- Tool schemas -------------------------------------------------------------

interface JsonSchema {
  type?: string;
  title?: string;
  description?: string;
  enum?: unknown[];
  const?: unknown;
  format?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
}

const TYPES: Record<string, SchemaDefinitionType> = {
  string: SchemaDefinitionType.STRING,
  number: SchemaDefinitionType.NUMBER,
  integer: SchemaDefinitionType.INTEGER,
  boolean: SchemaDefinitionType.BOOLEAN,
  array: SchemaDefinitionType.ARRAY,
  object: SchemaDefinitionType.OBJECT,
};

/**
 * A Gateway Lambda tool schema keeps only `type`, `description`, `properties`, `required`
 * and `items`. Enums, constants and date-time formats are folded into the description so
 * the model still sees them; the tool Lambdas validate every call with the full zod schema.
 */
export function toSchemaDefinition(schema: JsonSchema, path = "(root)"): SchemaDefinition {
  const type = schema.type ? TYPES[schema.type] : undefined;
  if (!type) throw new Error(`Tool schema at ${path} has no supported type.`);
  const hints = [
    schema.description,
    schema.enum ? `One of: ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}.` : undefined,
    schema.const !== undefined ? `Always ${JSON.stringify(schema.const)}.` : undefined,
    schema.format === "date-time" ? "ISO 8601 date-time with a UTC offset." : undefined,
  ].filter((h): h is string => Boolean(h));
  return {
    type,
    ...(hints.length > 0 ? { description: hints.join(" ") } : {}),
    ...(schema.items ? { items: toSchemaDefinition(schema.items, `${path}[]`) } : {}),
    ...(schema.properties
      ? {
          properties: Object.fromEntries(
            Object.entries(schema.properties).map(([k, v]) => [
              k,
              toSchemaDefinition(v, `${path}.${k}`),
            ]),
          ),
        }
      : {}),
    ...(schema.required && schema.required.length > 0 ? { required: schema.required } : {}),
  };
}

/** The Gateway tool definition for `tool`, from its emitted contract input schema. */
export function toolDefinition(tool: ToolName): ToolDefinition {
  const schema = JSON.parse(
    readFileSync(`${TOOL_SCHEMA_DIR}${tool}.input.schema.json`, "utf8"),
  ) as JsonSchema;
  const description = schema.description;
  if (!description) throw new Error(`Tool schema ${tool} has no description.`);
  // The description belongs to the tool; the input schema itself needs none.
  return {
    name: tool,
    description,
    inputSchema: toSchemaDefinition({ ...schema, description: undefined }),
  };
}
