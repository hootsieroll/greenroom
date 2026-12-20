/**
 * `submit_event_candidates` (AgentCore Gateway tool): validates the candidates against the
 * contract and queues them, one `EventCandidatesSubmitted` message per call, for the
 * ingest worker. Runs outside the VPC so it reaches SQS without a NAT or an endpoint.
 */
import { randomUUID } from "node:crypto";
import { SendMessageCommand, type SQSClient } from "@aws-sdk/client-sqs";
import {
  SCHEMA_VERSION,
  SubmitEventCandidatesInput,
  type EventCandidatesSubmitted,
  type SubmitEventCandidatesOutput,
} from "@greenroom/contracts";
import { ToolInputError, parseToolInput } from "./tool-input.js";

/** SQS message attribute carrying the run id, so a run can be traced through the queue. */
export const INGEST_RUN_ID_ATTRIBUTE = "ingestRunId";

export async function submitEventCandidates(
  sqs: Pick<SQSClient, "send">,
  queueUrl: string,
  rawInput: unknown,
): Promise<SubmitEventCandidatesOutput> {
  const input = parseToolInput("submit_event_candidates", SubmitEventCandidatesInput, rawInput);

  // Each candidate also carries its run id. A mismatch is an agent bug; catch it here,
  // where the agent can still see and fix it.
  const mismatched = input.candidates
    .map((c, i) => (c.ingestRunId === input.ingestRunId ? null : `candidates.${i}.ingestRunId`))
    .filter((path) => path !== null);
  if (mismatched.length > 0) {
    throw new ToolInputError(
      `Invalid input for submit_event_candidates: ${mismatched.join(", ")} must equal ingestRunId "${input.ingestRunId}"`,
    );
  }

  const message: EventCandidatesSubmitted = {
    schemaVersion: SCHEMA_VERSION,
    messageId: randomUUID(),
    ingestRunId: input.ingestRunId,
    candidates: input.candidates,
  };
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: JSON.stringify(message),
      MessageAttributes: {
        [INGEST_RUN_ID_ATTRIBUTE]: { DataType: "String", StringValue: input.ingestRunId },
      },
    }),
  );
  return { messageId: message.messageId, acceptedCount: input.candidates.length };
}
