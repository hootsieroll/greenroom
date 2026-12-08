import type { Event } from "@greenroom/contracts";
import { Controller, Get, NotFoundException, Param, Query } from "@nestjs/common";
import { EventsQuery, Uuid, parseOr400 } from "../query.js";
import { type EventList, EventsService } from "./events.service.js";

@Controller("events")
export class EventsController {
  constructor(private readonly events: EventsService) {}

  /** `GET /events?from&to&venue&q&limit`: upcoming events, earliest first. */
  @Get()
  list(@Query() query: Record<string, unknown>): Promise<EventList> {
    return this.events.list(parseOr400(EventsQuery, query));
  }

  @Get(":id")
  async get(@Param("id") id: string): Promise<Event> {
    // A malformed id can't match anything: answer 404 without a query.
    const event = Uuid.safeParse(id).success ? await this.events.get(id) : null;
    if (!event) throw new NotFoundException(`No event ${id}.`);
    return event;
  }
}
