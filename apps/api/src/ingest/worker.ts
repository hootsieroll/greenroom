/**
 * The ingest worker (ADR-001 §3, ADR-010 "Worker flow"): turns one validated
 * `EventCandidatesSubmitted` message into deduplicated events.
 *
 * Each candidate is handled in its own transaction:
 *
 * 1. Record the `RawCandidate`. The `(ingestRunId, candidateKey)` unique key makes an SQS
 *    redelivery a no-op: if the row already exists, the candidate was handled (the whole
 *    transaction committed) and nothing else happens.
 * 2. Apply the business rules the contract cannot express (lengths the columns cannot hold,
 *    a time zone `Intl` does not know, a title with nothing left after normalizing).
 * 3. Same listing, same content as a sighting already linked to an event → `unchanged`.
 * 4. Resolve the venue (the `venueId` hint, else the normalized name or an alias).
 * 5. Dedupe within the venue and local date: the exact key, then pg_trgm similarity plus
 *    the headliner (see dedupe.ts). Ambiguous pairs are flagged, never merged.
 * 6. Create or merge the `Event` with its performers and sources, set the candidate's
 *    outcome and bump the `IngestRun` counters, all in the same transaction. A listing on
 *    the venue's own website updates the show (and shows it again if its calendar had
 *    dropped it, see listing-check.ts); any other source only fills gaps.
 */
import {
  type AgeRestriction,
  type EventCandidate,
  type EventCandidatesSubmitted,
} from "@greenroom/contracts";
import {
  candidateContentHash,
  localDate,
  normalizeName,
  normalizeTitle,
  startsOnDate,
} from "@greenroom/db";
import { Prisma, type PrismaClient } from "@greenroom/db/client";
import { decide, type Peer } from "./dedupe.js";

/** Column limits the contract does not bound (ADR-010 "Lengths"). */
export const MAX_URL_LENGTH = 2048;
export const MAX_TIMEZONE_LENGTH = 64;
const MAX_NORMALIZED_TITLE = 300;
const MAX_NORMALIZED_NAME = 200;

/** Prefix of `RawCandidate.rejectReason` for a pair the worker would not decide alone. */
export const AMBIGUOUS_REASON_PREFIX = "ambiguous_duplicate";

export type CandidateResult =
  | { candidateKey: string; outcome: "created" | "merged" | "unchanged"; eventId: string }
  | { candidateKey: string; outcome: "rejected"; reason: string }
  /** Already recorded for this run: an SQS redelivery. */
  | { candidateKey: string; outcome: "duplicate" };

type Tx = Prisma.TransactionClient;

/** Aurora may be resuming from pause (~15 s) when the first transaction starts. */
const TRANSACTION_OPTIONS = { maxWait: 30_000, timeout: 30_000 };

const AGE_RESTRICTION: Record<AgeRestriction, Prisma.EventCreateInput["ageRestriction"]> = {
  all_ages: "all_ages",
  "18_plus": "age_18_plus",
  "21_plus": "age_21_plus",
  unknown: "unknown",
};

export async function processMessage(
  prisma: PrismaClient,
  message: EventCandidatesSubmitted,
  now: () => Date = () => new Date(),
): Promise<CandidateResult[]> {
  // The worker creates the run from the first message it sees (ADR-010). Messages of one run
  // arrive together: ON CONFLICT DO NOTHING lets both go on, where upsert() reads and then
  // inserts, so the slower one would fail.
  await prisma.ingestRun.createMany({ data: [{ id: message.ingestRunId }], skipDuplicates: true });
  const results: CandidateResult[] = [];
  for (const candidate of message.candidates) {
    results.push(
      await prisma.$transaction(
        (tx) => processCandidate(tx, message, candidate, now()),
        TRANSACTION_OPTIONS,
      ),
    );
  }
  return results;
}

/** Dedupe keys and the reason to reject, computed before anything is written. */
interface Prepared {
  contentHash: string;
  normalizedTitle: string;
  normalizedVenue: string;
  /** YYYY-MM-DD in the candidate's zone (UTC when the zone is unusable). */
  startsOn: string;
  rejectReason?: string;
}

export function prepare(message: EventCandidatesSubmitted, c: EventCandidate): Prepared {
  const problems: string[] = [];
  if (c.ingestRunId !== message.ingestRunId) {
    problems.push(`ingestRunId "${c.ingestRunId}" differs from the message's`);
  }
  for (const [field, value] of [
    ["source.url", c.source.url],
    ["ticketUrl", c.ticketUrl],
  ] as const) {
    if (value && value.length > MAX_URL_LENGTH) {
      problems.push(`${field} is longer than ${MAX_URL_LENGTH} characters`);
    }
  }
  if (c.timezone.length > MAX_TIMEZONE_LENGTH) {
    problems.push(`timezone is longer than ${MAX_TIMEZONE_LENGTH} characters`);
  }
  let startsOn: string;
  try {
    startsOn = localDate(c.startsAt, c.timezone);
  } catch {
    problems.push(`timezone "${c.timezone.slice(0, 80)}" is not a known IANA zone`);
    startsOn = localDate(c.startsAt, "UTC");
  }
  const normalizedTitle = normalizeTitle(c.title).slice(0, MAX_NORMALIZED_TITLE).trim();
  if (!normalizedTitle) problems.push("title has no letters or digits");
  return {
    contentHash: candidateContentHash(c),
    normalizedTitle,
    normalizedVenue: normalizeName(c.venue.name).slice(0, MAX_NORMALIZED_NAME).trim(),
    startsOn,
    ...(problems.length > 0 ? { rejectReason: problems.join("; ") } : {}),
  };
}

async function processCandidate(
  tx: Tx,
  message: EventCandidatesSubmitted,
  c: EventCandidate,
  now: Date,
): Promise<CandidateResult> {
  const prepared = prepare(message, c);
  const [raw] = await tx.rawCandidate.createManyAndReturn({
    data: [rawCandidateRow(message, c, prepared)],
    // ON CONFLICT DO NOTHING: a concurrent delivery waits for ours, then inserts nothing.
    skipDuplicates: true,
    select: { id: true },
  });
  if (!raw) return { candidateKey: c.candidateKey, outcome: "duplicate" };

  const result = await resolve(tx, c, prepared, raw.id, now);
  await tx.rawCandidate.update({
    where: { id: raw.id },
    data: {
      outcome: result.outcome,
      processedAt: now,
      ...("eventId" in result ? { eventId: result.eventId } : {}),
      ...("rejectReason" in result ? { rejectReason: result.rejectReason.slice(0, 1000) } : {}),
      ...(result.matchScore !== undefined ? { matchScore: result.matchScore } : {}),
      ...(result.sourceId ? { sourceId: result.sourceId } : {}),
    },
  });
  const counter = {
    created: "candidatesCreated",
    merged: "candidatesMerged",
    rejected: "candidatesRejected",
    unchanged: undefined,
  }[result.outcome];
  await tx.ingestRun.update({
    where: { id: message.ingestRunId },
    data: {
      candidatesReceived: { increment: 1 },
      ...(counter ? { [counter]: { increment: 1 } } : {}),
    },
  });
  return "eventId" in result
    ? { candidateKey: c.candidateKey, outcome: result.outcome, eventId: result.eventId }
    : { candidateKey: c.candidateKey, outcome: "rejected", reason: result.rejectReason };
}

type Resolution = { matchScore?: number; sourceId?: string } & (
  | { outcome: "created" | "merged" | "unchanged"; eventId: string }
  | { outcome: "rejected"; rejectReason: string }
);

async function resolve(
  tx: Tx,
  c: EventCandidate,
  prepared: Prepared,
  rawId: string,
  now: Date,
): Promise<Resolution> {
  if (prepared.rejectReason) return { outcome: "rejected", rejectReason: prepared.rejectReason };

  // Same listing, same content, already linked to an event: record the sighting only.
  const prior = await tx.rawCandidate.findFirst({
    where: {
      candidateKey: c.candidateKey,
      contentHash: prepared.contentHash,
      outcome: { in: ["created", "merged", "unchanged"] },
      eventId: { not: null },
      id: { not: rawId },
    },
    orderBy: { receivedAt: "desc" },
    select: { eventId: true, event: { select: { venueId: true, removedAt: true } } },
  });
  if (prior?.eventId && prior.event) {
    if (prior.event.removedAt !== null && (await isVenuesOwnListing(tx, prior.event.venueId, c))) {
      await tx.event.update({ where: { id: prior.eventId }, data: SHOWN_AGAIN });
    }
    const sourceId = await matchSource(tx, c.source.url, prior.event.venueId);
    await recordSource(tx, prior.eventId, c, sourceId, now);
    return { outcome: "unchanged", eventId: prior.eventId, ...(sourceId ? { sourceId } : {}) };
  }

  const venue = await resolveVenue(tx, c, prepared.normalizedVenue);
  if (typeof venue === "string") return { outcome: "rejected", rejectReason: venue };
  const sourceId = await matchSource(tx, c.source.url, venue.id);
  const withSource = sourceId ? { sourceId } : {};

  // Serialize matching per venue and night, so two candidates for one show (in parallel
  // worker instances) cannot both decide it is new.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${venue.id}:${prepared.startsOn}`}, 0))`;

  const startsOn = new Date(`${prepared.startsOn}T00:00:00.000Z`);
  const exact = await tx.event.findUnique({
    where: {
      venueId_startsOn_normalizedTitle: {
        venueId: venue.id,
        startsOn,
        normalizedTitle: prepared.normalizedTitle,
      },
    },
    select: { id: true },
  });
  if (exact) {
    await mergeInto(tx, exact.id, c, sourceId, now);
    return { outcome: "merged", eventId: exact.id, ...withSource };
  }

  const decision = decide(await peersOf(tx, venue.id, prepared, c));
  switch (decision.kind) {
    case "merge":
      await mergeInto(tx, decision.eventId, c, sourceId, now);
      return {
        outcome: "merged",
        eventId: decision.eventId,
        matchScore: decision.score,
        ...withSource,
      };
    case "ambiguous":
      // Not merged and not created: the dedupe reviewer (ADR-001) settles it.
      return {
        outcome: "rejected",
        rejectReason: `${AMBIGUOUS_REASON_PREFIX}: possible duplicate of event ${decision.eventId} (title similarity ${decision.score.toFixed(2)}): ${decision.reason}`,
        matchScore: decision.score,
        ...withSource,
      };
    case "new": {
      const eventId = await createEvent(tx, venue.id, c, prepared, sourceId, now);
      return { outcome: "created", eventId, ...withSource };
    }
  }
}

// ---- Venue and source --------------------------------------------------------

/** The venue, or why none could be chosen. Venues are curated: the worker never creates one. */
async function resolveVenue(
  tx: Tx,
  c: EventCandidate,
  normalizedVenue: string,
): Promise<{ id: string } | string> {
  const hint = c.venue.venueId;
  if (hint && UUID.test(hint)) {
    const byId = await tx.venue.findUnique({ where: { id: hint }, select: { id: true } });
    if (byId) return byId;
  }
  if (!normalizedVenue) return "venue name has no letters or digits";
  const byName = await tx.venue.findMany({
    where: { OR: [{ normalizedName: normalizedVenue }, { aliases: { has: normalizedVenue } }] },
    select: { id: true },
    take: 2,
  });
  if (byName.length === 1 && byName[0]) return byName[0];
  return byName.length === 0
    ? `unknown venue "${c.venue.name}"`
    : `venue "${c.venue.name}" matches more than one venue`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The configured source whose URL is, or is the longest prefix of, the listing's URL. */
async function matchSource(tx: Tx, url: string, venueId: string): Promise<string | undefined> {
  const sources = await tx.source.findMany({
    where: { OR: [{ venueId }, { venueId: null }] },
    select: { id: true, url: true },
  });
  return sources
    .filter((s) => url === s.url || url.startsWith(s.url))
    .sort((a, b) => b.url.length - a.url.length)[0]?.id;
}

// ---- Matching ----------------------------------------------------------------

function headlinerOf(c: EventCandidate): string | undefined {
  const name = c.performers.find((p) => p.role === "headliner")?.name;
  return name ? normalizeName(name) || undefined : undefined;
}

/** Every event at the venue on the local date, with title similarity and headliners. */
async function peersOf(
  tx: Tx,
  venueId: string,
  prepared: Prepared,
  c: EventCandidate,
): Promise<Peer[]> {
  const rows = await tx.$queryRaw<{ id: string; score: number; headliners: string[] }[]>`
    SELECT e."id"::text AS "id",
           similarity(e."normalizedTitle", ${prepared.normalizedTitle})::float8 AS "score",
           COALESCE(
             array_agg(p."normalizedName"::text) FILTER (WHERE ep."role" = 'headliner'),
             ARRAY[]::text[]
           ) AS "headliners"
    FROM "Event" e
    LEFT JOIN "EventPerformer" ep ON ep."eventId" = e."id"
    LEFT JOIN "Performer" p ON p."id" = ep."performerId"
    WHERE e."venueId" = ${venueId}::uuid AND e."startsOn" = ${prepared.startsOn}::date
    GROUP BY e."id"`;
  const headliner = headlinerOf(c);
  return rows.map((r) => ({
    eventId: r.id,
    score: Number(r.score),
    sameHeadliner: headliner !== undefined && r.headliners.includes(headliner),
  }));
}

// ---- Writes ------------------------------------------------------------------

async function createEvent(
  tx: Tx,
  venueId: string,
  c: EventCandidate,
  prepared: Prepared,
  sourceId: string | undefined,
  now: Date,
): Promise<string> {
  const event = await tx.event.create({
    data: {
      venue: { connect: { id: venueId } },
      title: c.title,
      normalizedTitle: prepared.normalizedTitle,
      startsAt: new Date(c.startsAt),
      startsOn: startsOnDate(c.startsAt, c.timezone),
      doorsAt: c.doorsAt ? new Date(c.doorsAt) : null,
      endsAt: c.endsAt ? new Date(c.endsAt) : null,
      timezone: c.timezone,
      isFree: c.price.isFree,
      priceMin: c.price.min ?? null,
      priceMax: c.price.max ?? null,
      priceCurrency: c.price.currency,
      priceNotes: c.price.notes ?? null,
      ageRestriction: AGE_RESTRICTION[c.ageRestriction],
      status: c.status,
      ticketUrl: c.ticketUrl ?? null,
      description: c.description ?? null,
      genres: normalizeGenres(c.genres ?? []),
    },
    select: { id: true },
  });
  await addPerformers(tx, event.id, c);
  await recordSource(tx, event.id, c, sourceId, now);
  return event.id;
}

/**
 * Merges a candidate into an existing event. Every source is kept.
 *
 * A listing on the venue's own website is the venue's word on its own show: what it states
 * replaces what we had (a new time, price or description). Anything else is conservative:
 * it fills gaps but never overwrites what another source said, except that a non-`scheduled`
 * status (cancelled, postponed, sold out) is news and is applied. The title stays, since
 * it is part of the dedupe key.
 */
async function mergeInto(
  tx: Tx,
  eventId: string,
  c: EventCandidate,
  sourceId: string | undefined,
  now: Date,
): Promise<void> {
  const e = await tx.event.findUniqueOrThrow({ where: { id: eventId } });
  const own = await isVenuesOwnListing(tx, e.venueId, c);
  const data: Prisma.EventUpdateInput = own ? venueUpdate(e, c) : fillGaps(e, c);
  // The venue lists a show its calendar had dropped: show it again. Another site listing it
  // does not, since the venue's word on its own show wins (listing-check.ts).
  if (own && e.removedAt !== null) Object.assign(data, SHOWN_AGAIN);
  const genres = normalizeGenres([...e.genres, ...(c.genres ?? [])]);
  if (genres.length !== e.genres.length) data.genres = genres;
  if (Object.keys(data).length > 0) await tx.event.update({ where: { id: eventId }, data });
  await addPerformers(tx, eventId, c);
  await recordSource(tx, eventId, c, sourceId, now);
}

type EventRow = Prisma.EventGetPayload<object>;

/** Undoes a removal by listing-check.ts. */
const SHOWN_AGAIN = {
  removedAt: null,
  removedByCheck: { disconnect: true },
} satisfies Prisma.EventUpdateInput;

/** Only what the event lacks. */
function fillGaps(e: EventRow, c: EventCandidate): Prisma.EventUpdateInput {
  return {
    ...(e.doorsAt === null && c.doorsAt ? { doorsAt: new Date(c.doorsAt) } : {}),
    ...(e.endsAt === null && c.endsAt ? { endsAt: new Date(c.endsAt) } : {}),
    ...(e.priceMin === null && c.price.min !== undefined ? { priceMin: c.price.min } : {}),
    ...(e.priceMax === null && c.price.max !== undefined ? { priceMax: c.price.max } : {}),
    ...(e.priceNotes === null && c.price.notes ? { priceNotes: c.price.notes } : {}),
    ...(e.ageRestriction === "unknown" && c.ageRestriction !== "unknown"
      ? { ageRestriction: AGE_RESTRICTION[c.ageRestriction] }
      : {}),
    ...(c.status !== "scheduled" && c.status !== e.status ? { status: c.status } : {}),
    ...(e.ticketUrl === null && c.ticketUrl ? { ticketUrl: c.ticketUrl } : {}),
    ...(e.description === null && c.description ? { description: c.description } : {}),
  };
}

/**
 * What the venue now says, field by field. A field the listing leaves out ("unknown is a
 * valid answer") keeps its value; only fields that differ are written.
 */
export function venueUpdate(e: EventRow, c: EventCandidate): Prisma.EventUpdateInput {
  const free = c.price.isFree;
  const stated = {
    startsAt: new Date(c.startsAt),
    doorsAt: c.doorsAt ? new Date(c.doorsAt) : undefined,
    endsAt: c.endsAt ? new Date(c.endsAt) : undefined,
    isFree: free,
    // A free show has no price, whatever an earlier listing said.
    priceMin: free ? null : c.price.min,
    priceMax: free ? null : c.price.max,
    priceNotes: c.price.notes,
    ageRestriction: c.ageRestriction === "unknown" ? undefined : AGE_RESTRICTION[c.ageRestriction],
    status: c.status,
    ticketUrl: c.ticketUrl,
    description: c.description,
  };
  const data: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(stated)) {
    if (value === undefined) continue;
    if (!sameValue(e[field as keyof EventRow], value)) data[field] = value;
  }
  return data as Prisma.EventUpdateInput;
}

function sameValue(current: unknown, next: unknown): boolean {
  if (current instanceof Date && next instanceof Date) return current.getTime() === next.getTime();
  if (current instanceof Prisma.Decimal) return next !== null && current.equals(next as number);
  return current === next;
}

/**
 * Whether the listing is on the venue's own website: a `venue_site` listing on the same
 * host as the venue's website or one of its configured sources (www. ignored).
 */
async function isVenuesOwnListing(tx: Tx, venueId: string, c: EventCandidate): Promise<boolean> {
  if (c.source.type !== "venue_site") return false;
  const host = hostOf(c.source.url);
  if (!host) return false;
  const venue = await tx.venue.findUniqueOrThrow({
    where: { id: venueId },
    select: { websiteUrl: true, sources: { select: { url: true } } },
  });
  return [venue.websiteUrl, ...venue.sources.map((s) => s.url)].some(
    (url) => url !== null && hostOf(url) === host,
  );
}

/** Lower-case host without `www.`, or undefined for something that is not a URL. */
export function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return undefined;
  }
}

/** Lower case, unique, at most 10 (the contract's limit). */
function normalizeGenres(genres: string[]): string[] {
  return [...new Set(genres.map((g) => g.trim().toLowerCase()).filter(Boolean))].slice(0, 10);
}

/** Adds the candidate's performers that are not on the bill yet, after the existing ones. */
async function addPerformers(tx: Tx, eventId: string, c: EventCandidate): Promise<void> {
  const existing = await tx.eventPerformer.findMany({
    where: { eventId },
    select: { billingOrder: true, performer: { select: { normalizedName: true } } },
  });
  const onBill = new Set(existing.map((p) => p.performer.normalizedName));
  let order = existing.reduce((max, p) => Math.max(max, p.billingOrder + 1), 0);
  for (const p of c.performers) {
    const normalizedName = normalizeName(p.name).slice(0, MAX_NORMALIZED_NAME).trim();
    if (!normalizedName || onBill.has(normalizedName)) continue;
    onBill.add(normalizedName);
    // Not upsert(), for the same reason as the run: another message may add the same act.
    await tx.performer.createMany({
      data: [{ name: p.name, normalizedName }],
      skipDuplicates: true,
    });
    const performer = await tx.performer.findUniqueOrThrow({
      where: { normalizedName },
      select: { id: true },
    });
    await tx.eventPerformer.create({
      data: { eventId, performerId: performer.id, role: p.role, billingOrder: order++ },
    });
  }
}

/** One `EventSource` per listing URL per event; a repeat sighting moves `lastSeenAt`. */
async function recordSource(
  tx: Tx,
  eventId: string,
  c: EventCandidate,
  sourceId: string | undefined,
  now: Date,
): Promise<void> {
  await tx.eventSource.upsert({
    where: { eventId_url: { eventId, url: c.source.url } },
    create: {
      eventId,
      url: c.source.url,
      type: c.source.type,
      firstSeenAt: now,
      lastSeenAt: now,
      ...(sourceId ? { sourceId } : {}),
    },
    update: { lastSeenAt: now, ...(sourceId ? { sourceId } : {}) },
  });
}

function rawCandidateRow(
  message: EventCandidatesSubmitted,
  c: EventCandidate,
  prepared: Prepared,
): Prisma.RawCandidateCreateManyInput {
  return {
    candidateKey: c.candidateKey,
    ingestRunId: message.ingestRunId,
    messageId: message.messageId,
    schemaVersion: c.schemaVersion,
    sourceType: c.source.type,
    // Over-long values are rejected (prepare), but the row must still fit; the full
    // values stay in `payload`.
    sourceUrl: c.source.url.slice(0, MAX_URL_LENGTH),
    sourceFetchedAt: new Date(c.source.fetchedAt),
    snapshotKey: c.source.snapshotKey,
    venueIdHint: c.venue.venueId ?? null,
    venueName: c.venue.name,
    venueAddress: c.venue.address ?? null,
    title: c.title,
    startsAt: new Date(c.startsAt),
    timezone: c.timezone.slice(0, MAX_TIMEZONE_LENGTH),
    confidence: c.confidence,
    uncertainFields: c.uncertainFields,
    extractedByAgent: c.extractedBy.agent,
    extractedByModel: c.extractedBy.model,
    payload: c as unknown as Prisma.InputJsonValue,
    contentHash: prepared.contentHash,
    normalizedTitle: prepared.normalizedTitle,
    normalizedVenue: prepared.normalizedVenue,
    startsOn: new Date(`${prepared.startsOn}T00:00:00.000Z`),
  };
}
