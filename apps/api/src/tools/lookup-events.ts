/**
 * `lookup_events` (AgentCore Gateway tool): events Greenroom already knows about, so an
 * agent can tell new listings from known ones. Read-only; runs in the VPC.
 */
import { LookupEventsInput, type LookupEventsOutput } from "@greenroom/contracts";
import type { PrismaClient } from "@greenroom/db/client";
import { searchEvents } from "../events/search.js";
import { DEFAULT_EVENT_LIMIT } from "../query.js";
import { isUuid, parseToolInput } from "./tool-input.js";

export async function lookupEvents(
  prisma: Pick<PrismaClient, "event">,
  rawInput: unknown,
): Promise<LookupEventsOutput> {
  const input = parseToolInput("lookup_events", LookupEventsInput, rawInput);
  // A venue id that is not a UUID names no venue.
  if (input.venueId !== undefined && !isUuid(input.venueId)) {
    return { events: [], truncated: false };
  }
  const query = input.query?.trim();
  return searchEvents(prisma, {
    from: new Date(input.startsOnOrAfter),
    to: new Date(input.startsBefore),
    ...(input.venueId ? { venue: { id: input.venueId } } : {}),
    ...(query ? { q: query } : {}),
    limit: input.limit ?? DEFAULT_EVENT_LIMIT,
  });
}
