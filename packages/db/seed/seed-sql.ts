/**
 * Prints the seed as SQL: `pnpm --filter @greenroom/db seed:sql > seed.sql`.
 *
 * SQL rather than Prisma, so one script seeds both a local PostgreSQL (psql) and Aurora,
 * which is reachable only through the RDS Data API (see infra/README.md). Every statement
 * is an upsert keyed on a natural key (venue slug, source URL), so running it again
 * updates rows in place and never duplicates them. Ids are only generated on first insert.
 */
import { normalizeName } from "../src/normalize.js";
import { TIMEZONE, VENUES } from "./venues.js";

const lit = (value: string | null): string =>
  value === null ? "NULL" : `'${value.replaceAll("'", "''")}'`;

const textArray = (values: string[]): string =>
  values.length === 0
    ? "ARRAY[]::VARCHAR(200)[]"
    : `ARRAY[${values.map(lit).join(", ")}]::VARCHAR(200)[]`;

export function seedStatements(): string[] {
  const statements: string[] = [];
  for (const v of VENUES) {
    const aliases = [...new Set((v.aliases ?? []).map(normalizeName))];
    statements.push(
      `INSERT INTO "Venue" ("id", "slug", "name", "normalizedName", "aliases", "street", "city", "region", "postalCode", "timezone", "websiteUrl", "updatedAt")
VALUES (gen_random_uuid(), ${lit(v.slug)}, ${lit(v.name)}, ${lit(normalizeName(v.name))}, ${textArray(aliases)}, ${lit(v.street)}, ${lit(v.city)}, ${lit(v.region)}, ${lit(v.postalCode)}, ${lit(TIMEZONE)}, ${lit(v.websiteUrl)}, now())
ON CONFLICT ("slug") DO UPDATE SET
  "name" = EXCLUDED."name", "normalizedName" = EXCLUDED."normalizedName", "aliases" = EXCLUDED."aliases",
  "street" = EXCLUDED."street", "city" = EXCLUDED."city", "region" = EXCLUDED."region",
  "postalCode" = EXCLUDED."postalCode", "timezone" = EXCLUDED."timezone",
  "websiteUrl" = EXCLUDED."websiteUrl", "updatedAt" = now()`,
    );
    for (const page of v.schedulePages) {
      statements.push(
        `INSERT INTO "Source" ("id", "type", "url", "name", "venueId", "updatedAt")
SELECT gen_random_uuid(), 'venue_site', ${lit(page.url)}, ${lit(page.name)}, "id", now()
FROM "Venue" WHERE "slug" = ${lit(v.slug)}
ON CONFLICT ("url") DO UPDATE SET
  "name" = EXCLUDED."name", "venueId" = EXCLUDED."venueId", "updatedAt" = now()`,
      );
    }
  }
  return statements;
}

// Run directly: print one statement per line group, separated by semicolons.
if (import.meta.url === `file://${process.argv[1]}`) {
  process.stdout.write(`${seedStatements().join(";\n\n")};\n`);
}
