/**
 * Reads the committed migration SQL and the committed contract JSON Schema, so the
 * alignment tests compare what the database will really have with what producers
 * really send.
 */
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const MIGRATIONS_DIR = fileURLToPath(new URL("../prisma/migrations/", import.meta.url));
const CONTRACT_SCHEMA_DIR = fileURLToPath(new URL("../../contracts/schema/", import.meta.url));

export function migrationDirs(): string[] {
  return readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/** Every migration, applied in order, as one script. */
export function allMigrationsSql(): string {
  return migrationDirs()
    .map((dir) => readFileSync(`${MIGRATIONS_DIR}${dir}/migration.sql`, "utf8"))
    .join("\n");
}

export interface Column {
  /** SQL type as written, for example `VARCHAR(300)`, `"AgeRestriction"`, `UUID`. */
  type: string;
  nullable: boolean;
  isArray: boolean;
  /** Declared length of VARCHAR(n) / CHAR(n), if any. */
  length?: number;
}

/** `value`, or throw: for regex groups that always match when the whole pattern does. */
export function must<T>(value: T | undefined | null, what: string): T {
  if (value === undefined || value === null) throw new Error(`Missing ${what}`);
  return value;
}

/** Parses the CREATE TYPE … AS ENUM and CREATE TABLE statements Prisma emits. */
export function parseSchemaSql(sql: string) {
  const enums = new Map<string, string[]>();
  for (const [, name = "", values = ""] of sql.matchAll(
    /CREATE TYPE "(\w+)" AS ENUM \(([^)]*)\);/g,
  )) {
    enums.set(
      name,
      [...values.matchAll(/'([^']*)'/g)].map((m) => m[1] ?? ""),
    );
  }

  const tables = new Map<string, Map<string, Column>>();
  for (const [, table = "", body = ""] of sql.matchAll(
    /CREATE TABLE "(\w+)" \(\n([\s\S]*?)\n\);/g,
  )) {
    const columns = new Map<string, Column>();
    for (const line of body.split("\n")) {
      const match = /^\s+"(\w+)" ("?\w+"?(?:\(\d+(?:,\d+)?\))?)(\[\])?(.*?),?$/.exec(line);
      if (!match) continue;
      const [, name = "", type = "", array, rest = ""] = match;
      const length = /^(?:VARCHAR|CHAR)\((\d+)\)$/.exec(type)?.[1];
      columns.set(name, {
        type,
        nullable: !rest.includes("NOT NULL"),
        isArray: array === "[]",
        ...(length ? { length: Number(length) } : {}),
      });
    }
    tables.set(table, columns);
  }
  return { enums, tables };
}

type JsonSchema = {
  $ref?: string;
  type?: string;
  enum?: string[];
  const?: unknown;
  maxLength?: number;
  format?: string;
  pattern?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
};

export function loadContractSchema(file: string): JsonSchema {
  return JSON.parse(readFileSync(`${CONTRACT_SCHEMA_DIR}${file}`, "utf8")) as JsonSchema;
}

/** Follow a relative file `$ref` (the contract uses no `$defs`). */
export function deref(schema: JsonSchema): JsonSchema {
  return schema.$ref ? deref(loadContractSchema(schema.$ref)) : schema;
}

export interface ContractField {
  path: string;
  schema: JsonSchema;
  /** True when the field, or any object on its path, may be left out. */
  optional: boolean;
}

/**
 * Every leaf field of an object schema, keyed by dotted path. Arrays and nested
 * objects listed in `stopAt` are leaves too.
 */
export function contractFields(
  root: JsonSchema,
  stopAt: string[] = [],
): Map<string, ContractField> {
  const out = new Map<string, ContractField>();
  const walk = (schema: JsonSchema, prefix: string, optional: boolean) => {
    const resolved = deref(schema);
    for (const [key, raw] of Object.entries(resolved.properties ?? {})) {
      const path = prefix ? `${prefix}.${key}` : key;
      const child = deref(raw);
      const childOptional = optional || !(resolved.required ?? []).includes(key);
      if (child.type === "object" && !stopAt.includes(path)) walk(child, path, childOptional);
      else out.set(path, { path, schema: child, optional: childOptional });
    }
  };
  walk(root, "", false);
  return out;
}
