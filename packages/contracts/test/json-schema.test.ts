import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { emitJsonSchemas } from "../src/json-schema.js";

const schemaDir = join(import.meta.dirname, "..", "schema");

const onDisk = (): string[] =>
  readdirSync(schemaDir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".schema.json"))
    .map((e) => relative(schemaDir, join(e.parentPath, e.name)).split("\\").join("/"))
    .sort();

const containsRef = (node: unknown): boolean => {
  if (Array.isArray(node)) return node.some(containsRef);
  if (node === null || typeof node !== "object") return false;
  return Object.entries(node).some(([key, value]) => key === "$ref" || containsRef(value));
};

describe("emitted JSON Schema", () => {
  const emitted = emitJsonSchemas();

  it("matches the committed files exactly (run `pnpm codegen` if this fails)", () => {
    expect(onDisk()).toEqual(emitted.map((f) => f.path).sort());
    for (const file of emitted) {
      expect(readFileSync(join(schemaDir, file.path), "utf8"), file.path).toBe(file.content);
    }
  });

  it("is deterministic", () => {
    expect(emitJsonSchemas()).toEqual(emitted);
  });

  const docs = Object.fromEntries(
    emitted.map((f) => [f.path, JSON.parse(f.content) as Record<string, unknown>]),
  );
  const shared = emitted.filter((f) => !f.path.startsWith("tools/")).map((f) => f.path);

  it("titles every shared schema with the PascalCase of its file stem", () => {
    const pascal = (stem: string) =>
      stem.replace(/(^|-)([a-z0-9])/g, (_m, _dash: string, c: string) => c.toUpperCase());
    for (const path of shared) {
      expect(docs[path]?.title, path).toBe(pascal(path.replace(".schema.json", "")));
    }
    expect(shared).toEqual(
      expect.arrayContaining([
        "event-candidate.schema.json",
        "event-candidates-submitted.schema.json",
        "event.schema.json",
        "venue.schema.json",
      ]),
    );
  });

  it("links shared schemas only through relative $refs to emitted files", () => {
    const refs = (node: unknown): string[] => {
      if (Array.isArray(node)) return node.flatMap(refs);
      if (node === null || typeof node !== "object") return [];
      return Object.entries(node).flatMap(([key, value]) =>
        key === "$ref" && typeof value === "string" ? [value] : refs(value),
      );
    };
    for (const path of shared) {
      expect(docs[path]?.$defs, path).toBeUndefined();
      for (const ref of refs(docs[path])) expect(shared, `${path} -> ${ref}`).toContain(ref);
    }
    expect(refs(docs["event-candidates-submitted.schema.json"])).toEqual([
      "event-candidate.schema.json",
    ]);
  });

  it("forbids unknown keys on the ingest path and allows them on public shapes", () => {
    const strict = [
      "event-candidate.schema.json",
      "event-candidates-submitted.schema.json",
      "candidate-source.schema.json",
      "candidate-venue.schema.json",
      "extracted-by.schema.json",
      "performer.schema.json",
      "price.schema.json",
      "tools/lookup_events.input.schema.json",
      "tools/get_sources.input.schema.json",
      "tools/submit_event_candidates.input.schema.json",
      "tools/record_source_fetch.input.schema.json",
    ];
    const open = [
      "event.schema.json",
      "venue.schema.json",
      "address.schema.json",
      "event-source.schema.json",
      "event-performer.schema.json",
      "event-price.schema.json",
      "tools/lookup_events.output.schema.json",
      "tools/get_sources.output.schema.json",
      "tools/submit_event_candidates.output.schema.json",
      "tools/record_source_fetch.output.schema.json",
    ];
    for (const path of strict) expect(docs[path]?.additionalProperties, path).toBe(false);
    for (const path of open) expect(docs[path]?.additionalProperties, path).toBeUndefined();
  });

  it("emits draft 2020-12 with a $id on every file", () => {
    for (const file of emitted) {
      const doc = JSON.parse(file.content) as Record<string, unknown>;
      expect(doc.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
      expect(doc.$id).toBe(`https://greenroom.dev/schema/v1/${file.path}`);
    }
  });

  it("flattens tool schemas: no $ref and no $defs", () => {
    const tools = emitted.filter((f) => f.path.startsWith("tools/"));
    expect(tools).toHaveLength(8);
    for (const file of tools) {
      const doc = JSON.parse(file.content) as Record<string, unknown>;
      expect(containsRef(doc), file.path).toBe(false);
      expect(doc.$defs, file.path).toBeUndefined();
    }
  });
});
