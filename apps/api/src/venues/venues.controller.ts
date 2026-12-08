import type { Venue } from "@greenroom/contracts";
import { Controller, Get, Injectable, NotFoundException, Param } from "@nestjs/common";
import { toVenue } from "../mappers.js";
import { PrismaService } from "../prisma.service.js";
import { Slug } from "../query.js";

@Injectable()
export class VenuesService {
  constructor(private readonly prisma: PrismaService) {}

  async list(): Promise<Venue[]> {
    const rows = await this.prisma.venue.findMany({ orderBy: { name: "asc" } });
    return rows.map(toVenue);
  }

  async get(slug: string): Promise<Venue | null> {
    const row = await this.prisma.venue.findUnique({ where: { slug } });
    return row ? toVenue(row) : null;
  }
}

@Controller("venues")
export class VenuesController {
  constructor(private readonly venues: VenuesService) {}

  /** `GET /venues`: every venue, by name. A regional guide has dozens, not thousands. */
  @Get()
  async list(): Promise<{ venues: Venue[] }> {
    return { venues: await this.venues.list() };
  }

  @Get(":slug")
  async get(@Param("slug") slug: string): Promise<Venue> {
    const venue = Slug.safeParse(slug).success ? await this.venues.get(slug) : null;
    if (!venue) throw new NotFoundException(`No venue ${slug}.`);
    return venue;
  }
}
