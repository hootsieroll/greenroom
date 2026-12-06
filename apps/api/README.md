# @greenroom/api

NestJS + Prisma + PostgreSQL. Owns the database. One codebase, three Lambda entry points:

- **HTTP API**: REST for `apps/web`
- **Ingest worker**: triggered by SQS; validates, normalises, deduplicates and upserts events
- **Public MCP server**: read-only tools (`search_events`, `get_event`, `list_venues`, `events_on_date`)

Not scaffolded yet. See [ADR-001](../../docs/adr/0001-overall-architecture.md).
