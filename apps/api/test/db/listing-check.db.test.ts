/**
 * Hiding shows the venue's own calendar dropped (src/ingest/listing-check.ts), end to end:
 * candidates through the real worker, then record_source_fetch with a complete listing,
 * against PostgreSQL with the committed migrations and the seed.
 * Run with `pnpm --filter @greenroom/api test:db`; skipped by plain `pnpm test`.
 */
import { randomUUID } from "node:crypto";
import type { EventCandidate } from "@greenroom/contracts";
import type { PrismaClient } from "@greenroom/db/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPrismaClient } from "../../src/db.js";
import { searchEvents } from "../../src/events/search.js";
import { processMessage } from "../../src/ingest/worker.js";
import { recordSourceFetch } from "../../src/tools/record-source-fetch.js";

const DATABASE_URL = process.env.INGEST_TEST_DATABASE_URL;
const CALENDAR = "https://www.thegreyeagle.com/calendar/";
const SHOW_PAGE = "https://www.thegreyeagle.com/event/";
const NOW = new Date("2027-03-01T12:00:00Z");

describe.skipIf(!DATABASE_URL)("listing check against PostgreSQL", () => {
  let prisma: PrismaClient;
  let sourceId: string;
  let runs = 0;

  /** One show at the Grey Eagle, as the venue_site agent would submit it. */
  const show = (key: string, day: number, over: Partial<EventCandidate> = {}): EventCandidate => ({
    schemaVersion: "1",
    candidateKey: key,
    ingestRunId: "set-by-ingest",
    source: {
      type: "venue_site",
      url: `${SHOW_PAGE}${key}/`,
      fetchedAt: "2027-03-01T06:00:00Z",
      snapshotKey: `snapshots/${key}.html`,
    },
    venue: { name: "The Grey Eagle" },
    title: `Show ${key}`,
    performers: [{ name: `Band ${key}`, role: "headliner" }],
    startsAt: `2027-03-${String(day).padStart(2, "0")}T20:00:00-05:00`,
    timezone: "America/New_York",
    price: { isFree: false, min: 20, currency: "USD" },
    ageRestriction: "all_ages",
    status: "scheduled",
    confidence: 0.95,
    uncertainFields: [],
    extractedBy: { agent: "venue_site", model: "none:schema.org-jsonld" },
    ...over,
  });

  /** Runs candidates through the worker; returns each key's event id. */
  const ingest = async (...candidates: EventCandidate[]) => {
    const run = `run-${++runs}`;
    const results = await processMessage(
      prisma,
      {
        schemaVersion: "1",
        messageId: randomUUID(),
        ingestRunId: run,
        candidates: candidates.map((c) => ({ ...c, ingestRunId: run })),
      },
      () => NOW,
    );
    return Object.fromEntries(
      results.map((r) => [r.candidateKey, "eventId" in r ? r.eventId : ""]),
    );
  };

  let fetches = 0;
  /** record_source_fetch for the Grey Eagle calendar, each call a later fetch. */
  const fetchWith = (candidateKeys: string[], over: Record<string, unknown> = {}) =>
    recordSourceFetch(
      prisma,
      {
        sourceId,
        ingestRunId: `run-${runs}`,
        fetchedAt: new Date(NOW.getTime() - 60 * 60_000 + ++fetches * 1000).toISOString(),
        status: "ok",
        contentHash: `hash-${fetches}`,
        listing: { candidateKeys, listedThrough: "2027-03-31T23:00:00-04:00" },
        ...over,
      },
      NOW,
    );

  const removedAt = async (id: string) =>
    (await prisma.event.findUniqueOrThrow({ where: { id } })).removedAt;
  const visibleIds = async () =>
    (await searchEvents(prisma, { from: NOW, limit: 100 })).events.map((e) => e.id);

  beforeAll(async () => {
    prisma = createPrismaClient({ DATABASE_URL });
    sourceId = (await prisma.source.findUniqueOrThrow({ where: { url: CALENDAR } })).id;
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });
  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      `TRUNCATE "Event", "Performer", "IngestRun", "ListingCheck" RESTART IDENTITY CASCADE`,
    );
    await prisma.source.updateMany({ data: { lastFetchedAt: null, lastContentHash: null } });
  });

  it("hides an upcoming show only the venue listed once its calendar drops it, and nothing else", async () => {
    const ids = await ingest(
      ...["a", "b", "c", "d", "e", "dropped"].map((k, i) => show(k, 5 + i)),
      // Also listed by another site: stays.
      show("elsewhere", 20),
      // Over by now: the past is never touched.
      show("past", 1, { startsAt: "2027-02-20T20:00:00-05:00" }),
      // After the last show the listing names: out of its range.
      show("later", 5, { startsAt: "2027-06-01T20:00:00-04:00" }),
    );
    await ingest(
      show("other-site", 20, {
        title: "Show elsewhere",
        source: {
          type: "venue_site",
          url: "https://tickets.example.com/grey-eagle/show-elsewhere",
          fetchedAt: "2027-03-01T06:00:00Z",
          snapshotKey: "snapshots/other.html",
        },
      }),
    );

    const output = await fetchWith(["a", "b", "c", "d", "e"]);
    expect(output).toEqual({
      recorded: true,
      listing: { outcome: "applied", removed: 1, restored: 0 },
    });
    expect(await removedAt(ids.dropped ?? "")).toEqual(NOW);
    for (const key of ["a", "elsewhere", "past", "later"]) {
      expect(await removedAt(ids[key] ?? ""), key).toBeNull();
    }

    // Hidden from the public list (and lookup_events, which shares it), kept in the database.
    const visible = await visibleIds();
    expect(visible).not.toContain(ids.dropped);
    expect(visible).toContain(ids.a);

    // The audit trail says what was compared and what went.
    const check = await prisma.listingCheck.findFirstOrThrow({ where: { sourceId } });
    expect(check).toMatchObject({
      outcome: "applied",
      listedCount: 5,
      // a–e and dropped; not elsewhere (another site), past, or later (out of range).
      comparedCount: 6,
      missingEventIds: [ids.dropped],
      restoredEventIds: [],
      note: null,
    });
    expect(
      (await prisma.event.findUniqueOrThrow({ where: { id: ids.dropped ?? "" } })).removedByCheckId,
    ).toBe(check.id);
  });

  it("shows a hidden show again when the calendar lists it again", async () => {
    const ids = await ingest(...["a", "b", "c", "d"].map((k, i) => show(k, 5 + i)));
    await fetchWith(["a", "b", "c"]);
    expect(await removedAt(ids.d ?? "")).not.toBeNull();

    const output = await fetchWith(["a", "b", "c", "d"]);
    expect(output.listing).toEqual({ outcome: "applied", removed: 0, restored: 1 });
    const event = await prisma.event.findUniqueOrThrow({ where: { id: ids.d ?? "" } });
    expect(event).toMatchObject({ removedAt: null, removedByCheckId: null });
    expect(await visibleIds()).toContain(ids.d);
  });

  it("the worker shows a hidden show again when the venue lists it under a new key", async () => {
    const ids = await ingest(...["a", "b", "c", "d"].map((k, i) => show(k, 5 + i)));
    await fetchWith(["a", "b", "c"]);
    expect(await removedAt(ids.d ?? "")).not.toBeNull();

    // Same show (venue, night, title), new page on the venue's site: an exact merge.
    const again = await ingest(show("d-moved", 8, { title: "Show d" }));
    expect(again["d-moved"]).toBe(ids.d);
    expect(await removedAt(ids.d ?? "")).toBeNull();
  });

  it("another site listing a hidden show does not bring it back", async () => {
    const ids = await ingest(...["a", "b", "c", "d"].map((k, i) => show(k, 5 + i)));
    await fetchWith(["a", "b", "c"]);
    await ingest(
      show("aggregator", 8, {
        title: "Show d",
        source: {
          type: "calendar",
          url: "https://listings.example.com/show-d",
          fetchedAt: "2027-03-01T06:00:00Z",
          snapshotKey: "snapshots/agg.html",
        },
      }),
    );
    expect(await removedAt(ids.d ?? "")).not.toBeNull();
  });

  it("holds, hiding nothing, when too many shows would go at once", async () => {
    const ids = await ingest(
      ...["a", "b", "c", "d", "e", "f", "g", "h"].map((k, i) => show(k, 5 + i)),
    );
    // 4 of 8 missing: more than 30%, more than the 2 always allowed.
    const output = await fetchWith(["a", "b", "c", "d"]);
    expect(output.listing).toMatchObject({ outcome: "held", removed: 0, restored: 0 });
    expect(output.listing?.note).toMatch(/4 of 8 shows are no longer listed/);
    for (const id of Object.values(ids)) expect(await removedAt(id)).toBeNull();
    const check = await prisma.listingCheck.findFirstOrThrow({ where: { sourceId } });
    expect(check.outcome).toBe("held");
    expect(check.missingEventIds).toHaveLength(4);
  });

  it("holds when the listing names no shows at all", async () => {
    const ids = await ingest(show("a", 5), show("b", 6));
    const output = await fetchWith([], { listing: { candidateKeys: [] } });
    expect(output.listing).toMatchObject({ outcome: "held", removed: 0 });
    expect(await removedAt(ids.a ?? "")).toBeNull();
  });

  it("never checks an older fetch, nor an unchanged or failed one", async () => {
    const ids = await ingest(...["a", "b", "c", "d"].map((k, i) => show(k, 5 + i)));
    await recordSourceFetch(
      prisma,
      { sourceId, ingestRunId: "r", fetchedAt: "2027-03-01T11:00:00Z", status: "ok" },
      NOW,
    );
    const older = await fetchWith(["a", "b", "c"], { fetchedAt: "2027-03-01T10:00:00Z" });
    expect(older).toMatchObject({ recorded: false, listing: { outcome: "skipped" } });
    for (const status of ["unchanged", "failed"]) {
      const output = await fetchWith(["a", "b", "c"], {
        status,
        fetchedAt: "2027-03-01T11:30:00Z",
      });
      expect(output.listing).toBeUndefined();
    }
    expect(await removedAt(ids.d ?? "")).toBeNull();
    expect(await prisma.listingCheck.count({ where: { outcome: { not: "skipped" } } })).toBe(0);
  });

  it("skips when another source covers the venue on the same site", async () => {
    const ids = await ingest(...["a", "b", "c", "d"].map((k, i) => show(k, 5 + i)));
    const venueId = (await prisma.source.findUniqueOrThrow({ where: { id: sourceId } })).venueId;
    const sibling = await prisma.source.create({
      data: {
        type: "venue_site",
        url: "https://www.thegreyeagle.com/patio-shows/",
        name: "Grey Eagle patio",
        venueId,
      },
    });
    try {
      const output = await fetchWith(["a", "b", "c"]);
      expect(output.listing).toMatchObject({ outcome: "skipped", removed: 0 });
      expect(await removedAt(ids.d ?? "")).toBeNull();
    } finally {
      await prisma.source.delete({ where: { id: sibling.id } });
    }
  });
});
