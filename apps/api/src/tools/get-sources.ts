/**
 * `get_sources` (AgentCore Gateway tool): the active sources an ingest run should check.
 * Read-only; runs in the VPC.
 */
import { GetSourcesInput, type GetSourcesOutput, type SourceRecord } from "@greenroom/contracts";
import type { PrismaClient, Prisma } from "@greenroom/db/client";
import { isUuid, parseToolInput } from "./tool-input.js";

const HOUR_MS = 3_600_000;

type SourceRow = Prisma.SourceGetPayload<object>;

/** Never fetched, or last fetched at least `fetchIntervalHours` ago. */
export function isDue(source: SourceRow, now: Date): boolean {
  return (
    source.lastFetchedAt === null ||
    now.getTime() - source.lastFetchedAt.getTime() >= source.fetchIntervalHours * HOUR_MS
  );
}

export function toSourceRecord(s: SourceRow): SourceRecord {
  return {
    sourceId: s.id,
    type: s.type,
    url: s.url,
    name: s.name,
    ...(s.venueId ? { venueId: s.venueId } : {}),
    ...(s.lastFetchedAt ? { lastFetchedAt: s.lastFetchedAt.toISOString() } : {}),
    ...(s.lastContentHash ? { lastContentHash: s.lastContentHash } : {}),
  };
}

export async function getSources(
  prisma: Pick<PrismaClient, "source">,
  rawInput: unknown,
  now: Date = new Date(),
): Promise<GetSourcesOutput> {
  const input = parseToolInput("get_sources", GetSourcesInput, rawInput);
  if (input.venueId !== undefined && !isUuid(input.venueId)) return { sources: [] };
  const rows = await prisma.source.findMany({
    where: {
      active: true,
      ...(input.type ? { type: input.type } : {}),
      ...(input.venueId ? { venueId: input.venueId } : {}),
    },
    orderBy: [{ name: "asc" }, { id: "asc" }],
  });
  // A few dozen rows at most: the due check (a per-row interval) is simpler here than in SQL.
  const due = input.dueOnly ? rows.filter((s) => isDue(s, now)) : rows;
  return { sources: due.map(toSourceRecord) };
}
