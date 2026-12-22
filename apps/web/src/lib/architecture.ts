/**
 * The pipeline as the Architecture page draws it. Kept as data so the diagram, the detail
 * panel and the status badges all read from one place. Update `status` as parts ship.
 */
export type Status = "live" | "building" | "planned";

export interface Node {
  id: string;
  title: string;
  subtitle: string;
  status: Status;
  /** Which column of the diagram (left to right: collect → store → serve). */
  stage: "collect" | "move" | "store" | "serve";
  summary: string;
  details: string[];
  adr?: { label: string; path: string }[];
  code?: string[];
  cost?: string;
}

const ADR = (n: string, file: string) => ({
  label: `ADR-${n}`,
  path: `docs/adr/${file}`,
});

export const NODES: Node[] = [
  {
    id: "sources",
    title: "Venue sites",
    subtitle: "Public pages and feeds",
    status: "live",
    stage: "collect",
    summary:
      "Where the data starts: each venue's own schedule page. Nine Asheville-area venues are loaded, each with its schedule page as a source.",
    details: [
      "Public pages only. No logged-in scraping of social platforms.",
      "Seven are read every day. The other two block automated visits, so they are left out.",
      "Other listings sites are never scraped. Greenroom is a data layer for them, not a competitor.",
    ],
    code: ["packages/db/seed/venues.ts"],
  },
  {
    id: "agent",
    title: "Ingest agent",
    subtitle: "Python, daily on a Mac mini",
    status: "live",
    stage: "collect",
    summary:
      "A Python program that reads each venue's calendar once a day, checks what it found and submits it as typed event candidates.",
    details: [
      "Deterministic pipeline: fetch → snapshot → extract → validate → submit.",
      "Reads data venues already publish: events APIs, schema.org markup, calendar-plugin markup and iCal feeds.",
      "A small local model (Schematron-3B) reads pages that have none, and every fact it returns is checked against the page.",
      "Raw snapshots go to S3, so extraction can be replayed and snapshots become eval fixtures.",
      "Unchanged calendars are skipped by content hash.",
      "It was designed for Bedrock AgentCore Runtime, and runs on the mini while the account waits for Bedrock model access.",
    ],
    adr: [ADR("001", "0001-overall-architecture.md"), ADR("011", "0011-swappable-extractors.md")],
    code: ["agents/ingest/", "docs/running-on-the-mini.md"],
    cost: "No AWS or per-page model cost: the model runs on the mini.",
  },
  {
    id: "gateway",
    title: "MCP tools",
    subtitle: "AgentCore Gateway, IAM auth",
    status: "live",
    stage: "move",
    summary:
      "The agent's only door to Greenroom: four MCP tools with typed inputs and outputs from the shared contract.",
    details: [
      "get_sources and lookup_events read from the database (Lambdas inside the VPC).",
      "submit_event_candidates validates against the contract and queues; it runs outside the VPC, so it reaches SQS with no NAT gateway.",
      "record_source_fetch records each fetch, and hides shows a venue's calendar no longer lists.",
      "The Python side never touches the database or the schema.",
    ],
    adr: [ADR("001", "0001-overall-architecture.md"), ADR("005", "0005-event-contract.md")],
    code: ["packages/contracts/src/tools.ts", "infra/lib/ingest-stack.ts"],
  },
  {
    id: "contract",
    title: "Typed contract",
    subtitle: "zod → JSON Schema → pydantic",
    status: "live",
    stage: "move",
    summary:
      "One source of truth for every message between the Python agent and the TypeScript API, generated into both languages.",
    details: [
      "Authored in zod; JSON Schema is emitted from it and pydantic models are generated from that.",
      "Shared fixtures are validated on both sides; CI fails if generated code drifts.",
      "Every message carries a schemaVersion.",
    ],
    adr: [ADR("005", "0005-event-contract.md")],
    code: ["packages/contracts/", "agents/ingest/src/greenroom_ingest/contracts/"],
  },
  {
    id: "queue",
    title: "Queue",
    subtitle: "SQS + dead-letter queue",
    status: "live",
    stage: "move",
    summary:
      "Writes are asynchronous, retryable and idempotent: candidates wait in SQS until the worker stores them.",
    details: [
      "A message that fails three times lands in a dead-letter queue, which sends an email alarm.",
      "The Lambda service polls the queue, so the worker in the VPC needs no SQS endpoint.",
      "An ingestRunId travels as a message attribute, so a run can be traced end to end.",
    ],
    adr: [ADR("001", "0001-overall-architecture.md")],
  },
  {
    id: "worker",
    title: "Ingest worker",
    subtitle: "Lambda in the VPC",
    status: "live",
    stage: "store",
    summary:
      "Validates, normalises and deduplicates candidates, then upserts events and records where each came from.",
    details: [
      "Dedupe in stages: an exact key (venue + local date + normalised title), then trigram similarity at the same venue and date, then ambiguous pairs flagged for review.",
      "A venue's own site can update its shows; any other source only fills gaps.",
      "Merged events keep every source, so each listing links back to where it was found.",
      "Every raw candidate and its outcome is kept for auditing and evals.",
    ],
    adr: [ADR("010", "0010-data-model.md")],
    code: ["apps/api/"],
  },
  {
    id: "db",
    title: "Database",
    subtitle: "Aurora PostgreSQL Serverless v2",
    status: "live",
    stage: "store",
    summary:
      "PostgreSQL 17 in an isolated VPC with no internet gateway and no NAT. Scales from 0 to 2 capacity units and pauses when idle.",
    details: [
      "Auto-pause after 10 idle minutes: about $0.55 a month while idle.",
      "Apps sign in with short-lived IAM tokens (no passwords); admin SQL goes through the RDS Data API.",
      "Encrypted, deletion-protected, 7-day backups, snapshot on delete.",
      "pg_trgm powers fuzzy deduplication.",
    ],
    adr: [ADR("003", "0003-database-hosting.md"), ADR("010", "0010-data-model.md")],
    code: ["infra/lib/data-stack.ts", "packages/db/prisma/schema.prisma"],
    cost: "~$0.55/month idle; ~$0.06–0.12 per active hour.",
  },
  {
    id: "rest",
    title: "REST API",
    subtitle: "NestJS on Lambda + HTTP API",
    status: "live",
    stage: "serve",
    summary:
      "Public, read-only and anonymous. Events and venues in the contract's shapes, every event with links to its sources.",
    details: [
      "One arm64 Lambda in the isolated subnets; its only network path is to the database.",
      "Throttled at the API stage; per-client limits come with ADR-009.",
      "CORS open for GET, so any site can use it straight from the browser, like this one.",
    ],
    adr: [ADR("001", "0001-overall-architecture.md")],
    code: ["apps/api/", "infra/lib/api-stack.ts"],
    cost: "Free tier at demo traffic; $1 per million requests after.",
  },
  {
    id: "mcp",
    title: "Public MCP server",
    subtitle: "For AI assistants",
    status: "planned",
    stage: "serve",
    summary:
      "Not built yet: read-only MCP tools (search_events, get_event, list_venues, events_on_date) so any AI assistant could answer “what's on Friday?” with real data.",
    details: ["It will share the REST API's services, so both always agree."],
    adr: [ADR("001", "0001-overall-architecture.md")],
  },
  {
    id: "web",
    title: "This site",
    subtitle: "Static Next.js on S3 + CloudFront",
    status: "live",
    stage: "serve",
    summary:
      "A static export: plain HTML built once, with live data fetched in your browser straight from the public API.",
    details: [
      "No servers, caches or queues to run: about $0 a month.",
      "Never stale and never rebuilt after an ingest, because the data is fetched live.",
    ],
    adr: [ADR("004", "0004-nextjs-hosting.md")],
    code: ["apps/web/"],
  },
];

export const STAGES: { id: Node["stage"]; label: string }[] = [
  { id: "collect", label: "Collect" },
  { id: "move", label: "Move" },
  { id: "store", label: "Store" },
  { id: "serve", label: "Serve" },
];

export const PLATFORM = [
  "One CDK stack per concern: CI, Data, API, Ingest, Ingest runner and Web.",
  "GitHub Actions deploys through OIDC, with no stored AWS keys.",
  "The one long-lived key belongs to the daily job. It sits in the mini's Keychain and can only submit shows, save page copies and report that a run worked.",
  "Email alarms when a batch fails or no daily run succeeds for 30 hours.",
  "cdk-nag checks every synth; each accepted finding is acknowledged by its exact ID with a reason.",
  "No NAT gateway and no paid VPC endpoints: VPC Lambdas reach only the database.",
  "$25/month budget alarm on the whole account.",
];
