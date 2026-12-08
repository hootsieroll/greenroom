"use client";

import { useState } from "react";
import { ApiStatus } from "@/components/events";
import { type EventList, type Venue, useApi } from "@/lib/api";
import { eventDay, eventTime } from "@/lib/format";

export function EmbedPreview() {
  const venues = useApi<{ venues: Venue[] }>("/venues");
  const [slug, setSlug] = useState("the-grey-eagle");
  const events = useApi<EventList>(`/events?venue=${encodeURIComponent(slug)}&limit=4`);
  const name =
    venues.status === "ok" ? venues.data.venues.find((v) => v.slug === slug)?.name : undefined;

  return (
    <div className="grid gap-6 md:grid-cols-[1fr_22rem]">
      <div>
        <label className="text-sm font-medium" htmlFor="embed-venue">
          Venue
        </label>
        <select
          id="embed-venue"
          value={slug}
          onChange={(e) => setSlug(e.target.value)}
          className="mt-1 block w-full max-w-sm rounded-lg border border-line bg-panel px-3 py-2"
        >
          {venues.status === "ok" ? (
            venues.data.venues.map((v) => (
              <option key={v.slug} value={v.slug}>
                {v.name}
              </option>
            ))
          ) : (
            <option value={slug}>{slug}</option>
          )}
        </select>
        <p className="mt-4 text-xs text-muted">
          Source: <span className="font-mono">GET /events?venue={slug}&amp;limit=4</span>
        </p>
      </div>

      <div className="rounded-xl border border-line bg-panel p-4 shadow-sm">
        <p className="text-xs uppercase tracking-widest text-accent">Next up</p>
        <p className="mt-1 font-semibold">{name ?? slug}</p>
        <div className="mt-3">
          <ApiStatus
            state={events}
            isEmpty={(d) => d.events.length === 0}
            empty="No shows collected yet for this venue."
          >
            {(d) => (
              <ul className="divide-y divide-line text-sm">
                {d.events.map((e) => (
                  <li key={e.id} className="py-2">
                    <div className="font-medium">{e.title}</div>
                    <div className="text-xs text-muted">
                      {eventDay(e)} · {eventTime(e.startsAt, e.timezone)}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </ApiStatus>
        </div>
        <p className="mt-3 text-[10px] text-muted">
          Data from Greenroom · links back to each source
        </p>
      </div>
    </div>
  );
}
