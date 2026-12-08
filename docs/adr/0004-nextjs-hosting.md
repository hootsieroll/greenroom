# ADR-004: Hosting the web app on AWS

- **Status:** Accepted
- **Date:** 2026-12-06, revised 2026-12-07
- **Related:** [ADR-001](0001-overall-architecture.md), [ADR-003](0003-database-hosting.md),
  ADR-009 (public API access, not yet written)

## Revision note (2026-12-07)

The first draft of this ADR (Proposed, never accepted) planned server-rendered, search-indexed
event and venue pages, hosted with OpenNext or cdklabs `cdk-nextjs` on Lambda + S3 +
CloudFront, with a shared cache and revalidation after each ingest.

That brief assumed Greenroom would be a public listings site. On 2026-12-07 the project owner
positioned Greenroom as a **data layer** instead: an ingest pipeline, public API and MCP server
that local listings sites (livemusicasheville.com first among them) can build on, rather than
a rival listings site. Search-indexed event pages would compete with those partners for the same
searches, so they are out, and with them the need for server rendering and revalidation. The
original analysis is kept below under _Alternatives_ for the day that changes.

## Context

The web app (`apps/web`, Next.js 16.5) is Greenroom's front door for builders. Its job is to
**show what is possible with the data and show off the architecture**, with a live demo:

- **Home:** what Greenroom is, with a live "coming up" strip from the API.
- **Architecture:** the whole pipeline as a diagram (agent → Gateway → queue → worker →
  database → REST/MCP → web), each part linked to its ADR and code, with live checks and real
  cost figures.
- **Explore:** search and calendar over `/events` and `/venues`, as a working demo.
- **Coverage:** the venues tracked and how each is ingested.
- **Developers:** the REST API and MCP server, limits and data terms.
- **Partners:** what a listings site gets from using Greenroom's data.

All event data already comes from the public REST API (`GreenroomApi`), which allows any
origin (CORS) and is throttled. Nothing on the site needs to be indexed per event.

Constraints: AWS only, defined in CDK, deployed by GitHub Actions through OIDC, pay per use,
no NAT, budget ~$25/month for the whole project.

## Decision

Build the site as a **Next.js static export** (`output: "export"`) and serve it from a
**private S3 bucket behind CloudFront** (origin access control), defined in a `GreenroomWeb`
CDK stack.

- Pages are rendered to HTML at build time. Live data (events, venues) is fetched **in the
  browser** from the public API, so the site never goes stale and never needs rebuilding after
  an ingest.
- Detail views use query strings (`/event?id=…`, `/venue?slug=…`), because a static export can
  only contain paths known at build time.
- The demo pages (Explore, event and venue views) are marked `noindex`, so they never compete
  with partners in search results. Home, Architecture, Coverage, Developers and Partners are
  indexable.
- Next.js features that need a server at request time are off: Cache Components, Partial
  Prefetching, ISR, route handlers, image optimisation with the default loader.
- CloudFront: HTTPS only, compressed, long cache for hashed assets under `/_next/static/`,
  short cache for HTML; a CloudFront Function maps `/explore` to `/explore.html`-style paths.
  The API URL is a build-time variable (`NEXT_PUBLIC_API_URL`).
- Deploy: CI builds `apps/web` and CDK uploads `out/` with `BucketDeployment`, invalidating
  HTML paths only.

## Consequences

- About $0/month at demo traffic (S3 storage, CloudFront free tier). No Lambda, no cache
  tables, no queues, nothing running when nobody visits.
- Builds in seconds and deploys in a few minutes; easy to reason about and to show.
- Every page view of a demo page calls the API from the visitor's browser, so a busy demo
  wakes Aurora (ADR-003). CloudFront caching of API responses is a possible later step.
- First paint of demo pages shows a loading state while data arrives; acceptable for a demo.
- If Greenroom ever needs indexable, server-rendered pages, the alternative below applies,
  and the hosting moves to it without changing the API.

## Alternatives considered

- **OpenNext or cdklabs `cdk-nextjs` on Lambda + S3 + CloudFront** (the first draft): full
  Next.js with Cache Components, a shared incremental cache (S3) and tag cache (DynamoDB), and
  revalidation after ingest (worker → DynamoDB via the free gateway endpoint → stream → Lambda
  outside the VPC → signed revalidation endpoint). Right for a search-indexed listings site;
  far more machinery than a builders' site with a demo needs. Kept as the path if that changes:
  run the planned 1-day spike between the two constructs first (Cache Components caching at
  CloudFront, tag revalidation, OIDC deploys, ~$0 idle, under 10 minutes to build and deploy).
- **Next.js standalone output in one Lambda (Lambda Web Adapter) behind CloudFront:** simple
  server rendering, but no shared cache between instances, and nothing here needs a server.
- **AWS Amplify Hosting:** little setup, but it builds outside GitHub Actions and hides the
  infrastructure from CDK, which this portfolio is meant to show.
- **ECS Fargate:** always-on cost and needs outbound internet. Rejected (ADR-001).
- **Vercel:** the easiest home for Next.js, but outside AWS. Rejected (ADR-001).

## References

- Next.js 16.5 docs, _Static Exports_ (`node_modules/next/dist/docs/app/guides/static-exports.md`):
  Cache Components and Partial Prefetching are not supported with `output: "export"`.
- [Next.js: Next.js across platforms (Adapter API)](https://nextjs.org/blog/nextjs-across-platforms)
- [OpenNext: 3 years of OpenNext](https://opennext.js.org/news/2026-03-25-3-years-of-opennext)
- [cdklabs/cdk-nextjs](https://github.com/cdklabs/cdk-nextjs)
