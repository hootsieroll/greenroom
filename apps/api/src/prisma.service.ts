import { PrismaClient } from "@greenroom/db/client";
import { Injectable, type OnModuleDestroy } from "@nestjs/common";
import { prismaAdapter } from "./db.js";

export { poolConfig } from "./db.js";

/** The Prisma client as a Nest provider. It connects lazily, on the first query. */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  constructor() {
    super({ adapter: prismaAdapter() });
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
