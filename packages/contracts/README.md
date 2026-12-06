# @greenroom/contracts

The typed boundary between the Python agent and the TypeScript API.

JSON Schema is the source of truth for `EventCandidate`, `Venue` and the MCP tool
inputs and outputs. Code generation produces:

- TypeScript types + zod validators (for `apps/api`)
- pydantic models (for `agents/ingest`)

Every message carries a `schemaVersion`. Details in ADR-005 (not yet written).
