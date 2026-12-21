# @greenroom/db

The Greenroom database schema ([ADR-010](../../docs/adr/0010-data-model.md)): Prisma schema,
SQL migrations, and the dedupe-key helpers the ingest worker uses. The API
(`apps/api`) owns the database at run time ([ADR-001](../../docs/adr/0001-overall-architecture.md));
this package is where its shape is defined, so the HTTP API, the ingest worker, the public
MCP server and the migration Lambda all share one schema and one generated client.

| Path                              | What                                                                   |
| --------------------------------- | ---------------------------------------------------------------------- |
| `prisma/schema.prisma`            | Models, enums, indexes                                                 |
| `prisma/migrations/`              | SQL migrations, applied by `prisma migrate deploy`                     |
| `prisma.config.ts`                | Prisma 7 CLI config (schema, migrations path, `DATABASE_URL`)          |
| `src/normalize.ts`                | `normalizeTitle`, `normalizeName`, `localDate`, `candidateContentHash` |
| `src/generated/prisma/`           | Prisma client from `pnpm codegen` (git-ignored)                        |
| `test/contract-alignment.test.ts` | Migrations vs the contract JSON Schema (enums, nullability, lengths)   |
| `test/migrations.test.ts`         | Migrations vs `schema.prisma`                                          |

## Scripts

| Script          | Does                                                               |
| --------------- | ------------------------------------------------------------------ |
| `codegen`       | `prisma generate`: the Prisma client into `src/generated/prisma`   |
| `build`         | Compiles `src/` (helpers and the generated client) to `dist/`      |
| `test`          | vitest: helpers, migration drift, contract alignment (no database) |
| `migration:sql` | Prints the whole schema as SQL (`migrate diff --from-empty`)       |
| `seed:sql`      | Prints the venue and source seed as upsert SQL (`seed/`)           |

## Seed data: venues and sources

`seed/venues.ts` lists the starter venues (Asheville, plus Sierra Nevada in Mills River)
and the public schedule page of each, which becomes a `venue_site` source for the ingest
agent. Every address and URL was checked on 2026-12-07. `pnpm seed:sql` turns it into
upsert SQL keyed on venue slug and source URL, so running it again updates rows instead of
duplicating them.

- Local: `pnpm -s seed:sql | psql "$DATABASE_URL"`.
- AWS: run each statement through the
  [Data API](../../infra/README.md#admin-sql-through-the-data-api), in one transaction.
  Seeded on 2026-12-07.

Left out on purpose: venues that have closed (Salvage Station, The Mothlight, Isis Music Hall),
and venues whose schedule lives only on Instagram, since Greenroom does no logged-in scraping
(5 Walnut Wine Bar). Several venue sites also publish iCal or RSS feeds of their calendars
(for example The Grey Eagle's `/calendar/feed/`); the agent should prefer a feed over
extracting from the page where one exists.

## Changing the schema

1. Edit `prisma/schema.prisma`.
2. Add a migration. Never edit one that has been applied (`test/migrations.test.ts` pins
   their hashes in `APPLIED`): add `prisma/migrations/<yyyymmddhhmmss>_<name>/migration.sql`,
   generated against a throwaway local PostgreSQL as the shadow database:

   ```sh
   docker run -d --rm --name shadow -e POSTGRES_PASSWORD=local -p 127.0.0.1:55439:5432 postgres:17
   SHADOW_DATABASE_URL=postgresql://postgres:local@127.0.0.1:55439/postgres \
     pnpm exec prisma migrate diff --from-migrations prisma/migrations \
     --to-schema prisma/schema.prisma --script > prisma/migrations/<dir>/migration.sql
   docker rm -f shadow
   ```

   `pnpm --filter @greenroom/api test:db` replays every migration and fails if the result
   differs from `schema.prisma`. Once a migration is applied to the AWS database, add its
   hash to `APPLIED`.
3. `pnpm --filter @greenroom/db test`. The contract-alignment test fails if a contract field
   has no column or mapping, or a column cannot hold every value the contract allows.

## Database users (run once per database, by hand, as the master user)

Migrations do not create roles: `rds_iam` exists only on RDS/Aurora, and the migration must
also run on a local PostgreSQL. After the first deploy **and the first migration**, connect as
`greenroom_admin` (password in the RDS-managed secret, `AdminSecretArn` output of
`GreenroomData`; the [Data API](../../infra/README.md#admin-sql-through-the-data-api) is the
way in from outside the VPC) and run:

```sql
CREATE ROLE greenroom_app LOGIN;
GRANT rds_iam TO greenroom_app;
GRANT CONNECT ON DATABASE greenroom TO greenroom_app;
GRANT USAGE ON SCHEMA public TO greenroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO greenroom_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO greenroom_app;
-- Prisma's migration history belongs to the migrator alone.
REVOKE ALL ON TABLE "_prisma_migrations" FROM greenroom_app;
```

The `REVOKE` needs `_prisma_migrations` to exist, hence running this after the first
migration. The API Lambdas then connect as `greenroom_app` with an IAM auth token
(`GreenroomDataStack.grantConnect`). Migrations run as the master user.

Done for the AWS database on 2026-12-07: the `init` migration was applied through the Data API
in one transaction, with its `_prisma_migrations` row written as `prisma migrate deploy` would,
and this SQL was run after it.
