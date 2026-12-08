/**
 * SQS side of the ingest worker: parse and validate each message, process it, and report
 * the ones that failed so SQS retries only those (partial batch responses). A message that
 * keeps failing, including one that can never pass validation, moves to the dead-letter
 * queue after the queue's maxReceiveCount; the reason is in the function's logs.
 */
import { EventCandidatesSubmitted } from "@greenroom/contracts";
import type { PrismaClient } from "@greenroom/db/client";
import type { SQSBatchItemFailure, SQSBatchResponse, SQSEvent, SQSRecord } from "aws-lambda";
import { processMessage, type CandidateResult } from "./worker.js";

/** The message body is not a valid `EventCandidatesSubmitted`. Retrying will not help. */
export class InvalidMessageError extends Error {
  override readonly name = "InvalidMessageError";
}

export function parseMessage(body: string): EventCandidatesSubmitted {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new InvalidMessageError("Body is not JSON.");
  }
  const result = EventCandidatesSubmitted.safeParse(json);
  if (!result.success) {
    throw new InvalidMessageError(
      result.error.issues
        .slice(0, 20)
        .map((i) => `${i.path.join(".") || "(message)"}: ${i.message}`)
        .join("; "),
    );
  }
  return result.data;
}

export async function handleSqsBatch(
  prisma: PrismaClient,
  event: SQSEvent,
): Promise<SQSBatchResponse> {
  const batchItemFailures: SQSBatchItemFailure[] = [];
  // One at a time: each message is a handful of short transactions, and a Lambda
  // instance holds a single database connection.
  for (const record of event.Records) {
    try {
      const message = parseMessage(record.body);
      const results = await processMessage(prisma, message);
      log("info", record, { messageId: message.messageId, ...summarize(results) });
    } catch (error) {
      log("error", record, {
        error: error instanceof Error ? error.name : "Error",
        reason: error instanceof Error ? error.message : String(error),
        receiveCount: Number(record.attributes.ApproximateReceiveCount),
      });
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures };
}

function summarize(results: CandidateResult[]): Record<string, unknown> {
  const counts: Record<string, number> = {};
  for (const r of results) counts[r.outcome] = (counts[r.outcome] ?? 0) + 1;
  const rejected = results.flatMap((r) =>
    r.outcome === "rejected" ? [{ candidateKey: r.candidateKey, reason: r.reason }] : [],
  );
  return { counts, ...(rejected.length > 0 ? { rejected } : {}) };
}

function log(level: "info" | "error", record: SQSRecord, fields: Record<string, unknown>): void {
  const line = {
    msg: level === "info" ? "message processed" : "message failed",
    sqsMessageId: record.messageId,
    ingestRunId: record.messageAttributes.ingestRunId?.stringValue,
    ...fields,
  };
  if (level === "error") console.error(line);
  else console.info(line);
}
