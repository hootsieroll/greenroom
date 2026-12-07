/**
 * Turns the zod schemas into the committed JSON Schema files (ADR-005).
 *
 * Kept free of file-system access so tests can compare a fresh emit with the
 * files on disk. scripts/emit-json-schema.ts writes the result.
 */
import * as z from "zod";
import { EventCandidatesSubmitted } from "./envelope.js";
import { Event } from "./event.js";
import { EventCandidate } from "./event-candidate.js";
import { TOOLS } from "./tools.js";
import { Venue } from "./venue.js";

/**
 * Base of every `$id`. greenroom.dev is a placeholder: nothing is served there
 * yet, and validators never fetch `$id`. Change it if the project gets a domain.
 */
export const SCHEMA_ID_BASE = "https://greenroom.dev/schema/v1/";

const GENERATED_COMMENT =
  "Generated from the zod schemas in packages/contracts/src by `pnpm codegen`. Do not edit.";

type JsonSchema = Record<string, unknown>;

export interface EmittedFile {
  /** Path relative to packages/contracts/schema, with forward slashes. */
  path: string;
  /** File contents: 2-space JSON with a trailing newline. */
  content: string;
}

/**
 * Top-level schemas, keyed by file stem. Each has a fixtures folder of the same
 * name. Every schema with a .meta() `id` gets its own file too (see below).
 */
export const TOP_LEVEL_SCHEMAS = {
  "event-candidate": EventCandidate,
  "event-candidates-submitted": EventCandidatesSubmitted,
  event: Event,
  venue: Venue,
} as const satisfies Record<string, z.ZodType>;

const COMMON_OPTIONS = {
  target: "draft-2020-12",
  // The contract describes what producers send, so emit the input side. There
  // are no transforms or defaults, so input and output match. z.strictObject
  // emits `additionalProperties: false`; z.object leaves it out.
  io: "input",
  // Fail the build rather than silently emitting `{}` for a zod feature
  // JSON Schema cannot express.
  unrepresentable: "throw",
  cycles: "throw",
  // Only schemas with an `id` are shared; anything else reused is inlined, so
  // there are no generated `__schema0` names.
  reused: "inline",
} as const;

/** Copy of `obj` without the given keys. */
const omit = (obj: JsonSchema, ...keys: string[]): JsonSchema =>
  Object.fromEntries(Object.entries(obj).filter(([key]) => !keys.includes(key)));

/** Replace every `#/$defs/...` reference with a copy of its target and drop `$defs`. */
export function flattenRefs(doc: JsonSchema): JsonSchema {
  const defs = (doc.$defs ?? {}) as Record<string, JsonSchema>;
  const resolve = (node: unknown, stack: string[]): unknown => {
    if (Array.isArray(node)) return node.map((item) => resolve(item, stack));
    if (node === null || typeof node !== "object") return node;
    const obj = node as JsonSchema;
    if (typeof obj.$ref === "string") {
      const name = obj.$ref.replace("#/$defs/", "");
      const target = defs[name];
      if (!target) throw new Error(`Unresolvable ${obj.$ref}`);
      if (stack.includes(name)) throw new Error(`Cyclic $ref ${obj.$ref} cannot be flattened`);
      return {
        ...(resolve(target, [...stack, name]) as JsonSchema),
        ...(resolve(omit(obj, "$ref"), stack) as JsonSchema),
      };
    }
    const out: JsonSchema = {};
    for (const [key, value] of Object.entries(obj)) {
      if (key === "$defs") continue;
      out[key] = resolve(value, stack);
    }
    return out;
  };
  return resolve(doc, []) as JsonSchema;
}

/** Fixed order for root keywords; everything below keeps zod's (deterministic) order. */
const ROOT_KEY_ORDER = ["$schema", "$id", "$comment", "title", "description", "type"];

function finish(doc: JsonSchema, path: string): string {
  const withMeta: JsonSchema = { ...doc, $id: SCHEMA_ID_BASE + path, $comment: GENERATED_COMMENT };
  const ordered: JsonSchema = {};
  for (const key of ROOT_KEY_ORDER) if (key in withMeta) ordered[key] = withMeta[key];
  for (const key of Object.keys(withMeta)) if (!(key in ordered)) ordered[key] = withMeta[key];
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

const STEM = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Every JSON Schema file the contract package publishes, sorted by path.
 *
 * - `<id>.schema.json` for every schema registered with a .meta() `id`. Files
 *   point at each other with relative `$ref`s (for example
 *   `"$ref": "event-candidate.schema.json"`), which resolve against each
 *   file's `$id` because they all share SCHEMA_ID_BASE.
 * - `tools/<tool>.{input,output}.schema.json`, flattened with no `$ref`.
 */
export function emitJsonSchemas(): EmittedFile[] {
  const files: EmittedFile[] = [];

  const { schemas } = z.toJSONSchema(z.globalRegistry, {
    ...COMMON_OPTIONS,
    uri: (id) => `${id}.schema.json`,
  }) as { schemas: Record<string, JsonSchema> };
  for (const [id, doc] of Object.entries(schemas)) {
    if (!STEM.test(id)) throw new Error(`Schema id "${id}" must be a kebab-case file stem`);
    const path = `${id}.schema.json`;
    files.push({ path, content: finish(doc, path) });
  }

  for (const [tool, { input, output }] of Object.entries(TOOLS)) {
    for (const [direction, schema] of [
      ["input", input],
      ["output", output],
    ] as const) {
      const path = `tools/${tool}.${direction}.schema.json`;
      const doc = flattenRefs(z.toJSONSchema(schema, COMMON_OPTIONS) as JsonSchema);
      files.push({ path, content: finish(doc, path) });
    }
  }

  return files.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
}
