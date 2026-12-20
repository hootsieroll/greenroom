import type { Event } from "@greenroom/contracts";
import { Injectable } from "@nestjs/common";
import { EVENT_INCLUDE, toEvent } from "../mappers.js";
import { PrismaService } from "../prisma.service.js";
import { DEFAULT_EVENT_LIMIT, type EventsQuery } from "../query.js";
import { VISIBLE, searchEvents, type EventList } from "./search.js";

export type { EventList } from "./search.js";

@Injectable()
export class EventsService {
  constructor(private readonly prisma: PrismaService) {}

  list(query: EventsQuery, now: Date = new Date()): Promise<EventList> {
    return searchEvents(this.prisma, {
      from: query.from ? new Date(query.from) : now,
      ...(query.to ? { to: new Date(query.to) } : {}),
      ...(query.venue ? { venue: { slug: query.venue } } : {}),
      ...(query.q ? { q: query.q } : {}),
      limit: query.limit ?? DEFAULT_EVENT_LIMIT,
    });
  }

  async get(id: string): Promise<Event | null> {
    // A hidden show is a 404, as if it were gone (it may come back).
    const row = await this.prisma.event.findFirst({
      where: { id, ...VISIBLE },
      include: EVENT_INCLUDE,
    });
    return row ? toEvent(row) : null;
  }
}
