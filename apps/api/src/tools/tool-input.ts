/**
 * Shared by the AgentCore Gateway tool Lambdas (ADR-001). The Gateway passes the tool's
 * arguments as the Lambda event and returns whatever the handler returns as the tool
 * result. A thrown error becomes an MCP tool error; the Gateway runs at exception level
 * DEBUG (infra/lib/ingest-stack.ts), so the message below reaches the agent.
 */
import type { ToolName } from "@greenroom/contracts";
import * as z from "zod";

/** Input that does not match the contract. The agent should fix the call, not retry it. */
export class ToolInputError extends Error {
  override readonly name = "ToolInputError";
}

/** Parses `input` with the contract schema, or throws a `ToolInputError` listing every problem. */
export function parseToolInput<T>(tool: ToolName, schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input ?? {});
  if (result.success) return result.data;
  const problems = result.error.issues.map((i) => `${i.path.join(".") || "(input)"}: ${i.message}`);
  throw new ToolInputError(`Invalid input for ${tool}: ${problems.join("; ")}`);
}

const Uuid = z.uuid();

/** Greenroom ids are UUIDs; anything else cannot match a row (and would make PostgreSQL throw). */
export const isUuid = (value: string): boolean => Uuid.safeParse(value).success;
