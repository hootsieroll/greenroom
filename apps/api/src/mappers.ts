/**
 * Database rows → the public contract shapes (`Venue`, `Event` in @greenroom/contracts).
 * Optional contract fields are left out, never null: the contract has no nulls.
 */
import type { AgeRestriction, Event, EventStatus, Venue } from "@greenroom/contracts";
import type { Prisma } from "@greenroom/db/client";

/** The relations `toEvent` needs; pass this as `include` in event queries. */
export const EVENT_INCLUDE = {
  venue: true,
  performers: { include: { performer: true }, orderBy: { billingOrder: "asc" } },
  sources: { orderBy: { firstSeenAt: "asc" } },
} satisfies Prisma.EventInclude;

export type VenueRow = Prisma.VenueGetPayload<object>;
export type EventRow = Prisma.EventGetPayload<{ include: typeof EVENT_INCLUDE }>;

// Prisma enum names can't start with a digit, so the schema maps them (see schema.prisma).
const AGE_RESTRICTION: Record<EventRow["ageRestriction"], AgeRestriction> = {
  all_ages: "all_ages",
  age_18_plus: "18_plus",
  age_21_plus: "21_plus",
  unknown: "unknown",
};

export function toVenue(v: VenueRow): Venue {
  return {
    id: v.id,
    slug: v.slug,
    name: v.name,
    address: {
      ...optional("street", v.street),
      city: v.city,
      region: v.region,
      ...optional("postalCode", v.postalCode),
    },
    timezone: v.timezone,
    ...optional("websiteUrl", v.websiteUrl),
    updatedAt: v.updatedAt.toISOString(),
  };
}

export function toEvent(e: EventRow): Event {
  return {
    id: e.id,
    venue: toVenue(e.venue),
    title: e.title,
    performers: e.performers.map((p) => ({ name: p.performer.name, role: p.role })),
    startsAt: e.startsAt.toISOString(),
    ...optional("doorsAt", e.doorsAt?.toISOString()),
    ...optional("endsAt", e.endsAt?.toISOString()),
    timezone: e.timezone,
    price: {
      isFree: e.isFree,
      ...optional("min", e.priceMin?.toNumber()),
      ...optional("max", e.priceMax?.toNumber()),
      currency: "USD",
      ...optional("notes", e.priceNotes),
    },
    ageRestriction: AGE_RESTRICTION[e.ageRestriction],
    status: e.status satisfies EventStatus,
    ...optional("ticketUrl", e.ticketUrl),
    ...optional("description", e.description),
    ...(e.genres.length > 0 ? { genres: e.genres } : {}),
    sources: e.sources.map((s) => ({ type: s.type, url: s.url })),
    updatedAt: e.updatedAt.toISOString(),
  };
}

/** `{ [key]: value }` when value is present, `{}` when it is null or undefined. */
function optional<K extends string, V>(key: K, value: V | null | undefined): { [P in K]?: V } {
  return value === null || value === undefined ? {} : ({ [key]: value } as { [P in K]: V });
}
