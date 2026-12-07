# ADR-005: Event contract, code generation and versioning

- **Status:** Accepted
- **Date:** 2026-12-06
- **Related:** [ADR-001](0001-overall-architecture.md), [ADR-002](0002-monorepo-and-tooling.md)

## Context

The Python ingest agents and the TypeScript API share data only through
`packages/contracts`. That data crosses three boundaries:

- **MCP tool inputs and outputs** on AgentCore Gateway, which take JSON Schema tool definitions
- **SQS messages** from the `submit_event_candidates` tool to the ingest worker
- **The public read API and MCP server** (`Event`, `Venue`)

ADR-001 made JSON Schema the cross-language source of truth. Writing large JSON Schema
files by hand is slow and error-prone, and the TypeScript side wants zod validators anyway.

## Decision

### Authoring and generation

- Author the schemas in **zod** (v4) in `packages/contracts/src/`.
- **Emit JSON Schema** (draft 2020-12) with zod's built-in `z.toJSONSchema()` into
  `packages/contracts/schema/`. Commit these files. **They remain the cross-language
  contract** from ADR-001; they are generated, not hand-written.
- Generate **pydantic v2 models** from the JSON Schema with `datamodel-code-generator` into
  `agents/ingest/src/greenroom_ingest/contracts/` (generated files, clearly marked, never edited).
- AgentCore Gateway tool definitions use the same emitted JSON Schema. Tool schemas are
  emitted **flattened (no `$ref`)**, because MCP clients and gateways handle simple schemas most reliably.
- `pnpm codegen` runs all of this. CI re-runs it and fails if the committed files differ
  (`git diff --exit-code`), so the TypeScript and Python sides can never drift apart.

### Core types (v1)

`EventCandidate`: what an agent believes it found. It is not yet a deduplicated event.

| Field | Notes |
| --- | --- |
| `schemaVersion` | `"1"` (see Versioning) |
| `candidateKey` | Stable hash of source + the source's own identity for the event; makes resubmission idempotent |
| `ingestRunId` | Ties the candidate to a run and its traces |
| `source` | `{ type: venue_site \| social \| calendar \| flyer \| submission, url, fetchedAt, snapshotKey }` |
| `venue` | `{ venueId? , name, address? }`: `venueId` when the agent matched a known venue |
| `title` | As published |
| `performers` | `[{ name, role: headliner \| support }]` |
| `startsAt` | ISO 8601 with UTC offset; `doorsAt?`, `endsAt?` likewise |
| `timezone` | IANA zone, for example `America/New_York` |
| `price` | `{ isFree, min?, max?, currency: "USD", notes? }` |
| `ageRestriction` | `all_ages \| 18_plus \| 21_plus \| unknown` |
| `status` | `scheduled \| cancelled \| postponed \| sold_out` |
| `ticketUrl?`, `description?`, `genres?` | Optional |
| `confidence` | 0–1 overall, plus `uncertainFields[]` (for example a year guessed from a flyer that doesn't show one) |
| `extractedBy` | `{ agent, model }`, for eval and cost attribution per specialist |

Other v1 types:

- `Event` and `Venue`: the deduplicated, public shapes served by the API and MCP server, including source links.
- The `EventCandidatesSubmitted` message envelope: `{ schemaVersion, messageId, ingestRunId, candidates[] }`,
  with at most 25 candidates per message to stay well inside SQS size limits.
- Input and output schemas for every Gateway tool (`lookup_events`, `get_sources`, `submit_event_candidates`).

### Rules that keep the data honest

- Times are always stored with an offset and an IANA timezone, never as naive local time.
- Unknown is a valid value (`unknown`, an optional field, or `uncertainFields`). Agents must not invent data to fill a field.
- Validate at every boundary: pydantic before submitting (agent side), zod in the
  submit tool, and zod again in the ingest worker. Invalid messages go to the DLQ with the reason.

### Versioning

- `schemaVersion` is a **major version only** (`"1"`, `"2"`...).
- **Additive, optional changes** (a new optional field, a new enum value the worker
  already tolerates) keep the version.
- **Breaking changes** bump the major version. The worker accepts both the old and new major
  for one release, then drops the old one. With one producer (our agents) in the same
  repo, that is just two deploys in order.
- The public API and MCP server version their **own** response shapes separately
  (ADR-009), so internal ingest changes don't break outside clients.

## Consequences

- One place to change a field. The TypeScript and Python types, the validators and the
  tool schemas all follow it, and CI enforces that.
- Python developers read generated pydantic models: real classes with type hints, easy
  to explore in an editor. (A note for learning Python: pydantic is to Python roughly what zod is to TypeScript.)
- A build step must run before the Python tests. Turborepo handles that ordering (ADR-002).
- The schemas can only use features that survive the zod → JSON Schema → pydantic round
  trip. Exotic zod features (transforms, refinements with custom logic) stay on the TypeScript side.

## Alternatives considered

- **Hand-written JSON Schema → generated zod and pydantic:** fully language-neutral, but
  verbose to write and review. Generating zod from JSON Schema is also less mature than
  the reverse.
- **Pydantic-first (Python as source):** would put the contract in the language the author
  is still learning, and the API is the bigger consumer.
- **Protobuf / gRPC:** strong tooling and versioning, but a poor fit for MCP tools and
  JSON over SQS, and heavier than this project needs.
- **No shared contract (each side defines its own types):** guarantees drift. Rejected.
