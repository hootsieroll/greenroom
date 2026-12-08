import { BadRequestException } from "@nestjs/common";
import * as z from "zod";

export const DEFAULT_EVENT_LIMIT = 50;
export const MAX_EVENT_LIMIT = 100;

const slug = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(100);

/**
 * Query string of `GET /events`. Unknown parameters are ignored. `from` defaults to now,
 * so the plain list is "what's coming up"; `to` is exclusive.
 */
export const EventsQuery = z
  .object({
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
    venue: slug.optional(),
    q: z.string().trim().min(1).max(200).optional(),
    limit: z.coerce.number().int().min(1).max(MAX_EVENT_LIMIT).optional(),
  })
  .refine((v) => !v.from || !v.to || Date.parse(v.from) < Date.parse(v.to), {
    message: "`from` must be before `to`.",
    path: ["to"],
  });
export type EventsQuery = z.infer<typeof EventsQuery>;

export const Slug = slug;
export const Uuid = z.uuid();

/** Parses `input` or throws a 400 that lists every problem. */
export function parseOr400<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new BadRequestException({
      statusCode: 400,
      error: "Bad Request",
      message: result.error.issues.map((i) => `${i.path.join(".") || "query"}: ${i.message}`),
    });
  }
  return result.data;
}
