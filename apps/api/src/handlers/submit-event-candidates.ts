/** Lambda entry point: the `submit_event_candidates` Gateway tool (outside the VPC). */
import { SQSClient } from "@aws-sdk/client-sqs";
import type { SubmitEventCandidatesOutput } from "@greenroom/contracts";
import { submitEventCandidates } from "../tools/submit-event-candidates.js";

const queueUrl = process.env.QUEUE_URL;
if (!queueUrl) throw new Error("Missing environment variable QUEUE_URL.");
const sqs = new SQSClient({});

export const handler = (event: unknown): Promise<SubmitEventCandidatesOutput> =>
  submitEventCandidates(sqs, queueUrl, event);
