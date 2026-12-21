/**
 * Event search shared by `GET /events` (REST) and the `lookup_events` MCP tool.
 * Takes the Prisma client as an argument, so it runs with or without Nest.
 */
import type { Event } from "@greenroom/contracts";
import type { Prisma, PrismaClient } from "@greenroom/db/client";
import { EVENT_INCLUDE, toEvent } from "../mappers.js";

export interface EventSearch {
  /** Inclusive lower bound on `startsAt`. */
  from: Date;
  /** Exclusive upper bound on `startsAt`. */
  to?: Date;
  /** Restricts the venue, for example `{ slug }` or `{ id }`. */
  venue?: Prisma.VenueWhereInput;
  /** Case-insensitive match on the title or any performer name. */
  q?: string;
  limit: number;
}

export interface EventList {
  events: Event[];
  /** True when more events matched than were returned. */
  truncated: boolean;
}

type EventReader = Pick<PrismaClient, "event">;

/**
 * Shows anyone may see: not hidden because the venue's own calendar stopped listing them
 * (`Event.removedAt`, see src/ingest/listing-check.ts). Hidden shows stay in the database
 * and come back if the venue lists them again.
 */
export const VISIBLE = { removedAt: null } satisfies Prisma.EventWhereInput;

export async function searchEvents(prisma: EventReader, search: EventSearch): Promise<EventList> {
  const where: Prisma.EventWhereInput = {
    ...VISIBLE,
    startsAt: { gte: search.from, ...(search.to ? { lt: search.to } : {}) },
    ...(search.venue ? { venue: search.venue } : {}),
    ...(search.q
      ? {
          OR: [
            { title: { contains: search.q, mode: "insensitive" } },
            {
              performers: {
                some: { performer: { name: { contains: search.q, mode: "insensitive" } } },
              },
            },
          ],
        }
      : {}),
  };
  // One extra row tells us whether the list was cut short.
  const rows = await prisma.event.findMany({
    where,
    include: EVENT_INCLUDE,
    orderBy: [{ startsAt: "asc" }, { id: "asc" }],
    take: search.limit + 1,
  });
  return {
    events: rows.slice(0, search.limit).map(toEvent),
    truncated: rows.length > search.limit,
  };
}
