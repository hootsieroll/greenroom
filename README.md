# Greenroom

A regional live-music guide, starting with Asheville, NC.

Once a day, an ingest agent reads venue calendars and sends the shows it finds to AWS, where
they are checked, merged with what is already known and published to a search and calendar
site.

**Live site:** <https://d2bffck1erpi4x.cloudfront.net>

> "Greenroom" is the working name (originally _gigscout_). The public brand and domain are still to be decided.

## Architecture

![Greenroom architecture: a daily agent on a Mac mini reads venue websites and sends shows through AgentCore Gateway, a submit tool, an SQS queue and a worker into Aurora PostgreSQL. Visitors load the site from CloudFront, which reads the same database through API Gateway and a NestJS Lambda.](docs/architecture.svg)

The red line follows a show from a venue's calendar to the database.

- **Ingest agent:** Python, run daily on a Mac mini. It reads event data that venues already
  publish (events APIs, JSON-LD, iCal, calendar markup) and uses a small local model,
  Schematron-3B in Ollama, only for pages without any.
- **Write path:** MCP tools on Amazon Bedrock AgentCore Gateway → SQS → a Lambda worker that
  validates, merges duplicates and saves. A venue's own site can update its shows, and shows
  it no longer lists are hidden.
- **Read path:** Next.js static export on S3 and CloudFront; NestJS API on Lambda behind API
  Gateway; Prisma on Aurora PostgreSQL Serverless v2.
- **Contract:** zod → JSON Schema → pydantic, so TypeScript and Python share one event format.
- **Infrastructure:** AWS CDK (TypeScript), checked with cdk-nag. GitHub Actions deploys
  through OIDC, with no stored AWS keys.
- **Guardrails:** $25/month budget alert, a database that pauses when idle, no NAT gateway,
  and email alarms for failed batches or missed daily runs.

The reasoning is in the [architecture decision records](docs/adr/README.md). ADR-001 describes
the original design, with the agent on AgentCore Runtime;
[ADR-011](docs/adr/0011-swappable-extractors.md) explains why it runs on the Mac mini for now.

## Repository layout

```
apps/web/            Next.js front end
apps/api/            NestJS API, ingest worker, agent tools
agents/ingest/       Python ingest agent (uv)
packages/contracts/  Shared event contract (zod → JSON Schema → Python)
packages/db/         Prisma schema, migrations and venue seed data
infra/               AWS CDK app
docs/adr/            Architecture decision records
docs/cost-reports/   Monthly AWS cost reports (planned)
loadtest/            k6 load tests (planned)
```

## Prerequisites

- Node 22+ and pnpm (pinned via `packageManager`; run `corepack enable pnpm`)
- Python 3.12 through [uv](https://docs.astral.sh/uv/)
- Docker Desktop, for the database tests
- AWS CLI v2, only to deploy or to run the agent against AWS

## Getting started

```bash
pnpm install
pnpm dev        # Next.js at http://localhost:3000, showing live data
pnpm test       # all packages, including the Python agent
```

To try the agent without AWS or a model, printing what it finds instead of saving it:

```bash
cd agents/ingest
uv sync
uv run greenroom-ingest --dry-run --no-model --only jack-of-the-wood --show-candidates
```

## Status

Live, with daily runs covering seven Asheville venues. Two more are listed but not read yet:
their sites need a browser or block automated visits.

Not built yet: the public MCP server, reading flyers and social posts, and load tests.
