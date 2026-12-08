/**
 * The database must be able to store everything the contract (ADR-005) allows, and
 * every contract field must have a home. Compares the committed migrations with the
 * committed JSON Schema, so both sides are what really ships.
 *
 * When the contract gains a field, the "every field is mapped" test fails: add a
 * column (and a migration) or map the field to `payload` / a relation below.
 */
import { describe, expect, it } from "vitest";
import {
  allMigrationsSql,
  contractFields,
  deref,
  loadContractSchema,
  must,
  parseSchemaSql,
  type ContractField,
} from "./sql.js";

const { enums, tables } = parseSchemaSql(allMigrationsSql());

/** A column in `table`, or a field kept somewhere other than a column of its own. */
type Target =
  | { column: string }
  | { relation: string } // stored in another table
  | { payload: true }; // kept in RawCandidate.payload only

interface Mapping {
  name: string;
  schema: ReturnType<typeof loadContractSchema>;
  table: string;
  /** Nested objects kept whole (relation or payload) rather than walked. */
  stopAt?: string[];
  fields: Record<string, Target>;
}

const col = (column: string): Target => ({ column });
const rel = (relation: string): Target => ({ relation });
const payload: Target = { payload: true };

const getSourcesOutput = loadContractSchema("tools/get_sources.output.schema.json");
const sourceRecord = must(getSourcesOutput.properties?.sources?.items, "SourceRecord schema");

const MAPPINGS: Mapping[] = [
  {
    name: "Venue",
    schema: loadContractSchema("venue.schema.json"),
    table: "Venue",
    fields: {
      id: col("id"),
      slug: col("slug"),
      name: col("name"),
      "address.street": col("street"),
      "address.city": col("city"),
      "address.region": col("region"),
      "address.postalCode": col("postalCode"),
      timezone: col("timezone"),
      websiteUrl: col("websiteUrl"),
      updatedAt: col("updatedAt"),
    },
  },
  {
    name: "Event",
    schema: loadContractSchema("event.schema.json"),
    table: "Event",
    stopAt: ["venue"],
    fields: {
      id: col("id"),
      venue: col("venueId"),
      title: col("title"),
      performers: rel("EventPerformer"),
      startsAt: col("startsAt"),
      doorsAt: col("doorsAt"),
      endsAt: col("endsAt"),
      timezone: col("timezone"),
      "price.isFree": col("isFree"),
      "price.min": col("priceMin"),
      "price.max": col("priceMax"),
      "price.currency": col("priceCurrency"),
      "price.notes": col("priceNotes"),
      ageRestriction: col("ageRestriction"),
      status: col("status"),
      ticketUrl: col("ticketUrl"),
      description: col("description"),
      genres: col("genres"),
      sources: rel("EventSource"),
      updatedAt: col("updatedAt"),
    },
  },
  {
    name: "EventCandidate",
    schema: loadContractSchema("event-candidate.schema.json"),
    table: "RawCandidate",
    stopAt: ["price"],
    fields: {
      schemaVersion: col("schemaVersion"),
      candidateKey: col("candidateKey"),
      ingestRunId: col("ingestRunId"),
      "source.type": col("sourceType"),
      "source.url": col("sourceUrl"),
      "source.fetchedAt": col("sourceFetchedAt"),
      "source.snapshotKey": col("snapshotKey"),
      "venue.venueId": col("venueIdHint"),
      "venue.name": col("venueName"),
      "venue.address": col("venueAddress"),
      title: col("title"),
      performers: payload,
      startsAt: col("startsAt"),
      doorsAt: payload,
      endsAt: payload,
      timezone: col("timezone"),
      price: payload,
      ageRestriction: payload,
      status: payload,
      ticketUrl: payload,
      description: payload,
      genres: payload,
      confidence: col("confidence"),
      uncertainFields: col("uncertainFields"),
      "extractedBy.agent": col("extractedByAgent"),
      "extractedBy.model": col("extractedByModel"),
    },
  },
  {
    name: "SourceRecord (get_sources output)",
    schema: sourceRecord,
    table: "Source",
    fields: {
      sourceId: col("id"),
      type: col("type"),
      url: col("url"),
      name: col("name"),
      venueId: col("venueId"),
      lastFetchedAt: col("lastFetchedAt"),
      lastContentHash: col("lastContentHash"),
    },
  },
  {
    name: "EventPerformer",
    schema: loadContractSchema("event-performer.schema.json"),
    table: "EventPerformer",
    fields: { name: rel("Performer"), role: col("role") },
  },
  {
    name: "EventSource",
    schema: loadContractSchema("event-source.schema.json"),
    table: "EventSource",
    fields: { type: col("type"), url: col("url") },
  },
];

/**
 * Strings the contract does not bound, and the column length chosen for them.
 * A longer value would fail the insert, so the worker must reject it first (ADR-010).
 * Follow-up: give these a `.max()` in packages/contracts and drop them from here.
 */
const UNBOUNDED_IN_CONTRACT = {
  /** `format: uri`. */
  url: 2048,
  /** IanaTimezone (pattern only). The longest IANA zone name is about 30 characters. */
  timezone: 64,
} as const;

/** Longest string some contract patterns accept. */
const PATTERN_MAX_LENGTH: Record<string, number> = {
  "^[A-Z]{2}$": 2, // Address.region
  "^\\d{5}(?:-\\d{4})?$": 10, // Address.postalCode
};

const SQL_TYPES_BY_JSON_TYPE: Record<string, RegExp> = {
  boolean: /^BOOLEAN$/,
  number: /^(?:DECIMAL\(\d+,\d+\)|REAL|DOUBLE PRECISION)$/,
  integer: /^(?:INTEGER|SMALLINT|BIGINT)$/,
};

function columnOf(table: string, column: string) {
  const found = tables.get(table)?.get(column);
  if (!found) throw new Error(`Column ${table}.${column} is not in the migrations`);
  return found;
}

describe("enums match the contract exactly", () => {
  it.each([
    ["SourceType", "source-type.schema.json"],
    ["AgeRestriction", "age-restriction.schema.json"],
    ["EventStatus", "event-status.schema.json"],
    ["PerformerRole", "performer-role.schema.json"],
  ])("%s", (sqlEnum, file) => {
    expect(enums.get(sqlEnum)).toEqual(loadContractSchema(file).enum);
  });
});

describe.each(MAPPINGS)("$name → $table", ({ schema, table, stopAt, fields }) => {
  const contract = contractFields(schema, stopAt);

  it("maps every contract field, and only real ones", () => {
    expect(Object.keys(fields).sort()).toEqual([...contract.keys()].sort());
  });

  const columns = Object.entries(fields).flatMap(([path, target]) =>
    "column" in target ? [[path, target.column] as const] : [],
  );

  it.each(columns)("%s fits in column %s", (path, column) => {
    const field = contract.get(path) as ContractField;
    const sql = columnOf(table, column);
    const json = deref(field.schema);

    // Nullability: optional in the contract ⇔ nullable column. Arrays are
    // NOT NULL-free in Prisma's SQL and default to '{}', so only scalars are checked.
    if (!sql.isArray && json.type !== "array") {
      expect(sql.nullable, `${table}.${column} nullable`).toBe(field.optional);
    }

    if (json.enum) {
      const enumName = sql.type.replaceAll('"', "");
      if (enums.has(enumName)) expect(enums.get(enumName)).toEqual(json.enum);
      else
        expect(sql.length, `${table}.${column} length`).toBeGreaterThanOrEqual(
          Math.max(...json.enum.map((v) => v.length)),
        );
      return;
    }

    const itemSchema = json.type === "array" ? deref(json.items ?? {}) : json;
    if (json.type === "array") expect(sql.isArray, `${table}.${column} is an array`).toBe(true);

    if (itemSchema.type === "object") {
      // A whole nested object kept as a foreign key (Event.venue → venueId).
      expect(sql.type, `${table}.${column} is a foreign key`).toBe("UUID");
    } else if (itemSchema.type === "string") {
      if (itemSchema.format === "date-time") {
        expect(sql.type).toBe("TIMESTAMPTZ(3)");
      } else if (sql.type === "UUID") {
        // Contract ids are strings of up to 64 characters; Greenroom issues UUIDs.
        expect(itemSchema.maxLength ?? Infinity).toBeGreaterThanOrEqual(36);
      } else if (itemSchema.format === "uri") {
        expect(sql.length).toBe(UNBOUNDED_IN_CONTRACT.url);
      } else if (path.split(".").at(-1) === "timezone" && itemSchema.maxLength === undefined) {
        expect(sql.length).toBe(UNBOUNDED_IN_CONTRACT.timezone);
      } else if (itemSchema.pattern && itemSchema.maxLength === undefined) {
        const max = PATTERN_MAX_LENGTH[itemSchema.pattern];
        expect(max, `known max length for pattern ${itemSchema.pattern}`).toBeDefined();
        expect(sql.length, `${table}.${column} length`).toBeGreaterThanOrEqual(max ?? Infinity);
      } else if (itemSchema.const !== undefined) {
        expect(sql.length).toBeGreaterThanOrEqual(String(itemSchema.const).length);
      } else {
        expect(itemSchema.maxLength, `contract max length of ${path}`).toBeDefined();
        expect(sql.length, `${table}.${column} length`).toBeGreaterThanOrEqual(
          itemSchema.maxLength ?? Infinity,
        );
      }
    } else {
      expect(sql.type).toMatch(
        must(SQL_TYPES_BY_JSON_TYPE[itemSchema.type ?? ""], `SQL types for ${itemSchema.type}`),
      );
    }
  });
});

describe("dedupe keys", () => {
  const sql = allMigrationsSql();

  it("makes an event unique by venue, local date and normalized title", () => {
    expect(sql).toContain(
      'CREATE UNIQUE INDEX "Event_dedupe_key" ON "Event"("venueId", "startsOn", "normalizedTitle");',
    );
    expect(columnOf("Event", "startsOn").type).toBe("DATE");
  });

  it("has trigram indexes for fuzzy title and performer matching", () => {
    expect(sql).toContain('CREATE EXTENSION IF NOT EXISTS "pg_trgm";');
    expect(sql).toContain('USING GIN ("normalizedTitle" gin_trgm_ops)');
    expect(sql).toContain('USING GIN ("normalizedName" gin_trgm_ops)');
  });

  it("makes a candidate idempotent per run and links it to its canonical event", () => {
    expect(sql).toContain(
      'CREATE UNIQUE INDEX "RawCandidate_ingestRunId_candidateKey_key" ON "RawCandidate"("ingestRunId", "candidateKey");',
    );
    expect(sql).toMatch(
      /"RawCandidate_eventId_fkey" FOREIGN KEY \("eventId"\) REFERENCES "Event"\("id"\) ON DELETE SET NULL/,
    );
    for (const column of ["normalizedTitle", "normalizedVenue", "startsOn", "contentHash"]) {
      expect(columnOf("RawCandidate", column).nullable).toBe(false);
    }
  });
});
