/**
 * `record_source_fetch` (AgentCore Gateway tool): records that an agent fetched a source,
 * so `get_sources(dueOnly)` and the "content unchanged, skip extraction" check work on the
 * next run. Runs in the VPC.
 *
 * - `ok` / `unchanged`: moves `lastFetchedAt` and, when given, `lastContentHash`.
 * - `failed`: moves `lastFetchedAt` only (so a failing site is retried after its interval,
 *   not on every run) and keeps the last good content hash.
 *
 * Idempotent and order-safe: a fetch is applied only if it is not older than the one
 * already recorded, so a repeated call changes nothing new and a late, older call cannot
 * roll the source back (`recorded: false`). `ingestRunId`, `snapshotKey` and `error` have
 * no columns yet; they go to the function's logs with the outcome.
 *
 * With `listing` (status "ok" only) and a recorded fetch, the listing is checked against the
 * shows only this source lists: see ../ingest/listing-check.ts. An older fetch is never
 * checked, since a later one already said what the calendar lists.
 */
import { RecordSourceFetchInput, type RecordSourceFetchOutput } from "@greenroom/contracts";
import type { PrismaClient } from "@greenroom/db/client";
import { checkListing, type ListingCheckResult } from "../ingest/listing-check.js";
import { ToolInputError, isUuid, parseToolInput } from "./tool-input.js";

/** Clock skew tolerated between the agent and Lambda. */
const MAX_FUTURE_MS = 5 * 60_000;

export async function recordSourceFetch(
  prisma: Pick<PrismaClient, "source" | "$transaction">,
  rawInput: unknown,
  now: Date = new Date(),
): Promise<RecordSourceFetchOutput> {
  const input = parseToolInput("record_source_fetch", RecordSourceFetchInput, rawInput);
  const fetchedAt = new Date(input.fetchedAt);
  // A future time would block every real fetch after it.
  if (fetchedAt.getTime() > now.getTime() + MAX_FUTURE_MS) {
    throw new ToolInputError(
      `Invalid input for record_source_fetch: fetchedAt: ${input.fetchedAt} is in the future`,
    );
  }
  const unknownSource = () =>
    new ToolInputError(
      `Invalid input for record_source_fetch: sourceId: no source "${input.sourceId}" (use a sourceId from get_sources)`,
    );
  if (!isUuid(input.sourceId)) throw unknownSource();

  const { count } = await prisma.source.updateMany({
    where: {
      id: input.sourceId,
      OR: [{ lastFetchedAt: null }, { lastFetchedAt: { lte: fetchedAt } }],
    },
    data: {
      lastFetchedAt: fetchedAt,
      ...(input.status !== "failed" && input.contentHash
        ? { lastContentHash: input.contentHash }
        : {}),
    },
  });
  if (count === 0) {
    const exists = await prisma.source.findUnique({
      where: { id: input.sourceId },
      select: { id: true },
    });
    if (!exists) throw unknownSource();
  }

  const recorded = count > 0;
  let listing: ListingCheckResult | undefined;
  if (input.listing && input.status === "ok") {
    listing = recorded
      ? await checkListing(
          prisma,
          {
            sourceId: input.sourceId,
            ingestRunId: input.ingestRunId,
            fetchedAt,
            listing: input.listing,
          },
          now,
        )
      : {
          outcome: "skipped",
          removed: 0,
          restored: 0,
          note: "a later fetch of this source was already recorded",
        };
  }
  console.info({
    msg: "source fetch",
    recorded,
    sourceId: input.sourceId,
    ingestRunId: input.ingestRunId,
    status: input.status,
    fetchedAt: input.fetchedAt,
    ...(input.snapshotKey ? { snapshotKey: input.snapshotKey } : {}),
    ...(input.error ? { error: input.error } : {}),
    ...(listing ? { listing } : {}),
  });
  return { recorded, ...(listing ? { listing } : {}) };
}
