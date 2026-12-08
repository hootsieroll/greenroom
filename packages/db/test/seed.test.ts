import { Address, Venue } from "@greenroom/contracts";
import { describe, expect, it } from "vitest";
import { seedStatements } from "../seed/seed-sql.js";
import { TIMEZONE, VENUES } from "../seed/venues.js";

describe("seed venues", () => {
  it("have unique slugs and source URLs", () => {
    const slugs = VENUES.map((v) => v.slug);
    const urls = VENUES.flatMap((v) => v.schedulePages.map((p) => p.url));
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(new Set(urls).size).toBe(urls.length);
  });

  it.each(VENUES)("$slug fits the public Venue contract", (v) => {
    const address = { street: v.street, city: v.city, region: v.region, postalCode: v.postalCode };
    expect(Address.safeParse(address).success).toBe(true);
    const venue = {
      id: "seed",
      slug: v.slug,
      name: v.name,
      address,
      timezone: TIMEZONE,
      websiteUrl: v.websiteUrl,
      updatedAt: "2026-12-07T00:00:00Z",
    };
    expect(Venue.safeParse(venue).error?.issues).toBeUndefined();
    expect(v.schedulePages.length).toBeGreaterThan(0);
  });

  it("emits one venue upsert per venue and one source upsert per schedule page", () => {
    const sql = seedStatements();
    const pages = VENUES.reduce((n, v) => n + v.schedulePages.length, 0);
    expect(sql.filter((s) => s.startsWith('INSERT INTO "Venue"'))).toHaveLength(VENUES.length);
    expect(sql.filter((s) => s.startsWith('INSERT INTO "Source"'))).toHaveLength(pages);
    expect(sql.every((s) => s.includes("ON CONFLICT"))).toBe(true);
  });

  it("escapes single quotes", () => {
    expect(seedStatements().join("\n")).toContain("'Harrah''s Cherokee Center - Asheville'");
  });
});
