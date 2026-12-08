# ADR-001: Overall architecture

- **Status:** Accepted
- **Date:** 2026-12-06
- **Amended:** 2026-12-06. The ingest agent is an orchestrator with specialist sub-agents, not a single agent.
- **Scope:** Whole system. Detailed choices are split into follow-up ADRs (listed at the end).

> "Greenroom" is the working name. The original brief called the project *gigscout*.

## Context

Greenroom is a personal portfolio project: a regional live-music guide, starting with
Asheville, NC. An AI agent collects gig listings from venue websites, social posts and
flyers, extracts structured events, removes duplicates, and serves them through a
search/calendar web app and a public MCP server.

Constraints and forces:

- **Personal work only.** Personal Mac, personal AWS and GitHub accounts. No code or
  information from any employer.
- **Cloud: AWS.** Agent on Amazon Bedrock AgentCore. Infrastructure as code in AWS CDK
  (TypeScript). Deploys from GitHub Actions through OIDC, with no long-lived keys.
- **Cost:** budget alert at about $25/month. No always-on NAT gateway (one costs roughly
  $30+/month before data charges, more than the whole budget).
- **Languages:** the agent is in Python (the author is learning Python, so agent code
  should prefer clarity over cleverness). The app, API and infrastructure are in TypeScript.
  The two sides meet only through a typed contract.
- **Messy, changing sources.** Venue sites differ and change; some need a real browser;
  flyers are images. Every source's terms of use and robots.txt must be respected.
- **Resume-grade evidence:** architecture doc and diagram, ADRs, agent evals in CI,
  tracing, load-test results, a monthly cost report and a public demo.

## Decision

### Overview

```mermaid
flowchart LR
  subgraph Sources
    V[Venue websites]
    S[Public social posts / calendars]
    F[Flyer images / submissions]
  end

  subgraph Agent["agents/ingest (Python, Strands) on one AgentCore Runtime"]
    A[Orchestrator agent]
    VS[Venue-site agent]
    SC[Social / calendar agent]
    FL[Flyer agent]
    DR[Dedupe reviewer]
    B[AgentCore Browser]
    M[(Bedrock models)]
    A --> VS & SC & FL & DR
    VS --> B
  end

  subgraph Tools["AgentCore Gateway (MCP, IAM auth)"]
    T1[lookup_events]
    T2[get_sources]
    T3[submit_event_candidates]
  end

  subgraph AWS_VPC["VPC: private isolated subnets, no NAT"]
    W[Ingest worker Lambda<br/>validate · normalise · dedupe · upsert]
    API[API Lambda<br/>NestJS: REST + public MCP]
    DB[(PostgreSQL on RDS)]
  end

  SCH[EventBridge Scheduler] --> A
  V --> B
  S --> SC
  F --> FL
  A & VS & SC & FL & DR -.-> M
  Agent <-->|MCP| Tools
  T3 --> Q[[SQS + DLQ]] --> W --> DB
  T1 & T2 --> DB
  A --> RAW[(S3 raw snapshots)]
  API --> DB
  WEB[apps/web<br/>Next.js] --> API
  Users((Visitors)) --> WEB
  Clients((MCP clients)) -->|public, read-only| API
```

### Components

1. **Ingest agents** (`agents/ingest`, Python, Strands Agents) on **AgentCore Runtime**:
   an **orchestrator** that delegates to **specialist sub-agents**.
   - EventBridge Scheduler starts a run (through a small trigger Lambda). The
     orchestrator loads the source list, sends each source to the right specialist,
     handles retries and failures, and writes the run summary.
   - Specialists, each with a narrow prompt and only the tools it needs:
     - **Venue-site agent:** plain HTTP fetches where they work, **AgentCore Browser**
       for script-heavy sites.
     - **Social / calendar agent:** public pages, feeds and calendars only (see Source policy).
     - **Flyer agent:** reads flyer images with a multimodal Bedrock model.
     - **Dedupe reviewer:** settles ambiguous duplicate pairs the worker flags.
   - Specialists are exposed to the orchestrator as tools ("agents as tools" in Strands)
     and all run in **one AgentCore Runtime**. That keeps one deployable and one bill
     line. A specialist can move to its own runtime later if it needs separate scaling
     or deploys.
   - Each specialist can use its own model: a small, cheap model by default, and a
     larger one only where evals show it's needed.
   - Inside each specialist the pipeline stays deterministic in ordinary code (fetch →
     snapshot → extract → validate → submit). The model is used only where judgement
     helps: choosing a specialist, navigating a site, extracting fields, and resolving
     ambiguous duplicates.
   - Saves raw page and image snapshots to S3 (with lifecycle expiry), so extraction can
     be replayed and the snapshots can become eval fixtures.
   - Skips sources whose content hash has not changed since the last run, to save tokens.

2. **Typed contract** (`packages/contracts`).
   - JSON Schema is the source of truth for `EventCandidate`, `Venue` and the tool
     inputs and outputs. (ADR-005 refines this: the schemas are authored in zod and the
     JSON Schema is generated from them.) It generates TypeScript types and zod validators, and Python
     pydantic models. Every message carries a `schemaVersion`.
   - The agent speaks only **MCP**, through **AgentCore Gateway** (IAM inbound auth):
     - `lookup_events` and `get_sources` are read tools, backed by Lambdas in the VPC.
     - `submit_event_candidates` validates against the contract and enqueues to
       **SQS** (with a dead-letter queue). This Lambda runs outside the VPC, so it can
       reach SQS without a NAT gateway or an endpoint.
   - Writes are therefore asynchronous, retryable and idempotent. The Python side never
     touches the database or the Prisma schema.

3. **API** (`apps/api`, NestJS, Prisma, PostgreSQL). It owns the database and ships
   from one codebase to several Lambda entry points:
   - **HTTP API** (REST) for the web app.
   - **Ingest worker**, triggered by SQS. It validates, normalises, deduplicates and
     upserts events, and records where each one came from.
   - **Public MCP server**: read-only tools such as `search_events`, `get_event`,
     `list_venues` and `events_on_date`, served over HTTP and sharing the REST service layer.

4. **Web** (`apps/web`, Next.js): the front door for builders: an architecture tour, a live
   demo explorer, coverage, developer docs and a partner page. It talks only to the API.
   _(Amended 2026-12-07: Greenroom is a data layer for listings sites, not a rival one, so
   no search-indexed event pages; a static site. See ADR-004.)_

5. **Data:** PostgreSQL on RDS in private isolated subnets.
   - `venues`, `events`, and `event_sources` (provenance: source URL, fetch time, S3
     snapshot key, extraction confidence).
   - `ingest_runs` holds run status and counts and links to traces.
   - Deduplication works in stages: an exact key (venue + local date + normalised
     headliner), then trigram similarity within the same venue and date, then flagging
     ambiguous pairs for the agent or for review. Merged events keep every source.

6. **Infrastructure** (`infra`, CDK in TypeScript), one stack per concern:
   `Ci` (GitHub OIDC provider, deploy roles, budget), `Data` (VPC, RDS, S3),
   `Api` (Lambdas, HTTP API, SQS), `Agent` (ECR image, AgentCore Runtime, Gateway,
   Scheduler), `Web`, `Observability`.

### Networking without a NAT gateway

- The VPC has only private isolated subnets. There is no NAT gateway and no paid
  interface endpoint (each costs about $7/month per AZ). The free S3 gateway endpoint is
  used if anything in the VPC needs S3.
- SQS-triggered Lambdas need no SQS access from inside the VPC: the Lambda service polls
  the queue.
- VPC Lambdas sign in to the database with **RDS IAM authentication**. The token is
  signed locally, so no call to Secrets Manager is needed at runtime.
- The agent runs on AgentCore Runtime outside our VPC. It reaches the public web, Bedrock
  and the Gateway without passing through a NAT.

### Observability

- **Agent:** AgentCore Observability (OpenTelemetry → CloudWatch), with model calls,
  tool calls and browser sessions as spans.
- **API and Lambdas:** OpenTelemetry through the ADOT layer, sent to X-Ray / CloudWatch.
- An `ingestRunId` travels from the scheduler through the agent and SQS message
  attributes to the worker, so one ingest run can be followed from start to finish.

### Quality: evals and load tests

- `agents/ingest/evals`: fixtures (saved HTML, flyer images, social posts) with expected
  JSON. Metrics are field-level precision and recall, and deduplication accuracy.
- CI runs evals on pull requests that touch `agents/` or `packages/contracts/`, using an
  OIDC role that may only invoke Bedrock. The fixture set is kept small to cap cost, and
  results below a threshold fail the check.
- k6 load tests against the REST API and the public MCP server; results are published in `docs/`.

### Delivery and cost guardrails

- **GitHub Actions + OIDC.** Deploy roles trust only `repo:<owner>/greenroom` on `main`.
  A separate least-privilege role serves pull-request checks and evals. Local work uses
  AWS IAM Identity Center (SSO) profiles, not access keys.
- **AWS Budgets:** $25/month, alerting at 50%, 80% and 100% of actual spend and at 100%
  of forecast.
- Every resource is tagged `project=greenroom`, and that tag is activated for cost allocation.
- Scale to zero or pay per use wherever possible. Log retention is 14 days. Ingest
  frequency is limited (daily to start).
- A **monthly cost report**: a scheduled workflow queries Cost Explorer and commits
  `docs/cost-reports/YYYY-MM.md`.

Rough monthly cost (estimates only, to be replaced with measured figures after the first month):

| Item | Estimate |
| --- | --- |
| PostgreSQL (RDS db.t4g.micro single-AZ + 20 GB, or Aurora Serverless v2 scaling to zero; see ADR-003) | ~$5–15 |
| Lambda, HTTP API, SQS, Scheduler at demo traffic | ~$0–1 |
| AgentCore Runtime + Browser, daily run over ~30 sources | measure; expected a few $ |
| Bedrock tokens (small model, hash-skipping) | measure; expected a few $ |
| CloudWatch logs, metrics, traces | ~$1–3 |
| Route 53 hosted zone (if custom domain) | $0.50 |

### Source policy

- Respect robots.txt and each site's terms. Send an identifying user agent and limit the request rate.
- No logged-in scraping of social platforms. Use only public pages or embeds their terms
  allow, plus voluntary submissions (flyer upload, URL submission).
- Publish event facts and link back to the source. Do not republish flyer images without
  permission. Details in ADR-006.

## Consequences

**Positive**
- Clear seams: the Python agent, the contract, the TypeScript API and the infrastructure
  can be built, tested and explained separately.
- A cost profile that is mostly pay per use, with no NAT. The database is the main fixed cost.
- Every event can be traced back to its source and snapshot, so evals can be replayed.
- The project shows agentic AI on AWS, polyglot contracts, IaC, OIDC CI/CD and
  observability: the intended resume story.

**Negative / risks**
- Two toolchains (pnpm and uv) plus code generation for the contract add setup work.
- NestJS on Lambda has noticeable cold starts. Aurora resuming from zero adds more,
  which matters for a public demo.
- AgentCore is a fairly new service, so its APIs and pricing may change. Pin versions,
  and keep the agent's core logic runnable locally without AgentCore.
- Venue sites change often and extraction will drift. Evals and DLQ alarms must catch it.
- The orchestrator adds model calls on top of the specialists' own, so cost per run is
  higher than with a single agent. Keep the orchestrator's decisions cheap (a small
  model, and a plain lookup table where the source type already decides the specialist),
  and track tokens per agent in the traces.
- Evals now cover two layers: each specialist on its own fixtures, plus the orchestrator's
  routing and run-level results.
- Strong AWS lock-in, which is acceptable for a portfolio piece built to show AWS skills.

## Alternatives considered

- **A single ingest agent** (the first draft of this ADR): simpler and cheaper per run,
  but one large prompt covering websites, social posts and images is harder to evaluate
  and tune. Replaced by orchestrator + specialists.
- **One AgentCore Runtime per specialist** (agents calling each other over the network):
  independent scaling and deploys, but more infrastructure and cost for a small project.
  Deferred; the specialist boundaries make a later split straightforward.
- **Agent writes directly to Postgres:** rejected. It bypasses validation and ties the
  Python code to the Prisma schema.
- **Queue only, or MCP only, between agent and API:** rejected in favour of layering
  them. MCP gives the agent one uniform tool interface; SQS behind the write tool gives
  retries, a DLQ and back-pressure.
- **LangGraph instead of Strands:** LangGraph gives explicit graph control. Strands has
  first-class Bedrock and AgentCore integration and less boilerplate. Since the pipeline
  is already deterministic in code, Strands is enough. Revisit in ADR-008 if the agent
  needs a complex state machine.
- **ECS Fargate for the API:** an always-on task costs money even when idle, and it needs
  a public IP or NAT for outbound traffic. Rejected for now.
- **Non-AWS hosting for the web app** (for example Vercel): rejected to keep the system
  on AWS, as the brief requires.

## Follow-up ADRs

- ADR-002: Monorepo and tooling (pnpm workspaces, uv, task runner)
- ADR-003: Database hosting (RDS db.t4g.micro vs Aurora Serverless v2 scaling to zero)
- ADR-004: Hosting the web app on AWS (static export on S3 + CloudFront)
- ADR-005: Event contract, code generation and versioning
- ADR-006: Source acquisition policy (robots.txt and terms, social media, flyers)
- ADR-007: Deduplication strategy
- ADR-008: Agent framework, orchestration pattern and per-agent model selection (chosen by eval results)
- ADR-009: Public API and MCP access (anonymous read access, throttling, abuse limits)
