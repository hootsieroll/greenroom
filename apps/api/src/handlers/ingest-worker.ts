/** Lambda entry point: the ingest worker, fed by the candidates queue (in the VPC). */
import type { SQSBatchResponse, SQSEvent } from "aws-lambda";
import { createPrismaClient } from "../db.js";
import { handleSqsBatch } from "../ingest/sqs.js";

const prisma = createPrismaClient();

export const handler = (event: SQSEvent): Promise<SQSBatchResponse> =>
  handleSqsBatch(prisma, event);
