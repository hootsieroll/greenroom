import * as z from "zod";
import {
  AgeRestriction,
  EventStatus,
  IanaTimezone,
  NonEmptyString,
  Performer,
  Price,
  SchemaVersion,
  SourceType,
  httpUrl,
  offsetDateTime,
} from "./primitives.js";

export const CandidateSource = z
  .strictObject({
    type: SourceType,
    url: httpUrl("Page, post, calendar entry or image the event was read from."),
    fetchedAt: offsetDateTime("When the agent fetched the source."),
    snapshotKey: NonEmptyString.max(1024).describe(
      "S3 key of the raw snapshot saved for replay and evals.",
    ),
  })
  .meta({
    id: "candidate-source",
    title: "CandidateSource",
    description: "Where a candidate came from.",
  });
export type CandidateSource = z.infer<typeof CandidateSource>;

export const CandidateVenue = z
  .strictObject({
    venueId: NonEmptyString.max(64)
      .describe("Greenroom venue id, only when the agent matched a known venue.")
      .optional(),
    name: NonEmptyString.max(200).describe("Venue name as published."),
    address: z.string().max(300).describe("Address as published, if shown.").optional(),
  })
  .meta({
    id: "candidate-venue",
    title: "CandidateVenue",
    description: "The venue as the agent saw it. Matching to a known venue may happen later.",
  });
export type CandidateVenue = z.infer<typeof CandidateVenue>;

export const ExtractedBy = z
  .strictObject({
    agent: NonEmptyString.max(100).describe("Specialist agent name, for example venue_site."),
    model: NonEmptyString.max(200).describe("Model id used for extraction."),
  })
  .meta({
    id: "extracted-by",
    title: "ExtractedBy",
    description: "Which agent and model produced the candidate, for evals and cost attribution.",
  });
export type ExtractedBy = z.infer<typeof ExtractedBy>;

export const EventCandidate = z
  .strictObject({
    schemaVersion: SchemaVersion,
    candidateKey: NonEmptyString.max(256).describe(
      "Stable hash of the source and the source's own identity for the event. Resubmitting the same key is idempotent.",
    ),
    ingestRunId: NonEmptyString.max(128).describe("Ingest run that produced this candidate."),
    source: CandidateSource,
    venue: CandidateVenue,
    title: NonEmptyString.max(300).describe("Event title as published."),
    performers: z.array(Performer).max(50).describe("Acts on the bill; empty if none are named."),
    startsAt: offsetDateTime("Show start time, with UTC offset."),
    doorsAt: offsetDateTime("Doors time, with UTC offset, if published.").optional(),
    endsAt: offsetDateTime("End time, with UTC offset, if published.").optional(),
    timezone: IanaTimezone,
    price: Price,
    ageRestriction: AgeRestriction,
    status: EventStatus,
    ticketUrl: httpUrl("Where to buy tickets, if published.").optional(),
    description: z.string().max(5000).describe("Event description as published.").optional(),
    genres: z
      .array(NonEmptyString.max(50))
      .max(10)
      .describe("Genres, lower case, if the source names them.")
      .optional(),
    confidence: z
      .number()
      .min(0)
      .max(1)
      .describe("Overall extraction confidence from 0 (guess) to 1 (certain)."),
    uncertainFields: z
      .array(NonEmptyString.max(100))
      .describe(
        'Field paths the agent inferred rather than read, for example "startsAt" when a flyer shows no year. Empty when nothing was guessed.',
      ),
    extractedBy: ExtractedBy,
  })
  .meta({
    id: "event-candidate",
    title: "EventCandidate",
    description:
      "What an ingest agent believes it found at one source. Not yet a deduplicated event. Unknown is a valid answer: leave optional fields out rather than inventing data.",
  });
export type EventCandidate = z.infer<typeof EventCandidate>;
