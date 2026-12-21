/**
 * Hides shows the venue's own calendar no longer lists, and shows them again if it does.
 *
 * Called by `record_source_fetch` when the agent sends `listing`: the candidate key of every
 * show a complete, successful read of the source named (the agent sends it only for reads
 * that left nothing out; see agents/ingest venue_site.py `listing_complete`).
 *
 * The rule, for one source S of venue V on host H:
 *
 * - **In scope** are upcoming shows at V (starting after now, and no later than the latest
 *   show the listing named, `listedThrough`, so a calendar that shows only the next months
 *   never hides the shows after them) whose every listing (`EventSource`) is a `venue_site`
 *   page on H. A show any other site lists is never hidden here.
 * - A show in scope is **still listed** when any candidate linked to it carries a key the
 *   listing named. Keys are stable per listing (the show's own URL, mostly), so this does not
 *   depend on the worker having processed this run's candidates yet.
 * - Shows in scope and not still listed are hidden (`Event.removedAt`), unless that is too
 *   many at once (`holdReason`): then nothing is hidden and the check is recorded as `held`.
 * - Hidden shows the listing names again are shown again, whatever their date.
 *
 * Every check, applied, held or skipped, is a `ListingCheck` row: the audit trail.
 */
import type { ListingCheckOutcome, SourceListing } from "@greenroom/contracts";
import type { Prisma, PrismaClient } from "@greenroom/db/client";
import { hostOf } from "./worker.js";

/** Never hide more than this many shows in one check. */
export const MAX_REMOVALS_PER_CHECK = 10;
/** Never hide more than this share of the shows compared, beyond `ALWAYS_ALLOWED`. */
export const MAX_REMOVED_SHARE = 0.3;
/** This many may always go: a small calendar losing one or two shows is ordinary. */
export const ALWAYS_ALLOWED = 2;

export interface ListingCheckInput {
  sourceId: string;
  ingestRunId: string;
  fetchedAt: Date;
  listing: SourceListing;
}

export interface ListingCheckResult {
  outcome: ListingCheckOutcome;
  removed: number;
  restored: number;
  note?: string;
}

/**
 * Why hiding `missing` of `compared` shows looks like a broken page rather than a calendar
 * that changed, or undefined when it is fine to go ahead.
 */
export function holdReason(missing: number, compared: number, listed: number): string | undefined {
  if (missing === 0) return undefined;
  if (listed === 0) return `the listing named no shows, so none of ${compared} were hidden`;
  if (missing > MAX_REMOVALS_PER_CHECK) {
    return `${missing} of ${compared} shows are no longer listed (more than ${MAX_REMOVALS_PER_CHECK} at once), so none were hidden`;
  }
  if (missing > ALWAYS_ALLOWED && missing > compared * MAX_REMOVED_SHARE) {
    return `${missing} of ${compared} shows are no longer listed (more than ${MAX_REMOVED_SHARE * 100}%), so none were hidden`;
  }
  return undefined;
}

type Db = Pick<PrismaClient, "$transaction">;
type Tx = Prisma.TransactionClient;

/** Aurora may be resuming from pause (~15 s) when the transaction starts. */
const TRANSACTION_OPTIONS = { maxWait: 30_000, timeout: 30_000 };

export function checkListing(
  prisma: Db,
  input: ListingCheckInput,
  now: Date = new Date(),
): Promise<ListingCheckResult> {
  return prisma.$transaction((tx) => check(tx, input, now), TRANSACTION_OPTIONS);
}

async function check(tx: Tx, input: ListingCheckInput, now: Date): Promise<ListingCheckResult> {
  const { listing } = input;
  const listedThrough = listing.listedThrough ? new Date(listing.listedThrough) : undefined;
  const record = async (
    outcome: ListingCheckOutcome,
    fields: {
      comparedCount?: number;
      missingEventIds?: string[];
      restoredEventIds?: string[];
      note?: string;
    } = {},
  ): Promise<string> => {
    const row = await tx.listingCheck.create({
      data: {
        sourceId: input.sourceId,
        ingestRunId: input.ingestRunId,
        fetchedAt: input.fetchedAt,
        listedCount: listing.candidateKeys.length,
        listedThrough: listedThrough ?? null,
        comparedCount: fields.comparedCount ?? 0,
        outcome,
        missingEventIds: fields.missingEventIds ?? [],
        restoredEventIds: fields.restoredEventIds ?? [],
        note: fields.note?.slice(0, 1000) ?? null,
      },
      select: { id: true },
    });
    return row.id;
  };
  const skip = async (note: string): Promise<ListingCheckResult> => {
    await record("skipped", { note });
    return { outcome: "skipped", removed: 0, restored: 0, note };
  };

  const source = await tx.source.findUniqueOrThrow({
    where: { id: input.sourceId },
    select: { id: true, type: true, url: true, venueId: true },
  });
  const host = hostOf(source.url);
  if (source.type !== "venue_site" || !source.venueId || !host) {
    return skip("only a venue's own calendar can hide its shows");
  }
  // Two sources on one site would each see the other's shows as dropped.
  const siblings = await tx.source.findMany({
    where: { venueId: source.venueId, active: true, id: { not: source.id } },
    select: { url: true },
  });
  if (siblings.some((s) => hostOf(s.url) === host)) {
    return skip("another source lists this venue on the same site");
  }

  // Upcoming shows at the venue, visible or hidden, with every key ever linked to them.
  const events = await tx.event.findMany({
    where: { venueId: source.venueId, startsAt: { gt: now } },
    select: {
      id: true,
      startsAt: true,
      removedAt: true,
      sources: { select: { type: true, url: true } },
      candidates: {
        where: { outcome: { in: ["created", "merged", "unchanged"] } },
        select: { candidateKey: true },
        distinct: ["candidateKey"],
      },
    },
  });
  const listed = new Set(listing.candidateKeys);
  const inScope = events.filter(
    (e) =>
      e.sources.length > 0 &&
      e.sources.every((s) => s.type === "venue_site" && hostOf(s.url) === host),
  );
  const isListed = (e: (typeof inScope)[number]) =>
    e.candidates.some((c) => listed.has(c.candidateKey));

  const compared = inScope.filter(
    (e) => e.removedAt === null && (!listedThrough || e.startsAt <= listedThrough),
  );
  const missing = compared.filter((e) => !isListed(e)).map((e) => e.id);
  const restored = inScope.filter((e) => e.removedAt !== null && isListed(e)).map((e) => e.id);

  const held = holdReason(missing.length, compared.length, listed.size);
  const checkId = await record(held ? "held" : "applied", {
    comparedCount: compared.length,
    missingEventIds: missing,
    restoredEventIds: restored,
    ...(held ? { note: held } : {}),
  });
  // A show the venue names is shown again even when the check is held: it is listed.
  if (restored.length > 0) {
    await tx.event.updateMany({
      where: { id: { in: restored } },
      data: { removedAt: null, removedByCheckId: null },
    });
  }
  if (!held && missing.length > 0) {
    await tx.event.updateMany({
      where: { id: { in: missing } },
      data: { removedAt: now, removedByCheckId: checkId },
    });
  }
  return {
    outcome: held ? "held" : "applied",
    removed: held ? 0 : missing.length,
    restored: restored.length,
    ...(held ? { note: held } : {}),
  };
}
