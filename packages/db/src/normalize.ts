/**
 * Dedupe keys (ADR-010). The ingest worker writes these into the `normalized*` and
 * `startsOn` columns; matching compares them, so there must be exactly one definition.
 */
import { createHash } from "node:crypto";

/**
 * Lower case, accents removed, `&` and `w/` spelled out, punctuation dropped,
 * whitespace collapsed. "Mötley Crüe & Friends!" → "motley crue and friends".
 */
export function normalizeText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "") // combining marks left by NFKD (accents)
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\bw\/(?=\s|\p{L}|\p{N})/gu, " with ")
    .replace(/['’]/g, "") // "Ain't" → "aint", not "ain t"
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/** A leading "the" says nothing about identity: "The Orange Peel" = "Orange Peel". */
const stripLeadingThe = (value: string) => value.replace(/^the (?=\S)/, "");

/** Venue and performer names. */
export function normalizeName(name: string): string {
  return stripLeadingThe(normalizeText(name));
}

/** Event titles. Kept conservative: fuzzy matching (pg_trgm) handles the rest. */
export function normalizeTitle(title: string): string {
  return stripLeadingThe(normalizeText(title));
}

/**
 * Calendar date (YYYY-MM-DD) of an instant in an IANA time zone: the `startsOn`
 * dedupe key. A 00:30 show belongs to the night it is listed under only if the
 * source says so; this returns the literal local date.
 */
export function localDate(instant: string | Date, timeZone: string): string {
  const date = typeof instant === "string" ? new Date(instant) : instant;
  if (Number.isNaN(date.getTime())) throw new RangeError(`Invalid instant: ${String(instant)}`);
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/** `localDate` as the value Prisma expects for a `@db.Date` column (UTC midnight). */
export function startsOnDate(instant: string | Date, timeZone: string): Date {
  return new Date(`${localDate(instant, timeZone)}T00:00:00.000Z`);
}

/** Candidate fields that change from run to run without the listing changing. */
const VOLATILE_CANDIDATE_FIELDS = new Set([
  "ingestRunId",
  "confidence",
  "uncertainFields",
  "extractedBy",
]);
const VOLATILE_SOURCE_FIELDS = new Set(["fetchedAt", "snapshotKey"]);

/** JSON with object keys sorted at every level, so equal values give equal strings. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * SHA-256 (hex) of what a candidate says about the event, ignoring run-specific
 * fields. Equal hashes across runs mean the listing did not change, so the worker
 * can record the sighting and skip the merge.
 */
export function candidateContentHash(candidate: Record<string, unknown>): string {
  const stable: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(candidate)) {
    if (VOLATILE_CANDIDATE_FIELDS.has(key)) continue;
    if (key === "source" && value !== null && typeof value === "object") {
      stable[key] = Object.fromEntries(
        Object.entries(value as Record<string, unknown>).filter(
          ([k]) => !VOLATILE_SOURCE_FIELDS.has(k),
        ),
      );
    } else {
      stable[key] = value;
    }
  }
  return createHash("sha256").update(canonicalJson(stable)).digest("hex");
}
