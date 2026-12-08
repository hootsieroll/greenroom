import type { Event } from "@greenroom/contracts";

/** Dates and times are shown in the event's own time zone, never the visitor's. */
export function eventDay(e: Pick<Event, "startsAt" | "timezone">): string {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: e.timezone,
  }).format(new Date(e.startsAt));
}

export function eventTime(iso: string, timezone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: timezone,
  }).format(new Date(iso));
}

export function priceLabel(e: Pick<Event, "price">): string {
  const { isFree, min, max } = e.price;
  if (isFree) return "Free";
  const usd = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
  if (min !== undefined && max !== undefined && min !== max) return `${usd(min)}–${usd(max)}`;
  if (min !== undefined) return usd(min);
  if (max !== undefined) return usd(max);
  return "Price TBA";
}

export const AGE_LABEL: Record<Event["ageRestriction"], string> = {
  all_ages: "All ages",
  "18_plus": "18+",
  "21_plus": "21+",
  unknown: "",
};

export const SOURCE_LABEL: Record<Event["sources"][number]["type"], string> = {
  venue_site: "Venue site",
  social: "Public post",
  calendar: "Public calendar",
  flyer: "Flyer",
  submission: "Submission",
};
