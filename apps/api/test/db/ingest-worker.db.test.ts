/**
 * End to end: SQS records → handleSqsBatch → a real PostgreSQL 17 with the committed
 * migrations and the venue/source seed. Run with `pnpm --filter @greenroom/api test:db`
 * (Docker); skipped by plain `pnpm test`, which has no database.
 */
import { randomUUID } from "node:crypto";
import type { EventCandidate, EventCandidatesSubmitted } from "@greenroom/contracts";
import type { PrismaClient } from "@greenroom/db/client";
import type { SQSEvent, SQSRecord } from "aws-lambda";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPrismaClient } from "../../src/db.js";
import { handleSqsBatch } from "../../src/ingest/sqs.js";
import { AMBIGUOUS_REASON_PREFIX } from "../../src/ingest/worker.js";

const DATABASE_URL = process.env.INGEST_TEST_DATABASE_URL;

const GREY_EAGLE_CALENDAR = "https://www.thegreyeagle.com/calendar/";

function candidate(
  run: string,
  key: string,
  overrides: Partial<EventCandidate> = {},
): EventCandidate {
  return {
    schemaVersion: "1",
    candidateKey: key,
    ingestRunId: run,
    source: {
      type: "venue_site",
      url: `${GREY_EAGLE_CALENDAR}${key}`,
      fetchedAt: "2027-03-01T06:00:00Z",
      snapshotKey: `snapshots/2027-03-01/${key}.html`,
    },
    venue: { name: "The Grey Eagle" },
    title: "Big Thief",
    performers: [{ name: "Big Thief", role: "headliner" }],
    startsAt: "2027-03-05T20:00:00-05:00",
    timezone: "America/New_York",
    price: { isFree: false, min: 25, currency: "USD" },
    ageRestriction: "all_ages",
    status: "scheduled",
    confidence: 0.9,
    uncertainFields: [],
    extractedBy: { agent: "venue_site", model: "test-model" },
    ...overrides,
  };
}

function envelope(run: string, candidates: EventCandidate[]): EventCandidatesSubmitted {
  return { schemaVersion: "1", messageId: randomUUID(), ingestRunId: run, candidates };
}

function record(body: unknown, messageId = randomUUID()): SQSRecord {
  return {
    messageId,
    receiptHandle: "handle",
    body: typeof body === "string" ? body : JSON.stringify(body),
    attributes: {
      ApproximateReceiveCount: "1",
      SentTimestamp: "0",
      SenderId: "test",
      ApproximateFirstReceiveTimestamp: "0",
    },
    messageAttributes: {},
    md5OfBody: "",
    eventSource: "aws:sqs",
    eventSourceARN: "arn:aws:sqs:us-east-1:123456789012:candidates",
    awsRegion: "us-east-1",
  };
}

const batch = (...records: SQSRecord[]): SQSEvent => ({ Records: records });

describe.skipIf(!DATABASE_URL)("ingest worker against PostgreSQL", () => {
  let prisma: PrismaClient;
  let greyEagleId: string;

  const send = async (...messages: (EventCandidatesSubmitted | string)[]) => {
    const records = messages.map((m) => record(m));
    const result = await handleSqsBatch(prisma, batch(...records));
    return { result, records };
  };
  const rawFor = (run: string, key: string) =>
    prisma.rawCandidate.findUniqueOrThrow({
      where: { ingestRunId_candidateKey: { ingestRunId: run, candidateKey: key } },
    });
  const eventWith = (id: string) =>
    prisma.event.findUniqueOrThrow({
      where: { id },
      include: {
        sources: { orderBy: { firstSeenAt: "asc" } },
        performers: { include: { performer: true }, orderBy: { billingOrder: "asc" } },
      },
    });

  beforeAll(async () => {
    prisma = createPrismaClient({ DATABASE_URL });
    greyEagleId = (await prisma.venue.findUniqueOrThrow({ where: { slug: "the-grey-eagle" } })).id;
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });
  beforeEach(async () => {
    // Keep the seeded venues and sources; drop everything ingest wrote.
    await prisma.$executeRawUnsafe(
      `TRUNCATE "Event", "Performer", "IngestRun" RESTART IDENTITY CASCADE`,
    );
  });

  it("creates new events with performers, a linked source and run counters", async () => {
    const run = "run-new";
    const { result } = await send(
      envelope(run, [
        candidate(run, "big-thief", { doorsAt: "2027-03-05T19:00:00-05:00", genres: ["Indie"] }),
        candidate(run, "other-show", {
          title: "Bluegrass Jam",
          performers: [],
          // 00:30 local on the 6th: the local date, not the UTC one, is the key.
          startsAt: "2027-03-06T00:30:00-05:00",
          price: { isFree: true, currency: "USD" },
        }),
      ]),
    );
    expect(result.batchItemFailures).toEqual([]);

    const raw = await rawFor(run, "big-thief");
    expect(raw.outcome).toBe("created");
    expect(raw.processedAt).not.toBeNull();
    const event = await eventWith(raw.eventId ?? "");
    expect(event).toMatchObject({
      venueId: greyEagleId,
      title: "Big Thief",
      normalizedTitle: "big thief",
      isFree: false,
      ageRestriction: "all_ages",
      genres: ["indie"],
    });
    expect(event.startsOn.toISOString()).toBe("2027-03-05T00:00:00.000Z");
    expect(event.priceMin?.toNumber()).toBe(25);
    expect(event.performers.map((p) => [p.performer.name, p.role])).toEqual([
      ["Big Thief", "headliner"],
    ]);
    expect(event.sources).toHaveLength(1);
    const calendar = await prisma.source.findUniqueOrThrow({ where: { url: GREY_EAGLE_CALENDAR } });
    expect(event.sources[0]?.sourceId).toBe(calendar.id);
    expect(raw.sourceId).toBe(calendar.id);

    const late = await rawFor(run, "other-show");
    expect(late.outcome).toBe("created");
    expect(late.startsOn.toISOString()).toBe("2027-03-06T00:00:00.000Z");

    expect(await prisma.ingestRun.findUniqueOrThrow({ where: { id: run } })).toMatchObject({
      candidatesReceived: 2,
      candidatesCreated: 2,
      candidatesMerged: 0,
      candidatesRejected: 0,
    });
  });

  it("merges an exact duplicate (same venue, local date and normalized title) and keeps both sources", async () => {
    await send(envelope("run-1", [candidate("run-1", "big-thief")]));
    await send(
      envelope("run-2", [
        candidate("run-2", "ticketing-listing", {
          title: "BIG THIEF!",
          source: {
            type: "calendar",
            url: "https://tickets.example.com/big-thief-asheville",
            fetchedAt: "2027-03-02T06:00:00Z",
            snapshotKey: "snapshots/2027-03-02/tickets.html",
          },
          startsAt: "2027-03-05T21:00:00-05:00", // a different time on the same night
          ticketUrl: "https://tickets.example.com/big-thief-asheville",
          price: { isFree: false, min: 30, max: 35, currency: "USD" },
        }),
      ]),
    );

    expect(await prisma.event.count()).toBe(1);
    const raw = await rawFor("run-2", "ticketing-listing");
    expect(raw.outcome).toBe("merged");
    expect(raw.matchScore).toBeNull(); // exact key, no fuzzy score
    const event = await eventWith(raw.eventId ?? "");
    expect(event.sources.map((s) => s.type)).toEqual(["venue_site", "calendar"]);
    // Gaps are filled; what the first source said is kept.
    expect(event.ticketUrl).toBe("https://tickets.example.com/big-thief-asheville");
    expect(event.priceMin?.toNumber()).toBe(25);
    expect(event.priceMax?.toNumber()).toBe(35);
    expect(event.startsAt.toISOString()).toBe("2027-03-06T01:00:00.000Z");
    expect(await prisma.ingestRun.findUniqueOrThrow({ where: { id: "run-2" } })).toMatchObject({
      candidatesReceived: 1,
      candidatesMerged: 1,
    });
  });

  it("lets the venue's own website update its show, and other sources only fill gaps", async () => {
    await send(
      envelope("run-1", [
        candidate("run-1", "big-thief", {
          description: "Cut off…",
          price: { isFree: false, min: 25, currency: "USD" },
          ageRestriction: "unknown",
        }),
      ]),
    );
    // A ticketing site disagrees: it only fills what is missing.
    await send(
      envelope("run-2", [
        candidate("run-2", "elsewhere", {
          source: {
            type: "calendar",
            url: "https://tickets.example.com/big-thief",
            fetchedAt: "2027-03-02T06:00:00Z",
            snapshotKey: "snapshots/2027-03-02/tickets.html",
          },
          description: "Wrong",
          price: { isFree: false, min: 99, currency: "USD" },
          ageRestriction: "21_plus",
        }),
      ]),
    );
    // The venue changes its own listing (www. or not, any page of its site).
    await send(
      envelope("run-3", [
        candidate("run-3", "big-thief", {
          source: {
            type: "venue_site",
            url: "https://thegreyeagle.com/event/big-thief/",
            fetchedAt: "2027-03-03T06:00:00Z",
            snapshotKey: "snapshots/2027-03-03/api.json",
          },
          startsAt: "2027-03-05T21:00:00-05:00",
          description: "The whole description.",
          price: { isFree: true, currency: "USD" },
          ageRestriction: "all_ages",
        }),
      ]),
    );

    expect(await prisma.event.count()).toBe(1);
    const event = await eventWith((await rawFor("run-3", "big-thief")).eventId ?? "");
    expect(event.description).toBe("The whole description.");
    expect(event.startsAt.toISOString()).toBe("2027-03-06T02:00:00.000Z");
    expect(event.isFree).toBe(true);
    expect(event.priceMin).toBeNull();
    expect(event.ageRestriction).toBe("all_ages");
    expect(event.sources).toHaveLength(3);
  });

  it("keeps what the venue said when another source disagrees later", async () => {
    await send(envelope("run-1", [candidate("run-1", "big-thief", { description: "Ours." })]));
    await send(
      envelope("run-2", [
        candidate("run-2", "elsewhere", {
          source: {
            type: "venue_site", // a venue_site type, but another venue's website
            url: "https://othervenue.example/big-thief",
            fetchedAt: "2027-03-02T06:00:00Z",
            snapshotKey: "snapshots/2027-03-02/other.html",
          },
          description: "Theirs.",
          price: { isFree: true, currency: "USD" },
        }),
      ]),
    );
    const event = await eventWith((await rawFor("run-2", "elsewhere")).eventId ?? "");
    expect(event.description).toBe("Ours.");
    expect(event.isFree).toBe(false);
    expect(event.priceMin?.toNumber()).toBe(25);
  });

  it("merges a near-duplicate by trigram similarity plus the same headliner", async () => {
    await send(envelope("run-1", [candidate("run-1", "big-thief")]));
    await send(
      envelope("run-2", [
        candidate("run-2", "big-thief-with-support", {
          title: "Big Thief w/ Strand of Oaks",
          performers: [
            { name: "Big Thief", role: "headliner" },
            { name: "Strand of Oaks", role: "support" },
          ],
        }),
      ]),
    );

    expect(await prisma.event.count()).toBe(1);
    const raw = await rawFor("run-2", "big-thief-with-support");
    expect(raw.outcome).toBe("merged");
    expect(raw.matchScore).toBeCloseTo(0.34, 2);
    const event = await eventWith(raw.eventId ?? "");
    expect(event.title).toBe("Big Thief");
    expect(event.performers.map((p) => [p.performer.name, p.role, p.billingOrder])).toEqual([
      ["Big Thief", "headliner", 0],
      ["Strand of Oaks", "support", 1],
    ]);
    expect(event.sources).toHaveLength(2);
  });

  it("merges a near-duplicate on title similarity alone when it is high", async () => {
    const show = { performers: [], title: "Steep Canyon Rangers Holiday Show" };
    await send(envelope("run-1", [candidate("run-1", "scr", show)]));
    await send(
      envelope("run-2", [
        candidate("run-2", "scr-2", { ...show, title: "Steep Canyon Rangers: Holiday Shows" }),
      ]),
    );

    expect(await prisma.event.count()).toBe(1);
    const raw = await rawFor("run-2", "scr-2");
    expect(raw.outcome).toBe("merged");
    expect(raw.matchScore).toBeGreaterThan(0.9);
  });

  it("flags an ambiguous pair instead of guessing", async () => {
    const jazz = { performers: [], title: "Jazz Night" };
    await send(envelope("run-1", [candidate("run-1", "jazz", jazz)]));
    const existing = await rawFor("run-1", "jazz");
    await send(
      envelope("run-2", [
        candidate("run-2", "jazz-jam", { ...jazz, title: "Jazz Night Jam Session" }),
      ]),
    );

    expect(await prisma.event.count()).toBe(1); // not merged, not created
    const raw = await rawFor("run-2", "jazz-jam");
    expect(raw.outcome).toBe("rejected");
    expect(raw.eventId).toBeNull();
    expect(raw.matchScore).toBeCloseTo(0.52, 2);
    expect(raw.rejectReason).toContain(
      `${AMBIGUOUS_REASON_PREFIX}: possible duplicate of event ${existing.eventId}`,
    );
    expect(await prisma.ingestRun.findUniqueOrThrow({ where: { id: "run-2" } })).toMatchObject({
      candidatesReceived: 1,
      candidatesRejected: 1,
    });
  });

  it("creates a separate event for an unrelated show at the same venue and date", async () => {
    await send(envelope("run-1", [candidate("run-1", "big-thief")]));
    await send(
      envelope("run-1", [
        candidate("run-1", "late-show", {
          title: "Late Night Bluegrass Jam",
          performers: [{ name: "The Bluegrass Collective", role: "headliner" }],
        }),
      ]),
    );
    expect(await prisma.event.count()).toBe(2);
    expect((await rawFor("run-1", "late-show")).outcome).toBe("created");
  });

  it("treats a redelivered message as a no-op", async () => {
    const run = "run-redeliver";
    const message = envelope(run, [
      candidate(run, "big-thief"),
      candidate(run, "jazz", { title: "Jazz Night", performers: [] }),
    ]);
    await send(message);
    const before = await prisma.event.findMany({ orderBy: { id: "asc" } });

    // Redelivered later, and twice more at once (two worker instances, two connections).
    const { result } = await send(message);
    expect(result.batchItemFailures).toEqual([]);
    const second = createPrismaClient({ DATABASE_URL });
    try {
      const results = await Promise.all([
        handleSqsBatch(prisma, batch(record(message))),
        handleSqsBatch(second, batch(record(message))),
      ]);
      for (const r of results) expect(r.batchItemFailures).toEqual([]);
    } finally {
      await second.$disconnect();
    }

    expect(await prisma.event.findMany({ orderBy: { id: "asc" } })).toEqual(before);
    expect(await prisma.rawCandidate.count({ where: { ingestRunId: run } })).toBe(2);
    expect(await prisma.eventSource.count()).toBe(2);
    expect(await prisma.ingestRun.findUniqueOrThrow({ where: { id: run } })).toMatchObject({
      candidatesReceived: 2,
      candidatesCreated: 2,
    });
  });

  it("handles messages of one new run arriving at the same moment", async () => {
    // Each Lambda instance has its own connection; several rounds, as it is a race.
    const clients = Array.from({ length: 4 }, () => createPrismaClient({ DATABASE_URL }));
    const venues = ["The Grey Eagle", "The Orange Peel", "Jack of the Wood", "Highland Brewing"];
    try {
      await Promise.all(clients.map((c) => c.$queryRaw`SELECT 1`)); // connect first
      for (let round = 0; round < 15; round++) {
        const run = `run-parallel-${round}`;
        // One new performer, billed at four venues.
        const performers = [{ name: `New Act ${round}`, role: "headliner" as const }];
        const results = await Promise.all(
          clients.map((client, i) => {
            const show = candidate(run, `show-${round}-${i}`, {
              title: `Show ${round}`,
              startsAt: `2027-04-${10 + round}T20:00:00-04:00`, // a night of its own
              performers,
              venue: { name: venues[i] ?? "" },
            });
            return handleSqsBatch(client, batch(record(envelope(run, [show]))));
          }),
        );
        for (const r of results) expect(r.batchItemFailures).toEqual([]);
        expect(await prisma.ingestRun.findUniqueOrThrow({ where: { id: run } })).toMatchObject({
          candidatesReceived: 4,
          candidatesCreated: 4,
        });
        expect(
          await prisma.eventPerformer.count({
            where: { performer: { name: `New Act ${round}` } },
          }),
        ).toBe(4);
      }
    } finally {
      await Promise.all(clients.map((c) => c.$disconnect()));
    }
  });

  it("records an unchanged listing seen again in a later run", async () => {
    await send(envelope("run-1", [candidate("run-1", "big-thief")]));
    const first = await rawFor("run-1", "big-thief");
    const sourceBefore = await prisma.eventSource.findFirstOrThrow();

    await send(
      envelope("run-2", [
        candidate("run-2", "big-thief", {
          // Only run-specific fields differ, so the content hash is the same.
          source: {
            type: "venue_site",
            url: `${GREY_EAGLE_CALENDAR}big-thief`,
            fetchedAt: "2027-03-02T06:00:00Z",
            snapshotKey: "snapshots/2027-03-02/big-thief.html",
          },
          confidence: 0.7,
        }),
      ]),
    );

    const again = await rawFor("run-2", "big-thief");
    expect(again.outcome).toBe("unchanged");
    expect(again.contentHash).toBe(first.contentHash);
    expect(again.eventId).toBe(first.eventId);
    const sourceAfter = await prisma.eventSource.findFirstOrThrow();
    expect(sourceAfter.lastSeenAt.getTime()).toBeGreaterThan(sourceBefore.lastSeenAt.getTime());
    expect(await prisma.ingestRun.findUniqueOrThrow({ where: { id: "run-2" } })).toMatchObject({
      candidatesReceived: 1,
      candidatesCreated: 0,
      candidatesMerged: 0,
      candidatesRejected: 0,
    });
  });

  it("resolves venues by id hint and by alias, and rejects unknown ones", async () => {
    const run = "run-venues";
    await send(
      envelope(run, [
        candidate(run, "by-id", { venue: { venueId: greyEagleId, name: "GE" } }),
        candidate(run, "by-alias", {
          title: "Holiday Pops",
          performers: [],
          venue: { name: "U.S. Cellular Center" },
        }),
        candidate(run, "unknown", { venue: { name: "Somewhere Else Entirely" } }),
      ]),
    );
    expect((await rawFor(run, "by-id")).outcome).toBe("created");
    const byAlias = await rawFor(run, "by-alias");
    expect(byAlias.outcome).toBe("created");
    const harrahs = await prisma.venue.findUniqueOrThrow({
      where: { slug: "harrahs-cherokee-center-asheville" },
    });
    expect(
      (await prisma.event.findUniqueOrThrow({ where: { id: byAlias.eventId ?? "" } })).venueId,
    ).toBe(harrahs.id);
    const unknown = await rawFor(run, "unknown");
    expect(unknown.outcome).toBe("rejected");
    expect(unknown.rejectReason).toContain("unknown venue");
  });

  it("rejects candidates the columns cannot hold, and keeps the rest of the message", async () => {
    const run = "run-limits";
    await send(
      envelope(run, [
        candidate(run, "bad-zone", { timezone: "Mars/Olympus_Mons" }),
        candidate(run, "long-ticket-url", {
          ticketUrl: `https://tickets.example.com/${"x".repeat(2100)}`,
        }),
        candidate(run, "fine"),
      ]),
    );
    expect((await rawFor(run, "bad-zone")).rejectReason).toContain("not a known IANA zone");
    expect((await rawFor(run, "long-ticket-url")).rejectReason).toContain("ticketUrl is longer");
    expect((await rawFor(run, "fine")).outcome).toBe("created");
    expect(await prisma.ingestRun.findUniqueOrThrow({ where: { id: run } })).toMatchObject({
      candidatesReceived: 3,
      candidatesCreated: 1,
      candidatesRejected: 2,
    });
  });

  it("fails only the invalid message of a batch, so SQS retries it and then dead-letters it", async () => {
    const good = envelope("run-batch", [candidate("run-batch", "big-thief")]);
    const goodRecord = record(good);
    const badRecord = record({ ...good, schemaVersion: "2" });
    const notJson = record("{not json");
    const result = await handleSqsBatch(prisma, batch(goodRecord, badRecord, notJson));
    expect(result.batchItemFailures.map((f) => f.itemIdentifier).sort()).toEqual(
      [badRecord.messageId, notJson.messageId].sort(),
    );
    expect(await prisma.event.count()).toBe(1);
  });
});
