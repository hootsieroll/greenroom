/**
 * record_source_fetch and get_sources against a real PostgreSQL with the seed.
 * Run with `pnpm --filter @greenroom/api test:db`; skipped by plain `pnpm test`.
 */
import type { PrismaClient } from "@greenroom/db/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPrismaClient } from "../../src/db.js";
import { getSources } from "../../src/tools/get-sources.js";
import { recordSourceFetch } from "../../src/tools/record-source-fetch.js";

const DATABASE_URL = process.env.INGEST_TEST_DATABASE_URL;
const GREY_EAGLE_CALENDAR = "https://www.thegreyeagle.com/calendar/";

describe.skipIf(!DATABASE_URL)("record_source_fetch against PostgreSQL", () => {
  let prisma: PrismaClient;
  let sourceId: string;
  const now = new Date("2027-01-15T12:00:00Z");
  const fetch = (over: Record<string, unknown> = {}) => ({
    sourceId,
    ingestRunId: "run-1",
    fetchedAt: "2027-01-15T06:00:00Z",
    status: "ok",
    contentHash: "hash-1",
    ...over,
  });
  const source = () => prisma.source.findUniqueOrThrow({ where: { id: sourceId } });
  const dueIds = async (at: Date) =>
    (await getSources(prisma, { dueOnly: true }, at)).sources.map((s) => s.sourceId);

  beforeAll(async () => {
    prisma = createPrismaClient({ DATABASE_URL });
    sourceId = (await prisma.source.findUniqueOrThrow({ where: { url: GREY_EAGLE_CALENDAR } })).id;
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });
  beforeEach(async () => {
    await prisma.source.updateMany({ data: { lastFetchedAt: null, lastContentHash: null } });
  });

  it("records an ok fetch, and get_sources then reports it and stops listing it as due", async () => {
    expect(await dueIds(now)).toContain(sourceId);
    expect(await recordSourceFetch(prisma, fetch(), now)).toEqual({ recorded: true });
    expect(await source()).toMatchObject({
      lastFetchedAt: new Date("2027-01-15T06:00:00Z"),
      lastContentHash: "hash-1",
    });
    const record = (await getSources(prisma, {}, now)).sources.find((s) => s.sourceId === sourceId);
    expect(record).toMatchObject({
      lastFetchedAt: "2027-01-15T06:00:00.000Z",
      lastContentHash: "hash-1",
    });
    expect(await dueIds(now)).not.toContain(sourceId);
    // Due again once its 24-hour interval has passed.
    expect(await dueIds(new Date("2027-01-16T06:00:00Z"))).toContain(sourceId);
  });

  it("is idempotent: the same call again changes nothing new", async () => {
    await recordSourceFetch(prisma, fetch(), now);
    const before = await source();
    expect(await recordSourceFetch(prisma, fetch(), now)).toEqual({ recorded: true });
    const after = await source();
    expect(after.lastFetchedAt).toEqual(before.lastFetchedAt);
    expect(after.lastContentHash).toBe(before.lastContentHash);
  });

  it("never rolls back to an older fetch", async () => {
    await recordSourceFetch(
      prisma,
      fetch({ fetchedAt: "2027-01-15T08:00:00Z", contentHash: "new" }),
      now,
    );
    expect(
      await recordSourceFetch(
        prisma,
        fetch({ fetchedAt: "2027-01-15T07:00:00Z", contentHash: "old" }),
        now,
      ),
    ).toEqual({ recorded: false });
    expect(await source()).toMatchObject({
      lastFetchedAt: new Date("2027-01-15T08:00:00Z"),
      lastContentHash: "new",
    });
  });

  it("records unchanged and failed fetches, keeping the last good hash on failure", async () => {
    await recordSourceFetch(prisma, fetch(), now);
    await recordSourceFetch(
      prisma,
      fetch({ fetchedAt: "2027-01-15T07:00:00Z", status: "unchanged" }),
      now,
    );
    await recordSourceFetch(
      prisma,
      fetch({
        fetchedAt: "2027-01-15T08:00:00Z",
        status: "failed",
        contentHash: "should-be-ignored",
        error: "HTTP 503",
      }),
      now,
    );
    expect(await source()).toMatchObject({
      lastFetchedAt: new Date("2027-01-15T08:00:00Z"),
      lastContentHash: "hash-1",
    });
  });

  it("returns a tool error for a source that does not exist", async () => {
    await expect(
      recordSourceFetch(prisma, fetch({ sourceId: "0190f6a8-1c2b-7d3e-8f40-000000000000" }), now),
    ).rejects.toThrow(/no source/);
  });
});
