import { defineConfig } from "prisma/config";

/**
 * Prisma CLI config (Prisma 7 reads the connection URL from here, not from the schema).
 *
 * `migrate diff --from-empty` and `generate` never connect, but the schema engine still
 * wants a datasource, so a local placeholder is used when DATABASE_URL is unset. Real
 * migrations run in the migration Lambda inside the VPC with an IAM auth token (ADR-003).
 */
export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  datasource: {
    url: process.env.DATABASE_URL ?? "postgresql://greenroom@localhost:5432/greenroom",
    // `migrate diff --from-migrations` replays the migrations here: a throwaway local
    // PostgreSQL (see README.md, "Changing the schema"). Never a real database.
    ...(process.env.SHADOW_DATABASE_URL
      ? { shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL }
      : {}),
  },
});
