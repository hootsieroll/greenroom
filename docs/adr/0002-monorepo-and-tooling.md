# ADR-002: Monorepo and tooling

- **Status:** Accepted
- **Date:** 2026-12-06
- **Related:** [ADR-001](0001-overall-architecture.md)

## Context

The repo holds TypeScript packages (web, API, contracts, infra) and a Python package (the
ingest agents). We need one way to install, build, lint, type-check and test all of it,
locally and in CI, without turning the toolchain into a project of its own. The Python
side should use mainstream tools that are easy to learn.

## Decision

### Layout and package managers

- **pnpm workspaces** (pnpm 12, pinned through `packageManager`) for every TypeScript package.
- Shared dependency versions go in a **pnpm catalog** in `pnpm-workspace.yaml`, so
  TypeScript, zod, ESLint and similar libraries stay on one version across packages.
- **uv** manages the Python project in `agents/ingest` (`pyproject.toml`, `uv.lock`,
  `.python-version` = 3.12).
- `agents/ingest` also gets a tiny `package.json` with no dependencies. Its scripts just
  call `uv run ...`, which lets the task runner treat the Python package like any other
  workspace member, for example running contract code generation before the Python tests.
  Python dependencies are still managed only by uv.

### Task runner

- **Turborepo** runs `build`, `lint`, `typecheck`, `test` and `codegen` across the
  workspace, in dependency order, with caching. CI runs only what a change affects
  (`turbo run ... --affected`).

### Quality tools

| Concern | TypeScript | Python |
| --- | --- | --- |
| Lint | ESLint (flat config) | ruff |
| Format | Prettier | ruff format |
| Types | `tsc --noEmit` (strict, shared `tsconfig.base.json`) | pyright |
| Tests | Vitest (NestJS through the SWC plugin) | pytest |

For a TypeScript developer learning Python, these map closely: ruff ≈ ESLint + Prettier,
pyright ≈ `tsc`, pytest ≈ Vitest, uv ≈ pnpm + nvm, pydantic ≈ zod.

### Runtimes

- **Node 22** (`.nvmrc`), matching the Lambda `nodejs22.x` runtime. Revisit when moving Lambdas to a newer LTS.
- **Python 3.12**, matching the agent's container image on AgentCore Runtime.

## Consequences

- One command set at the root (`pnpm build`, `pnpm lint`, `pnpm test`) covers both languages.
- Turborepo caching keeps CI fast as the repo grows, and `--affected` keeps agent evals
  (which cost money) from running on unrelated changes.
- Two lockfiles (`pnpm-lock.yaml`, `uv.lock`) and two toolchains to keep updated.
- The `package.json` shim in a Python folder is slightly unusual, so its README explains why.

## Alternatives considered

- **Plain `pnpm -r` scripts, no task runner:** simplest, but no caching and no dependency
  ordering across languages. Fine today, painful once codegen and evals are in CI.
- **Nx:** more powerful, with first-class Python plugins, but heavier than this repo needs.
- **Biome instead of ESLint + Prettier:** faster, but the Next.js and NestJS ecosystems
  assume ESLint, and the scaffold already uses it.
- **Poetry or pip + venv for Python:** uv is faster, also manages Python versions, and
  is now the common default.
- **mypy instead of pyright:** both are fine. pyright is faster and its strictness feels closer to `tsc`.
