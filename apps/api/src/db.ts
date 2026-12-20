/**
 * Prisma setup shared by every Lambda entry point (the Nest REST app, the MCP tool
 * Lambdas and the ingest worker). No Nest imports here, so the small entry points stay small.
 */
import { Signer } from "@aws-sdk/rds-signer";
import { PrismaClient } from "@greenroom/db/client";
import { PrismaPg } from "@prisma/adapter-pg";
import type { PoolConfig } from "pg";
import { ATTEMPT_MS, WakingPool } from "./waking-pool.js";

/**
 * Connection settings for the `pg` pool under Prisma.
 *
 * - Local development: `DATABASE_URL` (Docker PostgreSQL, password auth).
 * - Lambda: `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` and RDS IAM auth (ADR-003). The
 *   password is a 15-minute IAM token, signed locally with the function's role (no network
 *   call), and asked for again on every new connection, so it never goes stale.
 *
 * Aurora can be paused (0 ACU). `WakingPool` keeps trying short connections until it resumes.
 */
export function poolConfig(env: NodeJS.ProcessEnv = process.env): PoolConfig {
  if (env.DATABASE_URL) {
    return { connectionString: env.DATABASE_URL, max: 2 };
  }
  const host = required(env, "DB_HOST");
  const port = Number(env.DB_PORT ?? "5432");
  const user = required(env, "DB_USER");
  const signer = new Signer({ hostname: host, port, username: user, region: env.AWS_REGION });
  return {
    host,
    port,
    user,
    database: required(env, "DB_NAME"),
    password: () => signer.getAuthToken(),
    // IAM auth requires TLS. The Lambda runtime's CA bundle (NODE_EXTRA_CA_CERTS) holds
    // the RDS certificate authorities, so the server certificate is fully verified.
    ssl: { rejectUnauthorized: true },
    // One Lambda instance serves one request at a time: one connection is enough.
    max: 1,
    connectionTimeoutMillis: ATTEMPT_MS,
    idleTimeoutMillis: 60_000,
  };
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Missing environment variable ${name}.`);
  return value;
}

/** The Prisma driver adapter over `poolConfig(env)`. Disconnecting Prisma closes the pool. */
export function prismaAdapter(env: NodeJS.ProcessEnv = process.env): PrismaPg {
  const config = poolConfig(env);
  // A local database is either there or not: say so at once instead of waiting for it.
  if (env.DATABASE_URL) return new PrismaPg(config);
  return new PrismaPg(new WakingPool(config), { disposeExternalPool: true });
}

/** A Prisma client over `prismaAdapter(env)`. It connects lazily, on the first query. */
export function createPrismaClient(env: NodeJS.ProcessEnv = process.env): PrismaClient {
  return new PrismaClient({ adapter: prismaAdapter(env) });
}
