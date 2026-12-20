import "reflect-metadata";
import { Controller, Get, Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { DatabaseUnavailableFilter } from "./database-unavailable.filter.js";
import { EventsController } from "./events/events.controller.js";
import { EventsService } from "./events/events.service.js";
import { PrismaService } from "./prisma.service.js";
import { VenuesController, VenuesService } from "./venues/venues.controller.js";

@Controller("health")
export class HealthController {
  /** Liveness only: never touches the database, so it never wakes a paused Aurora. */
  @Get()
  health(): { status: "ok" } {
    return { status: "ok" };
  }
}

@Module({
  controllers: [HealthController, EventsController, VenuesController],
  providers: [PrismaService, EventsService, VenuesService],
})
export class AppModule {}

/** Builds the Nest app, shared by the Lambda handler and the local server. */
export async function createApp(): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: ["error", "warn", "log"],
  });
  app.disable("x-powered-by");
  // Public, read-only data: any site may read it from a browser.
  app.enableCors({ origin: "*", methods: ["GET", "HEAD"] });
  app.useGlobalFilters(new DatabaseUnavailableFilter());
  return app;
}
