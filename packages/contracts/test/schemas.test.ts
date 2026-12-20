import { describe, expect, it } from "vitest";
import {
  Event,
  EventCandidate,
  OffsetDateTime,
  RecordSourceFetchInput,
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

  describe("record_source_fetch input", () => {
    const fetch = {
      sourceId: "0190f6a8-1c2b-7d3e-8f40-123456789abc",
      ingestRunId: "run-2027-01-15-a1b2",
      fetchedAt: "2027-01-15T06:02:11Z",
      status: "ok",
      contentHash: "sha256:9f2c",
      snapshotKey: "snapshots/2027-01-15/hollow-lantern/9f2c.html",
    };

    it.each([
      ["an ok fetch", fetch],
      ["an unchanged fetch", { ...fetch, status: "unchanged", snapshotKey: undefined }],
      [
        "a failed fetch",
        { ...fetch, status: "failed", contentHash: undefined, error: "HTTP 503 from venue site" },
      ],
    ])("accepts %s", (_name, input) => {
      expect(RecordSourceFetchInput.safeParse(input).error?.issues).toBeUndefined();
    });

    it.each([
      ["an unknown status", { ...fetch, status: "skipped" }],
      ["a naive fetchedAt", { ...fetch, fetchedAt: "2027-01-15T06:02:11" }],
      ["a missing ingestRunId", { ...fetch, ingestRunId: undefined }],
      ["a too-long contentHash", { ...fetch, contentHash: "x".repeat(129) }],
      ["an empty contentHash", { ...fetch, contentHash: "" }],
      ["an unknown key", { ...fetch, httpStatus: 200 }],
    ])("rejects %s", (_name, input) => {
      expect(RecordSourceFetchInput.safeParse(input).success).toBe(false);
    });
  });
});
