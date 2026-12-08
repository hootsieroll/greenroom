/** Lambda entry point: the `get_sources` Gateway tool (in the VPC, IAM auth to Aurora). */
import type { GetSourcesOutput } from "@greenroom/contracts";
import { createPrismaClient } from "../db.js";
import { getSources } from "../tools/get-sources.js";

const prisma = createPrismaClient();

export const handler = (event: unknown): Promise<GetSourcesOutput> => getSources(prisma, event);
