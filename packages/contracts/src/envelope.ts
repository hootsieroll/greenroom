import * as z from "zod";
import { EventCandidate } from "./event-candidate.js";
import { NonEmptyString, SchemaVersion } from "./primitives.js";

/** Max candidates per SQS message, to stay well inside the SQS size limit. */
export const MAX_CANDIDATES_PER_MESSAGE = 25;

export const EventCandidatesSubmitted = z
  .strictObject({
    schemaVersion: SchemaVersion,
    messageId: z.uuid().describe("Unique id of this message, set by the submit tool."),
    ingestRunId: NonEmptyString.max(128).describe("Ingest run that produced the candidates."),
    candidates: z
      .array(EventCandidate)
      .min(1)
      .max(MAX_CANDIDATES_PER_MESSAGE)
      .describe(`Between 1 and ${MAX_CANDIDATES_PER_MESSAGE} candidates.`),
  })
  .meta({
    id: "event-candidates-submitted",
    title: "EventCandidatesSubmitted",
    description: "SQS message sent by the submit_event_candidates tool to the ingest worker.",
  });
export type EventCandidatesSubmitted = z.infer<typeof EventCandidatesSubmitted>;
