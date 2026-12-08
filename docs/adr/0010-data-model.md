# ADR-010: Data model and dedupe keys

- **Status:** Proposed
- **Date:** 2026-12-07
- **Related:** [ADR-001](0001-overall-architecture.md), [ADR-003](0003-database-hosting.md),
  [ADR-005](0005-event-contract.md), ADR-007 (deduplication strategy, not yet written)

> Numbered 010 because 006–009 are already reserved in the [index](README.md) and ADR-003 and
> ADR-005 refer to ADR-009 by number.

## Context

The API owns a PostgreSQL database (ADR-001, ADR-003). It stores three kinds of data:

1. **Public shapes** served by the REST API and the public MCP server: `Venue` and `Event`
   from the contract (ADR-005), with performers and source links.
2. **Ingest state**: the sources the agents check (`get_sources`), the runs, and every
   `EventCandidate` the agents submit.
3. **Dedupe state**: what lets the ingest worker decide that a candidate is a show it already
   knows. ADR-007 will choose the matching algorithm; this ADR fixes the keys it works on, so
   the schema does not have to change when the algorithm does.

The schema lives in `packages/db` (`@greenroom/db`), not `apps/api`: the HTTP API, the
ingest worker, the public MCP server and the migration Lambda all need the same schema and
generated client, the contract-alignment tests need `packages/contracts` next to it, and
`apps/api` is not scaffolded yet.

## Decision

### Tables

| Table            | One row per                         | Contract shape                         |
| ---------------- | ----------------------------------- | -------------------------------------- |
| `Venue`          | venue                               | `Venue` (address flattened)            |
| `Event`          | deduplicated show                   | `Event` (price flattened)              |
| `Performer`      | act, by normalized name             | `EventPerformer.name`                  |
| `EventPerformer` | act on a bill (role, billing order) | `Event.performers[]`                   |
| `EventSource`    | public listing of an event          | `Event.sources[]`                      |
| `Source`         | place the agents check              | `SourceRecord` (`get_sources` output)  |
| `IngestRun`      | agent run (id chosen by the agents) | `ingestRunId`                          |
| `RawCandidate`   | candidate received, per run         | `EventCandidate` (+ full JSON payload) |

- **Times**: every instant is `timestamptz(3)`; the IANA zone is stored next to it (ADR-005:
  never naive local time). `startsOn` is a `date`, computed by the worker in the event's zone.
- **Enums** are PostgreSQL enums whose values are exactly the contract's wire values
  (`18_plus`, not `EIGHTEEN_PLUS`). The Prisma client names them `age_18_plus` because an
  identifier cannot start with a digit; the API maps them when it serializes.
- **Ids** are UUIDv7 (`uuid(7)`, time-ordered, index-friendly). `IngestRun.id` is the agents'
  own `ingestRunId` string.
- **Money** is `decimal(8,2)`, never float.
- **Lengths** come from the contract: every bounded contract string fits its column. Two
  contract strings are unbounded today, URLs (`varchar(2048)`) and time zones (`varchar(64)`);
  the worker must reject longer values before insert, and the contract should get a `.max()`.

### Dedupe keys

All normalized values are computed in TypeScript by `@greenroom/db`'s `normalize.ts`, never by
SQL functions, so the worker, the tests and any backfill share one definition.

| Key                                 | Definition                                                                                                                                                                    |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `normalizedTitle`                   | NFKD, accents removed, lower case, `&` → `and`, `w/` → `with`, punctuation dropped, leading "the" dropped                                                                     |
| `normalizedName` (venue, performer) | Same rules                                                                                                                                                                    |
| `startsOn`                          | Calendar date of `startsAt` in the event's time zone                                                                                                                          |
| `contentHash` (candidate)           | SHA-256 of the canonical candidate JSON without run-specific fields (`ingestRunId`, `confidence`, `uncertainFields`, `extractedBy`, `source.fetchedAt`, `source.snapshotKey`) |

Constraints and indexes:

- **`Event (venueId, startsOn, normalizedTitle)` unique** (`Event_dedupe_key`): the exact-match
  rule. The date, not the time, because sources disagree about doors vs show time far more
  often than about the night.
- **Trigram GIN indexes** (`pg_trgm`) on `Event.normalizedTitle` and
  `Performer.normalizedName`: fuzzy matching within the same venue and date
  ("Big Thief w/ Strand of Oaks" vs "Big Thief"), and headliner matching.
- **`Venue (normalizedName, city, region)` unique**, plus `aliases[]` (GIN) for the other names
  sources use, so candidates without a `venueId` resolve to one venue.
- **`Performer.normalizedName` unique**: one performer per name.
- **`RawCandidate (ingestRunId, candidateKey)` unique**: an SQS redelivery in the same run is
  a no-op (ADR-005 idempotency). A later run's sighting of the same listing is a new row, so
  each run's extraction can be evaluated; `contentHash` tells the worker the listing is
  unchanged and the merge can be skipped.
- **`RawCandidate.eventId`** → `Event` (`ON DELETE SET NULL`): the link from each candidate to
  the canonical event it created or merged into, with `outcome`
  (`pending | created | merged | unchanged | rejected`), `rejectReason` and `matchScore`.
- **`EventSource (eventId, url)` unique**: one row per listing per event, with first/last seen.

### Worker flow these keys support (detail belongs to ADR-007)

1. Insert the `RawCandidate` (conflict on `(ingestRunId, candidateKey)` → stop).
2. Resolve the venue: `venueId` hint, else `normalizedName`/`aliases` in the city.
3. Exact match on `Event_dedupe_key`; else trigram similarity on `normalizedTitle` among events
   at that venue on `startsOn`, plus headliner name match; above a threshold → merge.
4. Upsert `Event`, `EventPerformer`, `EventSource`; set the candidate's `eventId`, `outcome`.

### Migrations

`prisma/migrations/` holds plain SQL generated by `prisma migrate diff` (no database needed for
the first one). A test fails if the committed migration differs from `schema.prisma`, and
another if the migrations cannot hold what the contract allows. Database roles
(`greenroom_app` with `rds_iam`) are created by a one-off admin script, not by migrations,
because `rds_iam` exists only on RDS.

## Consequences

- Public reads (`Event` + venue + performers + sources) are a few indexed joins; calendar
  queries use `Event_startsAt_idx`.
- The schema is ready for ADR-007's algorithm without changes; only thresholds and rules live
  in code.
- Two genuinely different shows at one venue on one night with the same normalized title
  (an early and a late show listed identically) collide on `Event_dedupe_key`. Listings
  usually say "early show"/"late show" in the title; if they do not, the worker must
  disambiguate the title, or the key changes to include a time bucket.
- `RawCandidate` grows by one row per listing per run (a few hundred a day, a few KB each,
  mostly `payload`). That is well under the storage budget for a year, but a retention job
  (drop `payload` after N days, keep the row) should come with the Observability work.
- `postgresqlExtensions` is still a Prisma preview feature (7.10); if it is removed, the
  `CREATE EXTENSION pg_trgm` moves into a hand-written migration.

## Alternatives considered

- **Schema in `apps/api`**: simpler today, but the ingest worker and the migration Lambda would
  import from an app, and the alignment test would live far from the contract.
- **Store candidates as JSON only** (no columns): simplest insert, but no constraints, no
  indexes on dedupe keys, and evals would parse JSON for every query.
- **One row per `candidateKey` (latest wins)**: smaller table, but loses per-run history,
  which the agent evals need.
- **Normalization in SQL** (generated columns with `unaccent`): one definition in the database,
  but `unaccent` is not immutable (no generated columns or indexes without wrappers), and the
  worker would need the same logic in TypeScript for in-memory matching anyway.
