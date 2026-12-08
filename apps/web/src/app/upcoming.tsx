"use client";

import Link from "next/link";
import { ApiStatus, EventRow, NO_EVENTS_YET } from "@/components/events";
import { type EventList, useApi } from "@/lib/api";

export function UpcomingStrip() {
  const state = useApi<EventList>("/events?limit=5");
  return (
    <ApiStatus state={state} isEmpty={(d) => d.events.length === 0} empty={NO_EVENTS_YET}>
      {(d) => (
        <>
          <ul className="flex flex-col gap-2">
            {d.events.map((e) => (
              <EventRow key={e.id} event={e} />
            ))}
          </ul>
          <Link href="/explore/" className="mt-3 inline-block text-sm underline">
            All upcoming shows
          </Link>
        </>
      )}
    </ApiStatus>
  );
}
