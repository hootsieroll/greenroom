# agents/ingest

Python ingest agents (Strands Agents), deployed together to one Amazon Bedrock AgentCore Runtime.

An **orchestrator** agent runs each ingest pass and delegates to **specialist sub-agents**,
which Strands exposes to it as tools:

| Agent | Job |
| --- | --- |
| Orchestrator | Load the source list, route each source to a specialist, retry, write the run summary |
| Venue-site agent | Venue websites: plain HTTP where it works, AgentCore Browser where it doesn't |
| Social / calendar agent | Public pages, feeds and calendars only (no logged-in scraping) |
| Flyer agent | Reads flyer images with a multimodal model |
| Dedupe reviewer | Settles ambiguous duplicate pairs flagged by the API's ingest worker |

All of them submit `EventCandidate`s through MCP tools on AgentCore Gateway (see `packages/contracts`).
See [ADR-001](../../docs/adr/0001-overall-architecture.md).

New to Python? [LEARNING.md](LEARNING.md) explains every idiom used here in TypeScript terms.

## Tooling

Managed with **uv** (Python 3.12, pinned in `.python-version`), not pnpm. The
`package.json` here is only a shim with no dependencies: its scripts call `uv run ...`
so Turborepo can run this package's tasks in order with the TypeScript packages
(contracts codegen before the Python tests). See [ADR-002](../../docs/adr/0002-monorepo-and-tooling.md).

```bash
uv sync                          # first time, or after pulling: install into .venv
```

| Task | pnpm (from this folder or via turbo) | Direct |
| --- | --- | --- |
| Generate contract models | `pnpm codegen` | `uv run python scripts/codegen.py` |
| Tests | `pnpm test` | `uv run pytest` |
| Lint + format check | `pnpm lint` | `uv run ruff check && uv run ruff format --check` |
| Auto-fix + format | `pnpm format` | `uv run ruff check --fix && uv run ruff format` |
| Type check (strict) | `pnpm typecheck` | `uv run pyright` |

## Contract models are generated

`src/greenroom_ingest/contracts/` is **generated** by `scripts/codegen.py` from
`packages/contracts/schema/*.schema.json` (which is itself emitted from zod). Do not edit
it: change the zod schema and run `pnpm codegen`. The files are committed, and CI fails if
re-running codegen changes them ([ADR-005](../../docs/adr/0005-event-contract.md)).
ruff skips that folder.

`tests/test_contracts.py` validates (from raw JSON text, in strict mode) every fixture in
`packages/contracts/fixtures/<schema>/{valid,invalid}/*.json` against the generated models,
the same fixtures the TypeScript side uses. It skips until the models and fixtures exist.

## Layout

- `src/greenroom_ingest/` — the package (orchestrator, specialists and AgentCore entrypoint to come)
- `src/greenroom_ingest/base.py` — `ContractModel`: strict mode, camelCase output, shared by all models
- `src/greenroom_ingest/contracts/` — generated pydantic models, one module per schema file (see above)
- `scripts/codegen.py` — JSON Schema → pydantic
- `tests/` — pytest
- `evals/` (planned) — fixtures (saved HTML, posts, flyers) with expected JSON, per
  specialist plus run-level routing checks; run in CI
