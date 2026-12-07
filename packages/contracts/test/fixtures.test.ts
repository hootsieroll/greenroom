import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TOP_LEVEL_SCHEMAS } from "../src/json-schema.js";

const fixturesDir = join(import.meta.dirname, "..", "fixtures");

const listJson = (dir: string): string[] => {
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort();
  } catch {
    return [];
  }
};

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

describe("shared fixtures", () => {
  it("has a schema for every fixtures folder", () => {
    const stems = readdirSync(fixturesDir).sort();
    expect(stems).toEqual(Object.keys(TOP_LEVEL_SCHEMAS).sort());
  });

  for (const [stem, schema] of Object.entries(TOP_LEVEL_SCHEMAS)) {
    describe(stem, () => {
      const validDir = join(fixturesDir, stem, "valid");
      const invalidDir = join(fixturesDir, stem, "invalid");

      it("has valid and invalid fixtures", () => {
        expect(listJson(validDir).length).toBeGreaterThan(0);
        expect(listJson(invalidDir).length).toBeGreaterThan(0);
      });

      for (const file of listJson(validDir)) {
        it(`accepts valid/${file}`, () => {
          const result = schema.safeParse(readJson(join(validDir, file)));
          expect(result.error?.issues).toBeUndefined();
        });
      }

      for (const file of listJson(invalidDir)) {
        it(`rejects invalid/${file}`, () => {
          expect(schema.safeParse(readJson(join(invalidDir, file))).success).toBe(false);
        });
      }
    });
  }
});
