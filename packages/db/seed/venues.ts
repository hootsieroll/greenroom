/**
 * Starter venues and sources for Asheville, NC (and Mills River, just south).
 *
 * Picked with the project owner and checked on 2026-12-07: each address against at least
 * two listings, each URL by requesting it. Sources are the public schedule pages the
 * ingest agent starts from. Highland Brewing and Sierra Nevada answer scripted requests
 * with 403 (bot protection), so their pages need AgentCore Browser rather than plain HTTP.
 */

export interface SeedVenue {
  slug: string;
  name: string;
  /** Other names listings use; stored normalized. */
  aliases?: string[];
  street: string;
  city: string;
  region: string;
  postalCode: string;
  websiteUrl: string;
  /** Public schedule pages, as `venue_site` sources. */
  schedulePages: { name: string; url: string }[];
}

export const TIMEZONE = "America/New_York";

export const VENUES: SeedVenue[] = [
  {
    slug: "the-orange-peel",
    name: "The Orange Peel",
    street: "101 Biltmore Ave",
    city: "Asheville",
    region: "NC",
    postalCode: "28801",
    websiteUrl: "https://theorangepeel.net/",
    schedulePages: [{ name: "The Orange Peel events", url: "https://theorangepeel.net/events/" }],
  },
  {
    slug: "the-grey-eagle",
    name: "The Grey Eagle",
    street: "185 Clingman Ave",
    city: "Asheville",
    region: "NC",
    postalCode: "28801",
    websiteUrl: "https://www.thegreyeagle.com/",
    schedulePages: [
      { name: "The Grey Eagle calendar", url: "https://www.thegreyeagle.com/calendar/" },
    ],
  },
  {
    slug: "harrahs-cherokee-center-asheville",
    name: "Harrah's Cherokee Center - Asheville",
    // U.S. Cellular Center is its former name; the complex includes the Thomas Wolfe Auditorium.
    aliases: ["Harrah's Cherokee Center", "U.S. Cellular Center", "Thomas Wolfe Auditorium"],
    street: "87 Haywood St",
    city: "Asheville",
    region: "NC",
    postalCode: "28801",
    websiteUrl: "https://www.harrahscherokeecenterasheville.com/",
    schedulePages: [
      {
        name: "Harrah's Cherokee Center events",
        url: "https://www.harrahscherokeecenterasheville.com/events-tickets/",
      },
    ],
  },
  {
    slug: "asheville-yards-amphitheater",
    name: "Asheville Yards Amphitheater",
    // Opened in 2020 as Rabbit Rabbit; renamed in January 2025.
    aliases: ["Asheville Yards", "Rabbit Rabbit"],
    street: "75 Coxe Ave",
    city: "Asheville",
    region: "NC",
    postalCode: "28801",
    websiteUrl: "https://www.ashevilleyards.com/",
    schedulePages: [
      { name: "Asheville Yards calendar", url: "https://www.ashevilleyards.com/calendar/" },
    ],
  },
  {
    slug: "asheville-music-hall",
    name: "Asheville Music Hall",
    street: "31 Patton Ave",
    city: "Asheville",
    region: "NC",
    postalCode: "28801",
    websiteUrl: "https://ashevillemusichall.com/",
    schedulePages: [
      { name: "Asheville Music Hall shows", url: "https://ashevillemusichall.com/all-shows/" },
    ],
  },
  {
    slug: "fleetwoods",
    name: "Fleetwood's",
    street: "496 Haywood Rd",
    city: "Asheville",
    region: "NC",
    postalCode: "28806",
    websiteUrl: "https://fleetwoodschapel.com/",
    schedulePages: [
      { name: "Fleetwood's calendar", url: "https://fleetwoodschapel.com/calendar-of-events/" },
    ],
  },
  {
    slug: "jack-of-the-wood",
    name: "Jack of the Wood",
    street: "95 Patton Ave",
    city: "Asheville",
    region: "NC",
    postalCode: "28801",
    websiteUrl: "https://jackofthewood.com/",
    schedulePages: [{ name: "Jack of the Wood events", url: "https://jackofthewood.com/events/" }],
  },
  {
    slug: "highland-brewing",
    name: "Highland Brewing Company",
    aliases: ["Highland Brewing"],
    street: "12 Old Charlotte Hwy, Suite 200",
    city: "Asheville",
    region: "NC",
    postalCode: "28803",
    websiteUrl: "https://highlandbrewing.com/",
    schedulePages: [
      {
        name: "Highland Brewing live music",
        url: "https://highlandbrewing.com/calendar/category/live-music/",
      },
    ],
  },
  {
    slug: "sierra-nevada-mills-river",
    name: "Sierra Nevada Brewing Co. Mills River",
    aliases: ["Sierra Nevada Brewing Co.", "Sierra Nevada Amphitheater"],
    street: "100 Sierra Nevada Way",
    city: "Mills River",
    region: "NC",
    postalCode: "28732",
    websiteUrl: "https://sierranevada.com/",
    schedulePages: [
      {
        name: "Sierra Nevada Mills River events",
        url: "https://sierranevada.com/events/mills-river",
      },
    ],
  },
];
