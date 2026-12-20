/** Lambda entry point: the `record_source_fetch` Gateway tool (in the VPC, IAM auth to Aurora). */
import type { RecordSourceFetchOutput } from "@greenroom/contracts";
import { createPrismaClient } from "../db.js";
import { recordSourceFetch } from "../tools/record-source-fetch.js";

const prisma = createPrismaClient();

export const handler = (event: unknown): Promise<RecordSourceFetchOutput> =>
  recordSourceFetch(prisma, event);
