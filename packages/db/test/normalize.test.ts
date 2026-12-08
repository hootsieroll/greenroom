import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  candidateContentHash,
  localDate,
  normalizeName,
  normalizeText,
  normalizeTitle,
  startsOnDate,
} from "../src/index.js";

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../../contracts/fixtures/event-candidate/valid/${name}`, import.meta.url),
      "utf8",
    ),
  ) as Record<string, unknown>;

describe("normalizeText", () => {
  it.each([
    ["Mötley Crüe & Friends!", "motley crue and friends"],
    ["  Big   Thief  ", "big thief"],
    ["Ain't No Grave", "aint no grave"],
    ["Headliner w/ Opener", "headliner with opener"],
    ["Dr. Dog — Live!", "dr dog live"],
    ["ＡＢＣ", "abc"],
  ])("%s → %s", (input, expected) => expect(normalizeText(input)).toBe(expected));
});

describe("normalizeName / normalizeTitle", () => {
  it("drops a leading 'the'", () => {
    expect(normalizeName("The Orange Peel")).toBe(normalizeName("Orange Peel"));
    expect(normalizeTitle("The Avett Brothers")).toBe("avett brothers");
  });

  it("keeps 'the' when it is the whole name or not at the start", () => {
    expect(normalizeName("The")).toBe("the");
    expect(normalizeName("Into the Woods")).toBe("into the woods");
  });

  it("treats casing, punctuation and accents as the same title", () => {
    expect(normalizeTitle("BEYONCÉ: Renaissance Night")).toBe(
      normalizeTitle("beyonce renaissance night"),
    );
  });
});

describe("localDate / startsOnDate", () => {
  it("uses the event's time zone, not UTC", () => {
    // 23:30 in Asheville on Feb 12 is already Feb 13 in UTC.
    expect(localDate("2027-02-12T23:30:00-05:00", "America/New_York")).toBe("2027-02-12");
    expect(localDate("2027-02-13T04:30:00Z", "America/New_York")).toBe("2027-02-12");
  });

  it("handles daylight saving time", () => {
    expect(localDate("2027-07-17T20:00:00-04:00", "America/New_York")).toBe("2027-07-17");
  });

  it("returns UTC midnight for Prisma @db.Date", () => {
    expect(startsOnDate("2027-02-12T23:30:00-05:00", "America/New_York").toISOString()).toBe(
      "2027-02-12T00:00:00.000Z",
    );
  });

  it("rejects an invalid instant", () => {
    expect(() => localDate("not a date", "America/New_York")).toThrow(RangeError);
  });
});

describe("candidateContentHash", () => {
  const candidate = fixture("venue-site-listing.json");

  it("is a SHA-256 hex digest", () => {
    expect(candidateContentHash(candidate)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("ignores run-specific fields and key order", () => {
    const source = candidate.source as Record<string, unknown>;
    const nextRun = {
      ...candidate,
      ingestRunId: "another-run",
      confidence: 0.42,
      uncertainFields: ["startsAt"],
      extractedBy: { agent: "other", model: "other-model" },
      source: { ...source, fetchedAt: "2030-01-01T00:00:00Z", snapshotKey: "x/y.html" },
    };
    const reordered = Object.fromEntries(Object.entries(nextRun).reverse());
    expect(candidateContentHash(reordered)).toBe(candidateContentHash(candidate));
  });

  it("changes when the listing changes", () => {
    expect(candidateContentHash({ ...candidate, status: "cancelled" })).not.toBe(
      candidateContentHash(candidate),
    );
    expect(candidateContentHash({ ...candidate, title: "Something else" })).not.toBe(
      candidateContentHash(candidate),
    );
  });
});
