import { PrismaClient } from "@greenroom/db/client";
import { PrismaPg } from "@prisma/adapter-pg";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { PrismaService } from "../src/prisma.service.js";
import { DatabaseUnavailableError, WakingPool } from "../src/waking-pool.js";

/** The error the live API hit: the operating system gave up on the TCP connection. */
const etimedout = () =>
  Object.assign(new Error("connect ETIMEDOUT 10.40.0.1:5432"), { code: "ETIMEDOUT" });

/** Makes the plain pool underneath fail `failures` times, then hand out a client. */
function database(failures: number, error: () => Error = etimedout) {
  const client = {
    query: vi.fn(() => Promise.resolve({ rows: [], fields: [] })),
    release: vi.fn(),
  };
  let attempts = 0;
  const connect = vi.spyOn(pg.Pool.prototype, "connect").mockImplementation((() => {
    attempts += 1;
    return attempts <= failures ? Promise.reject(error()) : Promise.resolve(client);
  }) as never);
  return { client, connect };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("WakingPool", () => {
  it("keeps trying until the database is awake", async () => {
    const { client, connect } = database(3);
    const connected = new WakingPool().connect();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await connected).toBe(client);
    expect(connect).toHaveBeenCalledTimes(4);
  });

  it("also retries for callers that pass a callback, as pool.query() does", async () => {
    const { client } = database(1);
    const callback = vi.fn();
    new WakingPool().connect(callback);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(callback).toHaveBeenCalledExactlyOnceWith(undefined, client, expect.any(Function));
  });

  it("gives up in time for API Gateway's 30 s limit, keeping the cause", async () => {
    database(Infinity);
    const started = Date.now();
    const failed = new WakingPool().connect().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await failed;
    expect(error).toBeInstanceOf(DatabaseUnavailableError);
    expect((error as Error).cause).toMatchObject({ code: "ETIMEDOUT" });
    expect(Date.now() - started).toBeLessThanOrEqual(30_000);
  });

  it("does not retry what waiting cannot fix, such as a refused login", async () => {
    const refused = Object.assign(new Error("password authentication failed"), { code: "28P01" });
    const { connect } = database(Infinity, () => refused);
    await expect(new WakingPool().connect()).rejects.toBe(refused);
    expect(connect).toHaveBeenCalledTimes(1);
  });
});

describe("GET /venues while the database is still asleep", () => {
  it("answers 503 with Retry-After, not 500", async () => {
    vi.useRealTimers();
    vi.stubEnv("DATABASE_URL", "postgresql://nobody@127.0.0.1:1/none");
    const app = await createApp();
    // The error travels through Prisma, so use a real client over a pool that never connects.
    vi.spyOn(WakingPool.prototype, "connect").mockImplementation(((callback?: unknown) => {
      const error = new DatabaseUnavailableError("asleep");
      if (typeof callback !== "function") return Promise.reject(error);
      (callback as (e: Error) => void)(error);
    }) as never);
    const asleep = new PrismaClient({ adapter: new PrismaPg(new WakingPool()) });
    vi.spyOn(app.get(PrismaService).venue, "findMany").mockImplementation(
      asleep.venue.findMany.bind(asleep.venue) as never,
    );
    await app.listen(0);
    const { port } = app.getHttpServer().address() as AddressInfo;

    const response = await fetch(`http://127.0.0.1:${port}/venues`);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
    expect(response.headers.get("access-control-allow-origin")).toBe("*"); // readable in a browser
    expect(await response.json()).toMatchObject({ statusCode: 503 });
    await app.close();
    vi.unstubAllEnvs();
  });
});
