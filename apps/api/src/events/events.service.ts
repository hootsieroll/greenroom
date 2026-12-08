import type { Event } from "@greenroom/contracts";
import type { Prisma } from "@greenroom/db/client";
import { Injectable } from "@nestjs/common";
import { EVENT_INCLUDE, toEvent } from "../mappers.js";
import { PrismaService } from "../prisma.service.js";
import { DEFAULT_EVENT_LIMIT, type EventsQuery } from "../query.js";

export interface EventList {
  events: Event[];
  /** True when more events matched than were returned. */
  truncated: boolean;
}

@Injectable()
export class EventsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: EventsQuery, now: Date = new Date()): Promise<EventList> {
    const limit = query.limit ?? DEFAULT_EVENT_LIMIT;
    const where: Prisma.EventWhereInput = {
      startsAt: {
        gte: query.from ? new Date(query.from) : now,
        ...(query.to ? { lt: new Date(query.to) } : {}),
      },
      ...(query.venue ? { venue: { slug: query.venue } } : {}),
      ...(query.q
        ? {
            OR: [
              { title: { contains: query.q, mode: "insensitive" } },
              {
                performers: {
                  some: { performer: { name: { contains: query.q, mode: "insensitive" } } },
                },
              },
            ],
          }
        : {}),
    };
    // One extra row tells us whether the list was cut short.
    const rows = await this.prisma.event.findMany({
      where,
      include: EVENT_INCLUDE,
      orderBy: [{ startsAt: "asc" }, { id: "asc" }],
      take: limit + 1,
    });
    return { events: rows.slice(0, limit).map(toEvent), truncated: rows.length > limit };
  }

  async get(id: string): Promise<Event | null> {
    const row = await this.prisma.event.findUnique({ where: { id }, include: EVENT_INCLUDE });
    return row ? toEvent(row) : null;
  }
}
