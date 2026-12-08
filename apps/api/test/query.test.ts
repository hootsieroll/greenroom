import { BadRequestException } from "@nestjs/common";
import { describe, expect, it } from "vitest";
import { EventsQuery, parseOr400 } from "../src/query.js";

describe("EventsQuery", () => {
  it("accepts an empty query", () => {
    expect(parseOr400(EventsQuery, {})).toEqual({});
  });

  it("coerces limit from the query string and trims q", () => {
    expect(parseOr400(EventsQuery, { limit: "10", q: "  jazz " })).toEqual({
      limit: 10,
      q: "jazz",
    });
  });

  it("ignores unknown parameters", () => {
    expect(parseOr400(EventsQuery, { utm_source: "x" })).toEqual({});
  });

  it.each([
    [{ limit: "0" }],
    [{ limit: "101" }],
    [{ limit: "ten" }],
    [{ from: "2026-12-20T20:00:00" }], // naive local time: no offset
    [{ venue: "Not A Slug" }],
    [{ from: "2026-12-21T00:00:00Z", to: "2026-12-20T00:00:00Z" }],
  ])("rejects %o with a 400", (input) => {
    expect(() => parseOr400(EventsQuery, input)).toThrow(BadRequestException);
  });
});
