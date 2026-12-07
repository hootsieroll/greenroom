/**
 * Shared enums and primitives used across the contract (ADR-005).
 *
 * Only features that survive zod → JSON Schema → pydantic belong here: no
 * transforms, no defaults, no custom refinements.
 */
import * as z from "zod";

export const SCHEMA_VERSION = "1";

/** `schemaVersion` is a major version only. See ADR-005 "Versioning". */
export const SchemaVersion = z
  .literal(SCHEMA_VERSION)
  .describe('Contract major version. Always "1" in v1; bumped only for breaking changes.');

export const SourceType = z.enum(["venue_site", "social", "calendar", "flyer", "submission"]).meta({
  id: "source-type",
  title: "SourceType",
  description:
    "Kind of source an event was found in: a venue's own website, a public social post, a public calendar or feed, a flyer image, or a voluntary submission.",
});
export type SourceType = z.infer<typeof SourceType>;

export const AgeRestriction = z.enum(["all_ages", "18_plus", "21_plus", "unknown"]).meta({
  id: "age-restriction",
  title: "AgeRestriction",
  description: 'Minimum age for entry. Use "unknown" when the source does not say.',
});
export type AgeRestriction = z.infer<typeof AgeRestriction>;

export const EventStatus = z.enum(["scheduled", "cancelled", "postponed", "sold_out"]).meta({
  id: "event-status",
  title: "EventStatus",
  description: "Whether the show is going ahead as listed.",
});
export type EventStatus = z.infer<typeof EventStatus>;

export const PerformerRole = z.enum(["headliner", "support"]).meta({
  id: "performer-role",
  title: "PerformerRole",
  description: "Billing position of a performer on the night.",
});
export type PerformerRole = z.infer<typeof PerformerRole>;

/**
 * IANA time zone name such as `America/New_York`, or `UTC`. Checked by shape
 * only, so the same rule holds in TypeScript, JSON Schema and pydantic.
 */
export const IanaTimezone = z
  .string()
  .regex(/^(?:UTC|[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+)$/)
  .describe("IANA time zone name, for example America/New_York.");

/**
 * ISO 8601 / RFC 3339 date-time that MUST carry a UTC offset (`Z` or `±HH:MM`).
 * Naive local times are rejected (ADR-005: never store naive local time).
 */
export const OffsetDateTime = z.iso.datetime({ offset: true });

/** Factory so each field can carry its own description. */
export const offsetDateTime = (description: string) => OffsetDateTime.describe(description);

/**
 * An http(s) URL. zod's `protocol` option is not emitted to JSON Schema, so
 * the same rule is added as a `pattern` through metadata (a zod `.regex()`
 * would replace `format: "uri"` instead of adding to it).
 */
export const HttpUrl = z.url({ protocol: /^https?$/ });
export const httpUrl = (description: string) =>
  HttpUrl.meta({ description, pattern: "^https?://" });

/** A US dollar amount. Non-negative; cents are allowed but not enforced. */
export const UsdAmount = z.number().min(0).max(100_000);
export const usdAmount = (description: string) => UsdAmount.describe(description);

export const NonEmptyString = z.string().min(1);

/*
 * Performer and Price appear on the ingest path (strict: unknown keys are
 * rejected) and in the public Event (regular: unknown keys are ignored, so new
 * optional fields don't break clients). Both variants share one shape.
 */
const performerShape = {
  name: NonEmptyString.max(200).describe("Performer or band name as published."),
  role: PerformerRole,
};

export const Performer = z.strictObject(performerShape).meta({
  id: "performer",
  title: "Performer",
  description: "One act on the bill, as submitted by an ingest agent.",
});
export type Performer = z.infer<typeof Performer>;

export const EventPerformer = z.object(performerShape).meta({
  id: "event-performer",
  title: "EventPerformer",
  description: "One act on the bill of a public event.",
});
export type EventPerformer = z.infer<typeof EventPerformer>;

const priceShape = {
  isFree: z.boolean().describe("True when entry is free. min and max are then left out or 0."),
  min: usdAmount("Lowest ticket price in USD, if known.").optional(),
  max: usdAmount("Highest ticket price in USD (for example day of show), if known.").optional(),
  currency: z.literal("USD").describe('Currency of min and max. Always "USD" in v1.'),
  notes: z
    .string()
    .max(500)
    .describe('Free-text price details as published, for example "$15 adv / $20 dos".')
    .optional(),
};

export const Price = z.strictObject(priceShape).meta({
  id: "price",
  title: "Price",
  description:
    "Ticket price, as submitted by an ingest agent. Leave min and max out when the source gives no price.",
});
export type Price = z.infer<typeof Price>;

export const EventPrice = z.object(priceShape).meta({
  id: "event-price",
  title: "EventPrice",
  description: "Ticket price of a public event. min and max are left out when unknown.",
});
export type EventPrice = z.infer<typeof EventPrice>;
