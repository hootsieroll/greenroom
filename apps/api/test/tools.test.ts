import { readFileSync } from "node:fs";
import type { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import {
  EventCandidate,
  EventCandidatesSubmitted,
  GetSourcesOutput,
  SubmitEventCandidatesOutput,
} from "@greenroom/contracts";
import type { PrismaClient } from "@greenroom/db/client";
import { describe, expect, it, vi } from "vitest";
import { getSources, isDue } from "../src/tools/get-sources.js";
import { lookupEvents } from "../src/tools/lookup-events.js";
import {
  INGEST_RUN_ID_ATTRIBUTE,
  submitEventCandidates,
} from "../src/tools/submit-event-candidates.js";
import { ToolInputError } from "../src/tools/tool-input.js";

const candidate = EventCandidate.parse(
  JSON.parse(
    readFileSync(
      new URL(
        "../../../packages/contracts/fixtures/event-candidate/valid/venue-site-listing.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ),
);
const RUN = candidate.ingestRunId;
const QUEUE_URL = "https://sqs.us-east-1.amazonaws.com/123456789012/candidates";

function fakeSqs() {
  const sent: SendMessageCommand[] = [];
  const sqs = {
    send: vi.fn((command: SendMessageCommand) => (sent.push(command), Promise.resolve({}))),
  };
  return { sqs: sqs as unknown as Pick<SQSClient, "send">, sent };
}

describe("submit_event_candidates", () => {
  it("sends one contract envelope with the run id as a message attribute", async () => {
    const { sqs, sent } = fakeSqs();
    const output = await submitEventCandidates(sqs, QUEUE_URL, {
      ingestRunId: RUN,
      candidates: [candidate, { ...candidate, candidateKey: "second" }],
    });
    expect(SubmitEventCandidatesOutput.parse(output)).toEqual(output);
    expect(output.acceptedCount).toBe(2);
    expect(sent).toHaveLength(1);
    const command = sent[0];
    if (!command) throw new Error("Nothing was sent.");
    const input = command.input;
    expect(input.QueueUrl).toBe(QUEUE_URL);
    expect(input.MessageAttributes?.[INGEST_RUN_ID_ATTRIBUTE]).toEqual({
      DataType: "String",
      StringValue: RUN,
    });
    const body = EventCandidatesSubmitted.parse(JSON.parse(input.MessageBody ?? ""));
    expect(body.messageId).toBe(output.messageId);
    expect(body.candidates).toHaveLength(2);
  });

  it.each([
    ["no candidates", { ingestRunId: RUN, candidates: [] }],
    ["an unknown key", { ingestRunId: RUN, candidates: [candidate], extra: 1 }],
    [
      "an invalid candidate",
      { ingestRunId: RUN, candidates: [{ ...candidate, startsAt: "soon" }] },
    ],
    ["a candidate from another run", { ingestRunId: "other-run", candidates: [candidate] }],
    ["nothing at all", undefined],
  ])("returns a tool error for %s and sends nothing", async (_name, input) => {
    const { sqs, sent } = fakeSqs();
    await expect(submitEventCandidates(sqs, QUEUE_URL, input)).rejects.toThrow(ToolInputError);
    expect(sent).toHaveLength(0);
  });

  it("names the offending field in the error", async () => {
    const { sqs } = fakeSqs();
    await expect(
      submitEventCandidates(sqs, QUEUE_URL, {
        ingestRunId: RUN,
        candidates: [{ ...candidate, confidence: 2 }],
      }),
    ).rejects.toThrow(/submit_event_candidates: candidates\.0\.confidence/);
  });
});

describe("lookup_events", () => {
  const prisma = (rows: unknown[] = []) => {
    const findMany = vi.fn(() => Promise.resolve(rows));
    return { client: { event: { findMany } } as unknown as Pick<PrismaClient, "event">, findMany };
  };
  const window = { startsOnOrAfter: "2027-01-01T00:00:00Z", startsBefore: "2027-02-01T00:00:00Z" };

  it("queries the window, venue and text, with one extra row for truncation", async () => {
    const { client, findMany } = prisma();
    const venueId = "0190f6a8-1c2b-7d3e-8f40-123456789abc";
    expect(await lookupEvents(client, { ...window, venueId, query: " thief ", limit: 10 })).toEqual(
      { events: [], truncated: false },
    );
    const args = findMany.mock.calls[0] as unknown as [
      { where: Record<string, unknown>; take: number },
    ];
    expect(args[0].take).toBe(11);
    expect(args[0].where).toMatchObject({
      startsAt: { gte: new Date(window.startsOnOrAfter), lt: new Date(window.startsBefore) },
      venue: { id: venueId },
    });
    expect(JSON.stringify(args[0].where)).toContain('"contains":"thief"');
  });

  it("answers a venue id that is not a UUID with no events, without a query", async () => {
    const { client, findMany } = prisma();
    expect(await lookupEvents(client, { ...window, venueId: "ven_x" })).toEqual({
      events: [],
      truncated: false,
    });
    expect(findMany).not.toHaveBeenCalled();
  });

  it("returns a tool error for invalid input", async () => {
    const { client } = prisma();
    await expect(lookupEvents(client, { startsOnOrAfter: "2027-01-01" })).rejects.toThrow(
      /lookup_events: .*startsBefore/,
    );
  });
});

describe("get_sources", () => {
  const now = new Date("2027-01-15T12:00:00Z");
  const row = (over: Record<string, unknown> = {}) => ({
    id: "0190f6a8-1c2b-7d3e-8f40-123456789abc",
    type: "venue_site" as const,
    url: "https://www.thegreyeagle.com/calendar/",
    name: "The Grey Eagle calendar",
    venueId: "0190f6a8-1c2b-7d3e-8f40-000000000001",
    active: true,
    fetchIntervalHours: 24,
    lastFetchedAt: null as Date | null,
    lastContentHash: null as string | null,
    createdAt: now,
    updatedAt: now,
    ...over,
  });

  it("maps rows to SourceRecord and leaves out what is unknown", async () => {
    const findMany = vi.fn(() => Promise.resolve([row()]));
    const output = await getSources({ source: { findMany } } as never, {}, now);
    expect(GetSourcesOutput.parse(output)).toEqual(output);
    expect(output.sources[0]).toEqual({
      sourceId: row().id,
      type: "venue_site",
      url: row().url,
      name: row().name,
      venueId: row().venueId,
    });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { active: true } }));
  });

  it("keeps only due sources when dueOnly is true", async () => {
    const fresh = row({ id: "fresh", lastFetchedAt: new Date("2027-01-15T06:00:00Z") });
    const stale = row({ id: "stale", lastFetchedAt: new Date("2027-01-14T06:00:00Z") });
    const never = row({ id: "never" });
    expect(isDue(fresh, now)).toBe(false);
    expect(isDue(stale, now)).toBe(true);
    const findMany = vi.fn(() => Promise.resolve([fresh, stale, never]));
    const output = await getSources({ source: { findMany } } as never, { dueOnly: true }, now);
    expect(output.sources.map((s) => s.sourceId)).toEqual(["stale", "never"]);
  });

  it("returns a tool error for an unknown source type", async () => {
    await expect(
      getSources({ source: { findMany: vi.fn() } } as never, { type: "rss" }),
    ).rejects.toThrow(ToolInputError);
  });
});
