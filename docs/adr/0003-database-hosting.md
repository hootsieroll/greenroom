# ADR-003: Database hosting

- **Status:** Accepted
- **Date:** 2026-12-06
- **Related:** [ADR-001](0001-overall-architecture.md)

## Context

The API owns a PostgreSQL database (Prisma, plus the `pg_trgm` extension for fuzzy
deduplication). It sits in private isolated subnets with no NAT, and Lambdas connect to it
with RDS IAM authentication.

The whole project has a budget of about $25/month. The database is the largest likely
fixed cost, and the AgentCore and Bedrock spend for the orchestrator and specialist agents
also has to fit.

Expected load is low and bursty: one daily ingest run (minutes), public demo visits, and
occasional MCP clients. The database will sit idle most of the day.

## Options

| | RDS PostgreSQL db.t4g.micro (single-AZ) | Aurora Serverless v2, scaling to 0 ACU |
| --- | --- | --- |
| Compute cost | ~$12/month, always on | $0 while paused; billed per ACU-second while active (~$0.12/ACU-hour, Aurora Standard, us-east-1; check current pricing) |
| Storage | 20 GB gp3, ~$2.30/month | Billed per GB used (~$0.10/GB-month) plus I/O |
| Typical month here | **~$14** | **~$3–8** (about 3 active hours/day at 0.5–1 ACU) |
| Worst case | ~$14 | ~$44+ if something keeps it awake all month at 0.5 ACU |
| First request after idle | Fast | **Up to ~15 s** while it resumes |
| Connections | ~80 max on 1 GB of RAM | Scales with ACU |

Prices are estimates from public pricing pages and must be checked against the AWS
pricing page and then against the first months of real bills.

## Decision

Use **Aurora Serverless v2 (PostgreSQL)** with **minimum capacity 0 ACU** (auto-pause
after 10 minutes idle) and **maximum 2 ACU**, single writer instance, no readers. Use the
newest Aurora PostgreSQL version that supports scaling to zero.

Guardrails that make this safe:

1. **Keep visitors off the database.** Event and venue pages are cached (Next.js cache
   plus CloudFront, see ADR-004) and revalidated after each ingest run, so most page
   views never wake the database. Public REST and MCP read endpoints get short
   cache headers and API Gateway throttling (ADR-009).
2. **No polling.** Health checks must not open a database connection.
3. **Handle the resume delay.** The Prisma `pg` driver adapter uses a 20-second connect
   timeout with retry. API Lambda timeouts stay under the HTTP API's 30-second limit.
   The ingest worker can simply wait, because SQS retries.
4. **Alarms.** A CloudWatch alarm on capacity (ACU-hours per day above a threshold)
   catches anything keeping the database awake, in addition to the AWS Budgets alert.
5. **Connection discipline.** One connection per Lambda instance and reserved
   concurrency on database-facing Lambdas. No RDS Proxy: its minimum charge would take
   most of the budget.

**When to switch to RDS db.t4g.micro instead:** if Aurora compute plus I/O costs more
than about $12/month for two months running, or if resume latency noticeably hurts the
public demo. Both run plain PostgreSQL behind Prisma, so switching is a data migration and
a CDK change, not an application change.

### Supporting details

- **Credentials:** RDS IAM auth from Lambdas. The `pg` pool supplies a fresh token as
  the password, and the token is signed locally with no network call. The master
  password lives in Secrets Manager and is used only for administration.
- **Migrations:** CI cannot reach the private database, so `prisma migrate deploy` runs
  in a small migration Lambda inside the VPC. CI invokes it after each deploy.
- **Admin access (added 2026-12-07):** the RDS Data API is on, so a person can run admin
  SQL (creating roles, one-off checks) over HTTPS as the master user with `aws rds-data`,
  without a bastion, NAT or VPN. It is authorized by IAM plus read access to the master
  secret and costs nothing while idle. Apps never use it; they connect with IAM auth.
- **Backups:** automated backups, 7-day retention. Deletion protection on.
- **Local development:** a Docker PostgreSQL container on the same major version, with `pg_trgm` enabled.

## Consequences

- Likely the cheapest option at this traffic level, and a good "scale to zero" story
  backed by real cost reports.
- Cost depends on traffic patterns, so the caching, throttling and alarm work above is
  required, not optional.
- The first uncached request after idle can take up to about 15 seconds. That is acceptable
  for MCP clients and the ingest worker, and rare for web visitors because pages are cached.

## Alternatives considered

- **RDS db.t4g.micro:** predictable, always fast, simple. Kept as the fallback with
  explicit switch criteria above.
- **Aurora DSQL:** serverless and PostgreSQL-compatible, but it lacks features this design
  relies on (extensions such as `pg_trgm`, full Prisma migration support).
- **Database outside AWS** (for example Neon): scales to zero well, but breaks the
  "all on AWS" constraint, and its traffic would leave the VPC.
- **DynamoDB:** cheapest at idle, but a poor fit for relational search, calendar queries and fuzzy deduplication.

## Note (2026-12-08): Paid plan

The AWS Free plan allows Aurora PostgreSQL only in _express configuration_, which starts on
Aurora's internet access gateway and which CDK 2.278 cannot create inside a VPC. To deploy this
decision as written (Serverless v2 in private isolated subnets), the account was upgraded to
the Paid plan. RDS for PostgreSQL `db.t4g.micro` remains the fallback, with the switch
criteria above.
