# @greenroom/api

NestJS + Prisma over the Greenroom database ([ADR-001](../../docs/adr/0001-overall-architecture.md)).
One codebase, several Lambda entry points:

| Entry point (`src/`)                                                               | Bundle (`dist-lambda/`)    | Stack             |
| ---------------------------------------------------------------------------------- | -------------------------- | ----------------- |
| **HTTP API**: public read-only REST (`lambda.ts`)                                  | `api/`                     | `GreenroomApi`    |
| **`lookup_events`** Gateway tool (`handlers/lookup-events.ts`)                     | `lookup-events/`           | `GreenroomIngest` |
| **`get_sources`** Gateway tool (`handlers/get-sources.ts`)                         | `get-sources/`             | `GreenroomIngest` |
| **`submit_event_candidates`** Gateway tool (`handlers/submit-event-candidates.ts`) | `submit-event-candidates/` | `GreenroomIngest` |
| **`record_source_fetch`** Gateway tool (`handlers/record-source-fetch.ts`)         | `record-source-fetch/`     | `GreenroomIngest` |
| **Ingest worker**, fed by SQS (`handlers/ingest-worker.ts`)                        | `ingest-worker/`           | `GreenroomIngest` |
| **Public MCP server**                                                              | not built                  |                   |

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

## Ingest tools (AgentCore Gateway)

The Python ingest agents call four MCP tools through AgentCore Gateway
([ADR-001](../../docs/adr/0001-overall-architecture.md) §2). Inputs and outputs are exactly the
`*Input` / `*Output` schemas in [`@greenroom/contracts`](../../packages/contracts/src/tools.ts).
The Gateway passes the tool arguments as the Lambda event and returns the handler's result.
Every handler validates its input with the contract's zod schema; invalid input is thrown as a
`ToolInputError` whose message lists each problem (`Invalid input for lookup_events:
startsBefore: …`), which the Gateway returns to the agent as a tool error.

| Tool                      | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `lookup_events`           | Events with `startsOnOrAfter ≤ startsAt < startsBefore`, optionally at `venueId` and matching `query` (title or performer, case-insensitive), earliest first; `limit` 1–100, default 50.                                                                                                                                                                                                                                                                                                                                                                                             |
| `get_sources`             | Active sources, optionally by `type` and `venueId`; `dueOnly` keeps those never fetched or fetched at least `fetchIntervalHours` ago.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `submit_event_candidates` | Sends one `EventCandidatesSubmitted` message (new `messageId`) to the candidates queue, with `ingestRunId` as a message attribute. Every candidate's `ingestRunId` must equal the call's.                                                                                                                                                                                                                                                                                                                                                                                            |
| `record_source_fetch`     | Records a fetch of a source: `ok` / `unchanged` set `lastFetchedAt` and, when given, `lastContentHash`; `failed` sets `lastFetchedAt` only (retried after its interval) and keeps the last good hash. Applied only if `fetchedAt` is not older than the recorded fetch, so repeats are harmless and a late call cannot roll back (`recorded: false`). An unknown `sourceId` or a `fetchedAt` more than 5 minutes ahead is a tool error. `ingestRunId`, `snapshotKey` and `error` are logged (no columns yet). With `listing`, it also checks for [dropped shows](#dropped-listings). |

A `venueId` that is not a UUID matches nothing (empty result, not an error).

### Dropped listings

After a complete read of a venue's calendar, the agent sends the key of every show it listed.
[`src/ingest/listing-check.ts`](src/ingest/listing-check.ts) then hides upcoming shows that are
gone (`Event.removedAt`): `/events` and `lookup_events` leave them out, and `/events/:id` answers 404. Nothing is deleted, and a show that is listed again comes back.

- Only shows whose every listing is on that venue's own site are compared, and only up to the
  latest date the calendar showed.
- Nothing is hidden if the read named no shows, or if it would hide more than 10 shows, or more
  than 2 shows and over 30% of those compared. The check is recorded as `held`.
- Every check is a `ListingCheck` row: `applied`, `held` or `skipped`.

## Ingest worker

`src/ingest/` turns each queued message into deduplicated events
([ADR-010](../../docs/adr/0010-data-model.md) "Worker flow"). Per message it validates the
envelope with the contract (a message that can never pass is reported failed, so SQS retries it
and then moves it to the dead-letter queue; the reason is logged), creates the `IngestRun` if
needed (`ON CONFLICT DO NOTHING`: a run's messages can arrive together), and handles each
candidate **in its own transaction**:

1. **Record** the `RawCandidate` (`INSERT … ON CONFLICT DO NOTHING` on
   `(ingestRunId, candidateKey)`). If it already exists the candidate was handled: an SQS
   redelivery, or a concurrent duplicate delivery, changes nothing.
2. **Reject** what the contract allows but the columns or rules cannot take: URLs over 2048
   characters, time zones over 64 characters or unknown to `Intl`, a title with no letters or
   digits, a candidate whose `ingestRunId` differs from its message's.
3. **Unchanged**: an earlier sighting of the same `candidateKey` with the same `contentHash` is
   linked to an event → only the `EventSource.lastSeenAt` moves.
4. **Venue**: the `venueId` hint, else exactly one venue whose normalized name or alias equals
   the candidate's. Venues are curated: an unknown one is rejected, never created.
5. **Dedupe** under a per-venue-and-night advisory lock (`pg_advisory_xact_lock`), so parallel
   workers cannot both create the same show:
   - **Exact**: `Event_dedupe_key` (venue + local date + normalized title) → merge.
   - **Trigram**: pg_trgm `similarity()` of normalized titles among the venue's events that
     night (`src/ingest/dedupe.ts`). One event at ≥ 0.6, or at ≥ 0.3 with the same headliner,
     → merge (`matchScore` recorded). Anything weaker but similar (≥ 0.3, or the same headliner
     under another title), or two strong matches → **flagged**: outcome `rejected`,
     `rejectReason` starting `ambiguous_duplicate:` and naming the other event, `matchScore`
     set. Nothing is merged or created; the dedupe reviewer settles it.
   - Otherwise a new event.
6. **Write**: create the `Event`, its `Performer`s (one per normalized name) and
   `EventPerformer`s, and an `EventSource` (linked to the configured `Source` whose URL is the
   longest prefix of the listing's). What a merge does depends on who is
   speaking:
   - **The venue's own site** (a `venue_site` listing on the host of the venue's website or of
     one of its sources) replaces what it states: times, prices, age limit, status, ticket URL
     and description.
   - **Any other source** only fills gaps, except that a non-`scheduled` status is applied.

   The title never changes, because it is a dedupe key. Either way it adds missing performers
   after the existing bill and
   one `EventSource` per listing URL, so merged events keep every source.

7. **Count**: the candidate's `outcome`, `eventId`, `processedAt` and the `IngestRun` counters
   (`candidatesReceived`, `…Created`, `…Merged`, `…Rejected`; `unchanged` counts only as
   received) are updated in the same transaction.

Thresholds and merge rules live in code (ADR-007 will refine them), not in the schema.

## How it runs

- **Database:** Prisma 7 with the `pg` driver adapter (`src/prisma.service.ts`). On Lambda it
  connects as `greenroom_app` with an RDS IAM auth token over verified TLS: no password and no
  Secrets Manager call. Locally it uses `DATABASE_URL`. A paused Aurora takes ~15 s to resume
  (30 s or more after a day of quiet). Until then `src/waking-pool.ts` keeps trying short
  connections, for at most ~23 s because API Gateway gives up at 30 s. If that isn't enough, the
  answer is a `503` with `Retry-After: 5` (`src/database-unavailable.filter.ts`).
- **Lambda:** `src/lambda.ts` builds the Nest app once per instance (top-level await) and
  adapts API Gateway HTTP API events with `@codegenie/serverless-express`.
- **Database setup** is shared by every entry point (`src/db.ts`, no Nest): the REST app wraps
  it in `PrismaService`; the tool Lambdas and the worker call `createPrismaClient()`.
- **Build:** `pnpm build` runs `tsc` (Nest's dependency injection needs the decorator metadata
  that only tsc emits) and then `scripts/bundle.mjs`, which bundles each entry point and its
  dependencies into one ESM file, `dist-lambda/<name>/index.mjs` (table above). `infra`
  deploys each folder as one function. The submit tool's bundle has no Prisma in it.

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

| Script      | Does                                                                              |
| ----------- | --------------------------------------------------------------------------------- |
| `build`     | `tsc` to `dist/`, then the Lambda bundle `dist-lambda/`                           |
| `start`     | Local server from `dist/main.js` (reads `.env`)                                   |
| `test`      | vitest: mappers vs the contract, query parsing, tools, dedupe rules (no database) |
| `test:db`   | Worker end to end on a throwaway `postgres:17` in Docker (see below)              |
| `typecheck` | `tsc --noEmit`                                                                    |
| `lint`      | ESLint                                                                            |

### Database tests

`pnpm --filter @greenroom/api test:db` (needs Docker, and `pnpm build` of the workspace
packages, which `pnpm test` already does) starts a throwaway `postgres:17` on a random local
port, applies the committed migrations (`prisma migrate deploy`), loads the venue and source
seed (`seed:sql`), runs `test/db/` against it and removes the container. It covers new events,
an exact duplicate, near-duplicates merged by trigram (with and without the headliner), an
ambiguous pair that is flagged, a redelivered message (sequential and concurrent), an unchanged
listing in a later run, venue resolution, column-limit rejections and partial batch failures,
and `record_source_fetch` with `get_sources(dueOnly)` (`test/db/source-fetch.db.test.ts`).
Plain `pnpm test` skips `test/db/` (it runs only when `INGEST_TEST_DATABASE_URL` is set).
