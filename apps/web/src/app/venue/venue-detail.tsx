"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ApiStatus, EventRow } from "@/components/events";
import { type EventList, type Venue, useApi } from "@/lib/api";

export function VenueDetail() {
  const slug = useSearchParams().get("slug");
  const venue = useApi<Venue>(slug ? `/venues/${encodeURIComponent(slug)}` : null);
  const events = useApi<EventList>(
    slug ? `/events?venue=${encodeURIComponent(slug)}&limit=20` : null,
  );
  if (!slug) return <p className="text-muted">No venue selected.</p>;

  return (
    <ApiStatus state={venue} isEmpty={() => false} empty={null}>
      {(v) => (
        <article>
          <Link href="/coverage/" className="text-sm text-muted hover:text-ink">
            ← Coverage
          </Link>
          <h1 className="mt-6 text-3xl font-semibold tracking-tight">{v.name}</h1>
          <p className="mt-1 text-muted">
            {[
              v.address.street,
              v.address.city,
              `${v.address.region} ${v.address.postalCode ?? ""}`.trim(),
            ]
              .filter(Boolean)
              .join(", ")}
          </p>
          {v.websiteUrl && (
            <a
              href={v.websiteUrl}
              className="mt-2 inline-block text-sm underline hover:text-accent"
            >
              {v.websiteUrl.replace(/^https?:\/\//, "").replace(/\/$/, "")}
            </a>
          )}
          <h2 className="mt-10 mb-3 font-semibold">Upcoming</h2>
          <ApiStatus
            state={events}
            isEmpty={(d) => d.events.length === 0}
            empty="No upcoming shows collected yet for this venue."
          >
            {(d) => (
              <ul className="flex flex-col gap-2">
                {d.events.map((e) => (
                  <EventRow key={e.id} event={e} />
                ))}
              </ul>
            )}
          </ApiStatus>
        </article>
      )}
    </ApiStatus>
  );
}
