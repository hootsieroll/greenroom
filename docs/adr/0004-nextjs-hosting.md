# ADR-004: Hosting Next.js on AWS

- **Status:** Proposed
- **Date:** 2026-12-06
- **Related:** [ADR-001](0001-overall-architecture.md), [ADR-003](0003-database-hosting.md)

## Context

`apps/web` is Next.js 16.5 with Cache Components enabled. It needs server-rendered,
cacheable event and venue pages (for SEO and to keep traffic off the database), plus
on-demand revalidation after each ingest run.

Constraints: AWS only, defined in CDK, deployed by GitHub Actions through OIDC, pay per
use, and no NAT. The web tier calls the public API over HTTPS and never touches the database.

State of the ecosystem (December 2026):

- Next.js 16.2 made the **Adapter API** stable: a typed description of build output that hosting platforms target.
- **OpenNext** (`@opennextjs/aws`, 4.x) is the established, actively maintained way to run
  Next.js on Lambda + S3 + CloudFront, including its own shared caches.
- **`cdk-nextjs` from AWS's cdklabs** (0.x) is a CDK construct built on the Adapter API. It
  is promising and officially maintained, but still pre-1.0.
- Cache Components is the newest and least-tested area for non-Vercel hosts.

## Decision

Host the web app **serverless on Lambda + S3 + CloudFront, using OpenNext's AWS build
output**, defined in the `Web` CDK stack:

- **CloudFront** in front of everything: static assets from S3, everything else to the server Lambda.
- **Server Lambda** (Node 22, arm64) for rendering, outside the VPC.
- **Shared cache:** OpenNext's incremental cache in S3, its tag cache in DynamoDB
  (on-demand capacity), and its revalidation queue in SQS. All are pay-per-use and idle almost
  all the time.
- **Revalidation after ingest, without a NAT:** the ingest worker runs inside the VPC and
  has no internet access, so it can't call the web app directly. Instead it writes the
  changed cache tags (events, venues, dates) to a small DynamoDB table, reached through
  the **free DynamoDB gateway endpoint**. A DynamoDB Stream triggers a Lambda outside
  the VPC, which calls the app's signed revalidation endpoint.

**Construct choice, settled by a 1-day spike before this ADR is accepted:** deploy the
current `apps/web` twice, once with **cdklabs `cdk-nextjs`** and once with a thin
in-house CDK construct around **`@opennextjs/aws`** output. Pick by these checks:

1. Cache Components pages render correctly and are cached at CloudFront.
2. Tag revalidation works from outside the app.
3. `cdk synth` and deploy work from GitHub Actions with OIDC.
4. Idle cost is about $0 and nothing runs on a timer.
5. Build plus deploy takes under 10 minutes.

If both pass, prefer cdklabs `cdk-nextjs`, because it targets the official Adapter API
and is maintained by AWS. Record the result in this ADR when accepting it.

## Consequences

- Pay-per-use hosting at about $0–1/month at demo traffic. CloudFront absorbs most page
  views, which is what keeps the scale-to-zero database (ADR-003) asleep.
- A real ISR and revalidation story that is worth showing in a portfolio.
- More moving parts than one container (S3, DynamoDB, SQS, Lambda, CloudFront), all
  managed by the construct.
- Some risk of lag behind new Next.js releases. Pin the Next.js version and upgrade only
  after the adapter supports the new version.

## Alternatives considered

- **AWS Amplify Hosting:** supports Next.js SSR with little setup, but builds inside
  Amplify instead of GitHub Actions. It also hides the infrastructure from CDK, and that
  infrastructure is part of what this portfolio is meant to show.
- **Next.js standalone output in a Lambda container (Lambda Web Adapter) behind CloudFront:**
  one function, very simple, but no shared cache between Lambda instances, so
  revalidation and Cache Components behave inconsistently. Kept as the fallback if both
  constructs fail the spike.
- **Static export to S3:** cheapest and simplest, but it drops Cache Components and
  server rendering, and every ingest would need a full rebuild and deploy.
- **ECS Fargate:** always-on cost, and it needs a NAT or public IP for outbound traffic. Rejected (ADR-001).
- **Vercel:** the easiest home for Next.js, but outside AWS. Rejected (ADR-001).

## References

- [Next.js: Next.js across platforms (Adapter API)](https://nextjs.org/blog/nextjs-across-platforms)
- [OpenNext: 3 years of OpenNext](https://opennext.js.org/news/2026-03-25-3-years-of-opennext)
- [cdklabs/cdk-nextjs](https://github.com/cdklabs/cdk-nextjs)
