# Architecture decision records

Each ADR records one decision: the context, what was decided, its consequences, and the
alternatives considered. ADRs are numbered and never deleted. A changed decision gets a
new ADR (or a dated amendment) that points back to the old one.

| ADR | Title | Status |
| --- | --- | --- |
| [001](0001-overall-architecture.md) | Overall architecture | Accepted (amended 2026-12-06) |
| [002](0002-monorepo-and-tooling.md) | Monorepo and tooling | Accepted |
| [003](0003-database-hosting.md) | Database hosting | Accepted |
| [004](0004-nextjs-hosting.md) | Hosting the web app on AWS | Accepted (revised 2026-12-07: static site, data-layer positioning) |
| [005](0005-event-contract.md) | Event contract, code generation and versioning | Accepted |
| 006 | Source acquisition policy | Not yet written |
| 007 | Deduplication strategy | Not yet written |
| 008 | Agent framework, orchestration and per-agent models | Not yet written |
| 009 | Public API and MCP access | Not yet written |
| [010](0010-data-model.md) | Data model and dedupe keys | Proposed |
| [011](0011-swappable-extractors.md) | Swappable extractors, with ingestion on the Mac mini for now | Accepted |
