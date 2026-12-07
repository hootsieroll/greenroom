# @greenroom/contracts

The typed boundary between the Python ingest agents and the TypeScript API
([ADR-005](../../docs/adr/0005-event-contract.md)).

The schemas are written in **zod** (v4) in `src/`. `pnpm codegen` emits them as
**JSON Schema** (draft 2020-12) into `schema/`, and those committed files are the
cross-language contract: `agents/ingest` generates its pydantic models from them,
and the AgentCore Gateway tool definitions use them.

| Path                                             | What it is                                                                                                                                                                                                                                              |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/`                                           | zod schemas and inferred types. `src/index.ts` exports everything, plus `SCHEMA_VERSION`.                                                                                                                                                               |
| `schema/<stem>.schema.json`                      | One file per named schema: the top-level `EventCandidate`, `EventCandidatesSubmitted`, `Event`, `Venue`, and the shared types and enums they use. Files point at each other with relative `$ref`s, for example `"$ref": "event-candidate.schema.json"`. |
| `schema/tools/<tool>.{input,output}.schema.json` | Gateway tool schemas (`lookup_events`, `get_sources`, `submit_event_candidates`), flattened with no `$ref`.                                                                                                                                             |
| `fixtures/<stem>/{valid,invalid}/*.json`         | Example documents shared with the Python tests. `<stem>` matches the schema file stem exactly.                                                                                                                                                          |
| `scripts/emit-json-schema.ts`                    | Writes `schema/`.                                                                                                                                                                                                                                       |

A schema gets its own file when it has `.meta({ id: "<kebab-stem>", title: "<ClassName>" })`.
The title becomes the class name in Python, so only one Python class exists per shared type.

Everything in `schema/` is generated. Never edit it by hand.

## Changing a field

1. Edit the zod schema in `src/`. Add a `.describe()` to every field: descriptions
   become the JSON Schema `description` and the pydantic docstrings.
2. Run `pnpm codegen` from the repo root. It re-emits `schema/` and regenerates the
   pydantic models in `agents/ingest`.
3. Add or update fixtures in `fixtures/` if the change affects what is valid.
4. Commit the zod change **and** the generated files together.

CI runs `pnpm codegen:check`, which fails if the committed generated files differ from
a fresh codegen run.

Stick to zod features that survive the zod → JSON Schema → pydantic round trip: no
transforms, no `.default()`, no custom refinements. Unsupported features make
codegen fail rather than emit a loose schema.

## Versioning (ADR-005)

- `schemaVersion` is a major version only: `"1"`, `"2"`, …
- **Additive, optional changes keep the version:** a new optional field, or a new enum
  value the worker already tolerates.
- **Breaking changes bump the major version:** removing or renaming a field, making a
  field required, narrowing a type or enum. The worker accepts the old and new major for
  one release, then drops the old one.
- The `$id`s use `https://greenroom.dev/schema/v1/`. That domain is a placeholder;
  nothing is served there and validators never fetch it.

## Notes for consumers

- **Ingest path is strict.** `EventCandidate` and everything inside it, the
  `EventCandidatesSubmitted` envelope and the tool **inputs** use `z.strictObject`
  (`additionalProperties: false`), so a mistyped or invented field fails validation.
- **Public read shapes are open.** `Event`, `Venue` (and their nested types) and the tool
  **outputs** are regular objects. **Clients must ignore unknown fields**: new optional
  fields can be added without a version bump. `Performer` and `Price` therefore have
  public twins, `EventPerformer` and `EventPrice`, with the same fields.
- Date-times must carry a UTC offset (`Z` or `±HH:MM`). They appear in JSON Schema as
  `format: "date-time"` plus a `pattern` enforcing the offset.
- The package builds to `dist/` (ESM + `.d.ts`) so plain Node can load it. Turborepo
  builds it before anything that depends on it.
