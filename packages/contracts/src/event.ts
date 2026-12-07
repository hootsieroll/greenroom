import * as z from "zod";
import {
  AgeRestriction,
  EventStatus,
  IanaTimezone,
  NonEmptyString,
  EventPerformer,
  EventPrice,
  SourceType,
  httpUrl,
  offsetDateTime,
} from "./primitives.js";
import { Venue } from "./venue.js";

export const EventSource = z
  .object({
    type: SourceType,
    url: httpUrl("Link back to the source listing."),
  })
  .meta({
    id: "event-source",
    title: "EventSource",
    description: "A public source the event was found in.",
  });
export type EventSource = z.infer<typeof EventSource>;

export const Event = z
  .object({
    id: NonEmptyString.max(64).describe("Greenroom's stable event id."),
    venue: Venue,
    title: NonEmptyString.max(300).describe("Event title."),
    performers: z.array(EventPerformer).max(50).describe("Acts on the bill."),
    startsAt: offsetDateTime("Show start time, with UTC offset."),
    doorsAt: offsetDateTime("Doors time, with UTC offset, if known.").optional(),
    endsAt: offsetDateTime("End time, with UTC offset, if known.").optional(),
    timezone: IanaTimezone,
    price: EventPrice,
    ageRestriction: AgeRestriction,
    status: EventStatus,
    ticketUrl: httpUrl("Where to buy tickets.").optional(),
    description: z.string().max(5000).describe("Event description.").optional(),
    genres: z.array(NonEmptyString.max(50)).max(10).describe("Genres, lower case.").optional(),
    sources: z
      .array(EventSource)
      .min(1)
      .describe("Every source this event was found in, after deduplication."),
    updatedAt: offsetDateTime("When this record last changed."),
  })
  .meta({
    id: "event",
    title: "Event",
    description:
      "A deduplicated event as served by the public API and MCP server, with links to its sources. Clients must ignore unknown fields: new optional fields can appear without a version bump.",
  });
export type Event = z.infer<typeof Event>;
