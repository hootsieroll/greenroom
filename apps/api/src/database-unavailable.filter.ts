import { type ArgumentsHost, Catch, type ExceptionFilter, HttpStatus } from "@nestjs/common";
import type { ServerResponse } from "node:http";
import { DatabaseUnavailableError } from "./waking-pool.js";

/** Answers 503 "try again" instead of 500 when the database is still waking up. */
@Catch(DatabaseUnavailableError)
export class DatabaseUnavailableFilter implements ExceptionFilter {
  catch(_error: DatabaseUnavailableError, host: ArgumentsHost): void {
    const statusCode = HttpStatus.SERVICE_UNAVAILABLE;
    const message = "The database is waking up. Try again in a few seconds.";
    host
      .switchToHttp()
      .getResponse<ServerResponse>() // Express's response is Node's own, with extras
      .writeHead(statusCode, { "Content-Type": "application/json", "Retry-After": "5" })
      .end(JSON.stringify({ statusCode, message }));
  }
}
