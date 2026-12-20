import { readFileSync } from "node:fs";
import { EventCandidatesSubmitted } from "@greenroom/contracts";
import { describe, expect, it } from "vitest";
import { AMBIGUOUS_SIMILARITY, MERGE_SIMILARITY, decide } from "../src/ingest/dedupe.js";
import { InvalidMessageError, parseMessage } from "../src/ingest/sqs.js";
import { MAX_URL_LENGTH, prepare } from "../src/ingest/worker.js";

const fixture = (path: string): string =>
  readFileSync(new URL(`../../../packages/contracts/fixtures/${path}`, import.meta.url), "utf8");
const message = EventCandidatesSubmitted.parse(
  JSON.parse(fixture("event-candidates-submitted/valid/two-candidates.json")),
);
const [first] = message.candidates;
if (!first) throw new Error("Fixture has no candidates.");

describe("decide (fuzzy dedupe)", () => {
  const peer = (eventId: string, score: number, sameHeadliner = false) => ({
    eventId,
    score,
    sameHeadliner,
  });

  it("creates when nothing at the venue and date looks alike", () => {
    expect(decide([])).toEqual({ kind: "new" });
    expect(decide([peer("a", 0.1)])).toEqual({ kind: "new" });
  });

  it("merges one strong title match", () => {
    expect(decide([peer("a", MERGE_SIMILARITY), peer("b", 0.1)])).toEqual({
      kind: "merge",
      eventId: "a",
      score: MERGE_SIMILARITY,
    });
  });

  it("merges a somewhat similar title when the headliner agrees", () => {
    expect(decide([peer("a", 0.34, true)])).toMatchObject({ kind: "merge", eventId: "a" });
  });

  it("flags a somewhat similar title without the headliner", () => {
    expect(decide([peer("a", 0.52)])).toMatchObject({
      kind: "ambiguous",
      eventId: "a",
      score: 0.52,
    });
  });

  it("flags the same headliner under an unrelated title", () => {
    expect(decide([peer("a", AMBIGUOUS_SIMILARITY - 0.1, true)])).toMatchObject({
      kind: "ambiguous",
      reason: expect.stringContaining("same headliner") as string,
    });
  });

  it("flags two strong matches instead of picking one", () => {
    expect(decide([peer("a", 0.7), peer("b", 0.9)])).toMatchObject({
      kind: "ambiguous",
      eventId: "b",
      reason: expect.stringContaining("2 events match") as string,
    });
  });
});

describe("prepare", () => {
  it("computes the dedupe keys in the candidate's time zone", () => {
    const p = prepare(message, first);
    expect(p.rejectReason).toBeUndefined();
    expect(p.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(p.normalizedTitle).not.toMatch(/[A-Z]/);
    expect(p.startsOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("rejects what the columns cannot hold or the zone database does not know", () => {
    const p = prepare(message, {
      ...first,
      timezone: "Mars/Olympus_Mons",
      source: { ...first.source, url: `https://x.example/${"a".repeat(MAX_URL_LENGTH)}` },
      title: "!!!",
    });
    expect(p.rejectReason).toContain("source.url is longer");
    expect(p.rejectReason).toContain("not a known IANA zone");
    expect(p.rejectReason).toContain("title has no letters or digits");
  });

  it("rejects a candidate from another run than its message", () => {
    expect(prepare(message, { ...first, ingestRunId: "other" }).rejectReason).toContain(
      "differs from the message",
    );
  });
});

describe("parseMessage", () => {
  it("accepts the contract fixture", () => {
    expect(parseMessage(fixture("event-candidates-submitted/valid/two-candidates.json"))).toEqual(
      message,
    );
  });

  it.each([
    ["not JSON", "{"],
    [
      "a wrong schema version",
      fixture("event-candidates-submitted/invalid/wrong-schema-version.json"),
    ],
    ["too many candidates", fixture("event-candidates-submitted/invalid/too-many-candidates.json")],
  ])("rejects %s as a permanent failure", (_name, body) => {
    expect(() => parseMessage(body)).toThrow(InvalidMessageError);
  });
});
