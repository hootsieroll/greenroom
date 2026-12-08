/**
 * Lambda entry point behind API Gateway (HTTP API, payload format 2.0).
 *
 * The Nest app is built once per Lambda instance, during the init phase (top-level
 * await), and reused for every request that instance serves. No database connection is
 * opened here: Prisma connects on the first query.
 */
import { configure as serverlessExpress } from "@codegenie/serverless-express";
import type { APIGatewayProxyEventV2, Context } from "aws-lambda";
import { createApp } from "./app.js";

const app = await createApp();
await app.init();
const proxy = serverlessExpress({ app: app.getHttpAdapter().getInstance() });

export const handler = (event: APIGatewayProxyEventV2, context: Context): Promise<unknown> =>
  proxy(event, context, () => undefined) as Promise<unknown>;
