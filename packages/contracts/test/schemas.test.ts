import { describe, expect, it } from "vitest";
import {
  Event,
  EventCandidate,
  OffsetDateTime,
  SCHEMA_VERSION,
  SubmitEventCandidatesInput,
} from "../src/index.js";
import publicEvent from "../fixtures/event/valid/merged-from-two-sources.json" with { type: "json" };
import venueSite from "../fixtures/event-candidate/valid/venue-site-listing.json" with { type: "json" };

describe("contract rules", () => {
  it("is schema version 1", () => {
    expect(SCHEMA_VERSION).toBe("1");
  });

  it.each(["2027-02-12T21:00:00-05:00", "2027-07-17T20:00:00-04:00", "2027-01-15T06:02:11.250Z"])(
    "accepts a date-time with an offset: %s",
    (value) => expect(OffsetDateTime.safeParse(value).success).toBe(true),
  );

  it.each(["2027-02-12T21:00:00", "2027-02-12", "Feb 12 2027 9pm"])(
    "rejects a date-time without an offset: %s",
    (value) => expect(OffsetDateTime.safeParse(value).success).toBe(false),
  );

  it("accepts the 0 and 1 confidence bounds", () => {
    expect(EventCandidate.safeParse({ ...venueSite, confidence: 0 }).success).toBe(true);
    expect(EventCandidate.safeParse({ ...venueSite, confidence: 1 }).success).toBe(true);
  });

  it("rejects unknown keys on the ingest path, including nested objects", () => {
    expect(EventCandidate.safeParse({ ...venueSite, somethingNew: true }).success).toBe(false);
    const nested = { ...venueSite, price: { ...venueSite.price, deposit: 5 } };
    expect(EventCandidate.safeParse(nested).success).toBe(false);
    const toolArgs = { ingestRunId: "r", candidates: [venueSite], dryRun: true };
    expect(SubmitEventCandidatesInput.safeParse(toolArgs).success).toBe(false);
  });

  it("ignores unknown keys on public read shapes", () => {
    const parsed = Event.parse({ ...publicEvent, somethingNew: true });
    expect(parsed).not.toHaveProperty("somethingNew");
    const nested = { ...publicEvent, price: { ...publicEvent.price, deposit: 5 } };
    expect(Event.safeParse(nested).success).toBe(true);
  });

  it("caps a submit_event_candidates call at 25 candidates", () => {
    const candidates = (n: number) => Array.from({ length: n }, () => venueSite);
    expect(
      SubmitEventCandidatesInput.safeParse({ ingestRunId: "r", candidates: candidates(25) })
        .success,
    ).toBe(true);
    expect(
      SubmitEventCandidatesInput.safeParse({ ingestRunId: "r", candidates: candidates(26) })
        .success,
    ).toBe(false);
    expect(SubmitEventCandidatesInput.safeParse({ ingestRunId: "r", candidates: [] }).success).toBe(
      false,
    );
  });
});
