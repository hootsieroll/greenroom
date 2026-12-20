/**
 * A `pg` pool that waits for Aurora to wake up.
 *
 * Aurora pauses after 10 idle minutes and takes about 15 s to resume, or 30 s and more once it
 * has been paused for over a day. Until then connection attempts go unanswered, and the
 * operating system gives up on one after about 15 s (`ETIMEDOUT`), whatever `pg`'s own
 * timeout says. So one long attempt fails just as the database becomes ready. Short attempts,
 * repeated, connect within seconds of it waking.
 *
 * Only connecting is retried, never a query, so nothing can run twice.
 */
import pg from "pg";

/** How long one attempt may take. Connecting to an awake Aurora takes well under a second. */
export const ATTEMPT_MS = 5_000;
/**
 * No new attempt starts later than this, so the last one ends by 23 s. API Gateway gives up at
 * 30 s, and the rest is for a cold start and the query itself.
 */
export const LAST_ATTEMPT_AFTER_MS = 18_000;
const PAUSE_MS = 500;

/** The database did not answer in time. It is most likely still waking: try again soon. */
export class DatabaseUnavailableError extends Error {
  override readonly name = "DatabaseUnavailableError";
}

const RETRYABLE_CODES = new Set([
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "57P03", // PostgreSQL: cannot_connect_now (starting up)
]);

function isRetryable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  // `pg` and `pg-pool` report their own timeouts without a code.
  return code ? RETRYABLE_CODES.has(code) : /timeout|terminated unexpectedly/i.test(error.message);
}

type ConnectCallback = (
  err: Error | undefined,
  client: pg.PoolClient | undefined,
  done: (release?: boolean | Error) => void,
) => void;

export class WakingPool extends pg.Pool {
  override connect(): Promise<pg.PoolClient>;
  override connect(callback: ConnectCallback): void;
  // `pool.query()` calls this with a callback; Prisma's transactions await the promise.
  override connect(callback?: ConnectCallback): Promise<pg.PoolClient> | void {
    const connected = this.connectPatiently();
    if (!callback) return connected;
    connected.then(
      (client) => callback(undefined, client, (release) => client.release(release)),
      (error: unknown) => callback(error as Error, undefined, () => undefined),
    );
  }

  private async connectPatiently(): Promise<pg.PoolClient> {
    const started = Date.now();
    for (;;) {
      try {
        return await super.connect();
      } catch (error) {
        if (!isRetryable(error)) throw error;
        if (Date.now() - started + PAUSE_MS > LAST_ATTEMPT_AFTER_MS) {
          throw new DatabaseUnavailableError("The database did not answer in time.", {
            cause: error,
          });
        }
        await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
      }
    }
  }
}
