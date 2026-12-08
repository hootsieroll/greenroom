# @greenroom/api

NestJS + Prisma over the Greenroom database ([ADR-001](../../docs/adr/0001-overall-architecture.md)).
One codebase, several Lambda entry points:

| Entry point                         | Status                           |
| ----------------------------------- | -------------------------------- |
| **HTTP API**: public read-only REST | live (`GreenroomApi` stack)      |
| **Ingest worker** (SQS)             | later                            |
| **Public MCP server**               | later (shares the REST services) |

## REST API

Anonymous and read-only. Responses use the contract shapes from
[`@greenroom/contracts`](../../packages/contracts/README.md) (`Venue`, `Event`); unknown fields
may be added without notice, so clients must ignore them. Errors are
`{ statusCode, error, message }`.

| Route               | Returns                                          |
| ------------------- | ------------------------------------------------ |
| `GET /health`       | `{ status: "ok" }`. Never touches the database.  |
| `GET /venues`       | `{ venues: Venue[] }`, by name                   |
| `GET /venues/:slug` | `Venue`, or 404                                  |
| `GET /events`       | `{ events: Event[], truncated }`, earliest first |
| `GET /events/:id`   | `Event`, or 404                                  |

`GET /events` query parameters (all optional; unknown ones are ignored, invalid ones are a 400):

| Parameter | Meaning                                                                          |
| --------- | -------------------------------------------------------------------------------- |
| `from`    | Earliest start, ISO 8601 with offset. Default: now (so past shows are left out). |
| `to`      | Exclusive latest start, ISO 8601 with offset.                                    |
| `venue`   | Venue slug.                                                                      |
| `q`       | Case-insensitive match on the title or any performer name.                       |
| `limit`   | 1–100, default 50. `truncated` is true when more events matched.                 |

CORS allows any origin for `GET`/`HEAD`. The stage is throttled (see
[`infra`](../../infra/README.md#greenroomapi)); real public limits come with ADR-009.

## How it runs

- **Database:** Prisma 7 with the `pg` driver adapter (`src/prisma.service.ts`). On Lambda it
  connects as `greenroom_app` with an RDS IAM auth token over verified TLS: no password and no
  Secrets Manager call. Locally it uses `DATABASE_URL`. A paused Aurora takes ~15 s to resume,
  so the first request after a quiet spell is slow.
- **Lambda:** `src/lambda.ts` builds the Nest app once per instance (top-level await) and
  adapts API Gateway HTTP API events with `@codegenie/serverless-express`.
- **Build:** `pnpm build` runs `tsc` (Nest's dependency injection needs the decorator metadata
  that only tsc emits) and then `scripts/bundle.mjs`, which bundles `dist/lambda.js` and all its
  dependencies into one ESM file, `dist-lambda/index.mjs`. `infra` deploys that folder.

## Local development

```bash
docker run -d --name greenroom-pg -e POSTGRES_PASSWORD=local -e POSTGRES_DB=greenroom \
  -p 5432:5432 postgres:17
echo 'DATABASE_URL=postgresql://postgres:local@localhost:5432/greenroom' > apps/api/.env
(cd packages/db && DATABASE_URL=postgresql://postgres:local@localhost:5432/greenroom \
  pnpm exec prisma migrate deploy)
pnpm turbo run build --filter=@greenroom/api...
pnpm --filter @greenroom/api start    # http://localhost:3001
```

## Scripts

| Script      | Does                                                    |
| ----------- | ------------------------------------------------------- |
| `build`     | `tsc` to `dist/`, then the Lambda bundle `dist-lambda/` |
| `start`     | Local server from `dist/main.js` (reads `.env`)         |
| `test`      | vitest: mappers vs the contract schemas, query parsing  |
| `typecheck` | `tsc --noEmit`                                          |
| `lint`      | ESLint                                                  |
