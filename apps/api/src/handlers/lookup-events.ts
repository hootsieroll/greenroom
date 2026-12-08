/** Lambda entry point: the `lookup_events` Gateway tool (in the VPC, IAM auth to Aurora). */
import type { LookupEventsOutput } from "@greenroom/contracts";
import { createPrismaClient } from "../db.js";
import { lookupEvents } from "../tools/lookup-events.js";

const prisma = createPrismaClient();

export const handler = (event: unknown): Promise<LookupEventsOutput> => lookupEvents(prisma, event);
