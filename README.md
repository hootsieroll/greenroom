# Greenroom

A regional live-music guide, starting with Asheville, NC.

An AI agent collects gig listings from venue websites, public posts and flyers, extracts
structured events and removes duplicates. The events are served through a search/calendar
web app and a public MCP server.

> "Greenroom" is the working name (originally *gigscout*). The public brand and domain are still to be decided.

## Architecture

See [ADR-001: Overall architecture](docs/adr/0001-overall-architecture.md) for the diagram and the reasoning.

- **Agent:** Python (Strands Agents) on Amazon Bedrock AgentCore Runtime, with AgentCore Browser and Gateway
- **App/API:** TypeScript. Next.js front end, NestJS API, Prisma, PostgreSQL
- **Contract:** JSON Schema → zod + pydantic; MCP tools in front of SQS
- **Infrastructure:** AWS CDK (TypeScript); GitHub Actions deploys through OIDC
- **Guardrails:** $25/month budget alert, no NAT gateway

## Repository layout

```
apps/web/            Next.js front end
apps/api/            NestJS API, ingest worker, public MCP server
agents/ingest/       Python ingest agent (uv)
packages/contracts/  Shared event contract (JSON Schema → TS + Python)
infra/               AWS CDK app
docs/adr/            Architecture decision records
docs/cost-reports/   Monthly AWS cost reports
loadtest/            k6 load tests
```

## Prerequisites

- Node 22+ and pnpm (pinned via `packageManager`; run `corepack enable pnpm`)
- Python 3.12 through [uv](https://docs.astral.sh/uv/)
- Docker Desktop
- AWS CLI v2 with an SSO profile for your personal account

## Getting started

```bash
pnpm install
pnpm dev        # Next.js at http://localhost:3000
```

## Status

Early build. Live in AWS: the data layer (`GreenroomData`) and the public read-only REST API
(`GreenroomApi`, [`apps/api`](apps/api/README.md)). The ingest agent, ingest worker, MCP
server and web hosting are still to come.
