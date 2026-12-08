/**
 * Input and output schemas for the AgentCore Gateway MCP tools (ADR-001, ADR-005).
 * Emitted flattened (no $ref) because MCP clients handle simple schemas best.
 * Inputs are strict (unknown keys rejected) so a mistyped argument fails loudly;
 * outputs are regular objects and clients must ignore unknown fields.
 */
import * as z from "zod";
import { MAX_CANDIDATES_PER_MESSAGE } from "./envelope.js";
import { Event } from "./event.js";
import { EventCandidate } from "./event-candidate.js";
import { NonEmptyString, SourceType, httpUrl, offsetDateTime } from "./primitives.js";

// ---- lookup_events --------------------------------------------------------

export const LookupEventsInput = z
  .strictObject({
    venueId: NonEmptyString.max(64).describe("Only events at this venue.").optional(),
    startsOnOrAfter: offsetDateTime("Earliest start time to include."),
    startsBefore: offsetDateTime("Exclusive upper bound on start time."),
    query: z.string().max(200).describe("Free-text match on title and performer names.").optional(),
    limit: z
      .int()
      .min(1)
      .max(100)
      .describe("Maximum events to return. The server uses 50 when left out.")
      .optional(),
  })
  .meta({
    title: "LookupEventsInput",
    description:
      "Find events Greenroom already knows about, so an agent can tell new listings from known ones.",
  });
export type LookupEventsInput = z.infer<typeof LookupEventsInput>;

export const LookupEventsOutput = z
  .object({
    events: z.array(Event).describe("Matching events, earliest first."),
    truncated: z.boolean().describe("True when more events matched than were returned."),
  })
  .meta({ title: "LookupEventsOutput", description: "Result of lookup_events." });
export type LookupEventsOutput = z.infer<typeof LookupEventsOutput>;

// ---- get_sources ----------------------------------------------------------

export const SourceRecord = z
  .object({
    sourceId: NonEmptyString.max(64).describe("Greenroom's id for this source."),
    type: SourceType,
    url: httpUrl("Where to fetch the source."),
    name: NonEmptyString.max(200).describe("Human-readable source name."),
    venueId: NonEmptyString.max(64)
      .describe("Venue this source belongs to, if it covers a single venue.")
      .optional(),
    lastFetchedAt: offsetDateTime("When the source was last fetched, if ever.").optional(),
    lastContentHash: z
      .string()
      .max(128)
      .describe("Content hash from the last fetch. Skip extraction when unchanged.")
      .optional(),
  })
  .meta({ title: "SourceRecord", description: "A source the ingest agents should check." });
export type SourceRecord = z.infer<typeof SourceRecord>;

export const GetSourcesInput = z
  .strictObject({
    type: SourceType.optional(),
    venueId: NonEmptyString.max(64).describe("Only sources for this venue.").optional(),
    dueOnly: z
      .boolean()
      .describe(
        "When true, only sources due for a fetch. The server treats a missing value as false.",
      )
      .optional(),
  })
  .meta({ title: "GetSourcesInput", description: "List the sources to check in an ingest run." });
export type GetSourcesInput = z.infer<typeof GetSourcesInput>;

export const GetSourcesOutput = z
  .object({
    sources: z.array(SourceRecord).describe("Matching sources."),
  })
  .meta({ title: "GetSourcesOutput", description: "Result of get_sources." });
export type GetSourcesOutput = z.infer<typeof GetSourcesOutput>;

// ---- submit_event_candidates ----------------------------------------------

export const SubmitEventCandidatesInput = z
  .strictObject({
    ingestRunId: NonEmptyString.max(128).describe("Ingest run that produced the candidates."),
    candidates: z
      .array(EventCandidate)
      .min(1)
      .max(MAX_CANDIDATES_PER_MESSAGE)
      .describe(
        `Between 1 and ${MAX_CANDIDATES_PER_MESSAGE} candidates. Send more in further calls.`,
      ),
  })
  .meta({
    title: "SubmitEventCandidatesInput",
    description: "Queue extracted event candidates for validation, deduplication and storage.",
  });
export type SubmitEventCandidatesInput = z.infer<typeof SubmitEventCandidatesInput>;

export const SubmitEventCandidatesOutput = z
  .object({
    messageId: z.uuid().describe("Id of the queued EventCandidatesSubmitted message."),
    acceptedCount: z.int().min(0).describe("Number of candidates queued."),
  })
  .meta({
    title: "SubmitEventCandidatesOutput",
    description:
      "Result of submit_event_candidates. Invalid input is returned as a tool error instead.",
  });
export type SubmitEventCandidatesOutput = z.infer<typeof SubmitEventCandidatesOutput>;

// ---- record_source_fetch --------------------------------------------------

export const SourceFetchStatus = z.enum(["ok", "unchanged", "failed"]).meta({
  title: "SourceFetchStatus",
  description:
    'How a fetch went: "ok" (fetched, content new or changed), "unchanged" (fetched, same content hash as last time, extraction skipped) or "failed" (could not fetch).',
});
export type SourceFetchStatus = z.infer<typeof SourceFetchStatus>;

export const RecordSourceFetchInput = z
  .strictObject({
    sourceId: NonEmptyString.max(64).describe("SourceRecord.sourceId of the source fetched."),
    ingestRunId: NonEmptyString.max(128).describe("Ingest run that fetched the source."),
    fetchedAt: offsetDateTime("When the agent fetched (or tried to fetch) the source."),
    status: SourceFetchStatus,
    contentHash: NonEmptyString.max(128)
      .describe(
        'Hash of the fetched content, compared with SourceRecord.lastContentHash on the next run. Send it with "ok" and "unchanged"; ignored for "failed".',
      )
      .optional(),
    snapshotKey: NonEmptyString.max(1024)
      .describe("S3 key of the raw snapshot saved for this fetch, if one was saved.")
      .optional(),
    error: z.string().max(1000).describe('Short reason the fetch failed, for "failed".').optional(),
  })
  .meta({
    title: "RecordSourceFetchInput",
    description:
      "Record that a source was fetched, so get_sources(dueOnly) and the unchanged-content skip work on the next run. Safe to repeat.",
  });
export type RecordSourceFetchInput = z.infer<typeof RecordSourceFetchInput>;

export const RecordSourceFetchOutput = z
  .object({
    recorded: z
      .boolean()
      .describe(
        "False when a later fetch of this source was already recorded, so this one changed nothing.",
      ),
  })
  .meta({ title: "RecordSourceFetchOutput", description: "Result of record_source_fetch." });
export type RecordSourceFetchOutput = z.infer<typeof RecordSourceFetchOutput>;

/** Every Gateway tool, keyed by its MCP tool name. */
export const TOOLS = {
  lookup_events: { input: LookupEventsInput, output: LookupEventsOutput },
  get_sources: { input: GetSourcesInput, output: GetSourcesOutput },
  submit_event_candidates: {
    input: SubmitEventCandidatesInput,
    output: SubmitEventCandidatesOutput,
  },
  record_source_fetch: { input: RecordSourceFetchInput, output: RecordSourceFetchOutput },
} as const;
export type ToolName = keyof typeof TOOLS;
