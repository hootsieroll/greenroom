import * as z from "zod";
import { IanaTimezone, NonEmptyString, httpUrl, offsetDateTime } from "./primitives.js";

export const Address = z
  .object({
    street: z.string().max(200).describe("Street address, for example 12 Example Ave.").optional(),
    city: NonEmptyString.max(100).describe("City or town."),
    region: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .describe("Two-letter US state code, for example NC."),
    postalCode: z
      .string()
      .regex(/^\d{5}(?:-\d{4})?$/)
      .describe("US ZIP code.")
      .optional(),
  })
  .meta({
    id: "address",
    title: "Address",
    description: "Postal address of a venue (United States only in v1).",
  });
export type Address = z.infer<typeof Address>;

export const Venue = z
  .object({
    id: NonEmptyString.max(64).describe("Greenroom's stable venue id."),
    slug: z
      .string()
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
      .max(100)
      .describe("URL-safe name used in web page paths."),
    name: NonEmptyString.max(200).describe("Venue name."),
    address: Address,
    timezone: IanaTimezone,
    websiteUrl: httpUrl("Venue's own website.").optional(),
    updatedAt: offsetDateTime("When this record last changed."),
  })
  .meta({
    id: "venue",
    title: "Venue",
    description:
      "A venue as served by the public API and MCP server. Clients must ignore unknown fields: new optional fields can appear without a version bump.",
  });
export type Venue = z.infer<typeof Venue>;
