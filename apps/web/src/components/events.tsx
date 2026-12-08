"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { type ApiState, type Event } from "@/lib/api";
import { AGE_LABEL, eventDay, eventTime, priceLabel } from "@/lib/format";
import { Pill } from "./chrome";

/** Loading, slow (Aurora resuming), error and empty states, shared by every live view. */
export function ApiStatus<T>({
  state,
  empty,
  isEmpty,
  children,
}: {
  state: ApiState<T>;
  empty: ReactNode;
  isEmpty: (data: T) => boolean;
  children: (data: T) => ReactNode;
}) {
  if (state.status === "loading") {
    return (
      <div
        className="rounded-lg border border-dashed border-line p-6 text-sm text-muted"
        role="status"
      >
        <span className="mr-2 inline-block size-2 animate-pulse rounded-full bg-accent" />
        {state.slow ? (
          <>
            Waking the database. Aurora Serverless scales to zero when idle and takes about 15
            seconds to resume, so the first request after a quiet spell is slow. That is the trade
            for a database that costs nothing while nobody is using it.
          </>
        ) : (
          "Loading live data…"
        )}
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div className="rounded-lg border border-warn/40 p-6 text-sm text-warn" role="alert">
        Couldn&apos;t reach the API ({state.message}). Try again in a moment.
      </div>
    );
  }
  if (state.status === "not_found") {
    return <div className="rounded-lg border border-line p-6 text-sm text-muted">Not found.</div>;
  }
  if (isEmpty(state.data)) {
    return (
      <div className="rounded-lg border border-dashed border-line p-6 text-sm text-muted">
        {empty}
      </div>
    );
  }
  return <>{children(state.data)}</>;
}

export function EventRow({ event }: { event: Event }) {
  const age = AGE_LABEL[event.ageRestriction];
  return (
    <li>
      <Link
        href={`/event/?id=${encodeURIComponent(event.id)}`}
        className="grid grid-cols-[5.5rem_1fr] gap-4 rounded-lg border border-line bg-panel p-4 transition hover:border-accent/50 sm:grid-cols-[7rem_1fr_auto]"
      >
        <div className="font-mono text-sm">
          <div className="font-semibold">{eventDay(event)}</div>
          <div className="text-muted">{eventTime(event.startsAt, event.timezone)}</div>
        </div>
        <div className="min-w-0">
          <div className="truncate font-medium">{event.title}</div>
          <div className="truncate text-sm text-muted">
            {event.venue.name}
            {event.performers.length > 1 &&
              ` · with ${event.performers
                .filter((p) => p.role === "support")
                .map((p) => p.name)
                .join(", ")}`}
          </div>
        </div>
        <div className="col-span-2 flex flex-wrap items-start gap-1.5 sm:col-span-1 sm:justify-end">
          {event.status !== "scheduled" && (
            <Pill tone="warn">{event.status.replace("_", " ")}</Pill>
          )}
          <Pill tone={event.price.isFree ? "accent" : "plain"}>{priceLabel(event)}</Pill>
          {age && <Pill>{age}</Pill>}
        </div>
      </Link>
    </li>
  );
}

export const NO_EVENTS_YET = (
  <>
    No events yet. The ingest agent that collects listings from venue sites is being built right
    now; venues are already loaded (see{" "}
    <Link className="underline" href="/coverage/">
      Coverage
    </Link>
    ). This list fills in on its own after the first ingest run.
  </>
);
