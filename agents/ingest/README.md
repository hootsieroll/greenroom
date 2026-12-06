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

Managed with **uv**, not pnpm. Planned contents:

- `src/` — orchestrator, one module per specialist, the AgentCore entrypoint
- `evals/` — fixtures (saved HTML, posts, flyers) with expected JSON, per specialist plus
  run-level routing checks; run in CI

Not scaffolded yet. See [ADR-001](../../docs/adr/0001-overall-architecture.md).
