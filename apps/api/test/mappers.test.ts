import { Event, Venue } from "@greenroom/contracts";
import { Prisma } from "@greenroom/db/client";
import { describe, expect, it } from "vitest";
import { type EventRow, type VenueRow, toEvent, toVenue } from "../src/mappers.js";

const venueRow: VenueRow = {
  id: "01938f2e-0000-7000-8000-000000000001",
  slug: "the-orange-peel",
  name: "The Orange Peel",
  normalizedName: "orange peel",
  aliases: [],
  street: "101 Biltmore Ave",
  city: "Asheville",
  region: "NC",
  postalCode: null,
  timezone: "America/New_York",
  websiteUrl: null,
  createdAt: new Date("2026-12-01T00:00:00Z"),
  updatedAt: new Date("2026-12-02T00:00:00Z"),
};

const eventRow: EventRow = {
  id: "01938f2e-0000-7000-8000-0000000000e1",
  venueId: venueRow.id,
  title: "Late Night Band",
  normalizedTitle: "late night band",
  startsAt: new Date("2026-12-20T01:00:00Z"),
  startsOn: new Date("2026-12-19T00:00:00Z"),
  doorsAt: new Date("2026-12-20T00:00:00Z"),
  endsAt: null,
  timezone: "America/New_York",
  isFree: false,
  priceMin: new Prisma.Decimal("15.00"),
  priceMax: new Prisma.Decimal("20.50"),
  priceCurrency: "USD",
  priceNotes: "$15 adv / $20.50 dos",
  ageRestriction: "age_21_plus",
  status: "scheduled",
  ticketUrl: "https://example.com/tickets",
  description: null,
  genres: [],
  removedAt: null,
  removedByCheckId: null,
  createdAt: new Date("2026-12-01T00:00:00Z"),
  updatedAt: new Date("2026-12-03T00:00:00Z"),
  venue: venueRow,
  performers: [
    {
      eventId: "01938f2e-0000-7000-8000-0000000000e1",
      performerId: "p1",
      role: "headliner",
      billingOrder: 0,
      performer: {
        id: "p1",
        name: "Late Night Band",
        normalizedName: "late night band",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  ],
  sources: [
    {
      id: "s1",
      eventId: "01938f2e-0000-7000-8000-0000000000e1",
      sourceId: null,
      type: "venue_site",
      url: "https://example.com/shows/late-night-band",
      firstSeenAt: new Date(),
      lastSeenAt: new Date(),
    },
  ],
};

describe("toVenue", () => {
  it("produces a valid contract Venue and leaves out empty optional fields", () => {
    const venue = toVenue(venueRow);
    expect(Venue.parse(venue)).toEqual(venue);
    expect(venue.address).toEqual({ street: "101 Biltmore Ave", city: "Asheville", region: "NC" });
    expect(venue).not.toHaveProperty("websiteUrl");
  });
});

describe("toEvent", () => {
  it("produces a valid contract Event", () => {
    const event = toEvent(eventRow);
    expect(Event.parse(event)).toEqual(event);
  });

  it("maps prices, age restriction, performers and sources", () => {
    const event = toEvent(eventRow);
    expect(event.price).toEqual({
      isFree: false,
      min: 15,
      max: 20.5,
      currency: "USD",
      notes: "$15 adv / $20.50 dos",
    });
    expect(event.ageRestriction).toBe("21_plus");
    expect(event.performers).toEqual([{ name: "Late Night Band", role: "headliner" }]);
    expect(event.sources).toEqual([
      { type: "venue_site", url: "https://example.com/shows/late-night-band" },
    ]);
    expect(event.startsAt).toBe("2026-12-20T01:00:00.000Z");
  });

  it("leaves out null and empty optional fields", () => {
    const event = toEvent(eventRow);
    for (const key of ["endsAt", "description", "genres"]) {
      expect(event).not.toHaveProperty(key);
    }
  });
});
