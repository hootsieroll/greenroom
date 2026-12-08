"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useMemo, useState } from "react";
import { Code } from "@/components/chrome";
import { ApiStatus, EventRow, NO_EVENTS_YET } from "@/components/events";
import { type EventList, type Venue, useApi } from "@/lib/api";

const RANGES = [
  { id: "upcoming", label: "Upcoming", days: null },
  { id: "week", label: "Next 7 days", days: 7 },
  { id: "month", label: "Next 30 days", days: 30 },
] as const;
type RangeId = (typeof RANGES)[number]["id"];

/** Filters live in the URL, so a filtered view can be shared and the API call is visible. */
export function Explorer() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const venue = params.get("venue") ?? "";
  const q = params.get("q") ?? "";
  const range = (params.get("range") as RangeId | null) ?? "upcoming";
  const [draft, setDraft] = useState(q);
  // Fixed at load so the date window (and the API call) stays stable across renders.
  const [now] = useState(() => Date.now());

  const set = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    router.replace(`${pathname}?${next.toString()}`, { scroll: false });
  };

  const apiPath = useMemo(() => {
    const p = new URLSearchParams({ limit: "50" });
    if (venue) p.set("venue", venue);
    if (q) p.set("q", q);
    const days = RANGES.find((r) => r.id === range)?.days;
    if (days) p.set("to", new Date(now + days * 86_400_000).toISOString());
    return `/events?${p.toString()}`;
  }, [venue, q, range, now]);

  const venues = useApi<{ venues: Venue[] }>("/venues");
  const events = useApi<EventList>(apiPath);

  return (
    <div className="flex flex-col gap-4">
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          set("q", draft.trim());
        }}
      >
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Band or show name"
          aria-label="Search by band or show name"
          className="min-w-48 flex-1 rounded-lg border border-line bg-panel px-3 py-2 outline-none focus:border-accent"
        />
        <select
          value={venue}
          onChange={(e) => set("venue", e.target.value)}
          aria-label="Venue"
          className="rounded-lg border border-line bg-panel px-3 py-2"
        >
          <option value="">All venues</option>
          {venues.status === "ok" &&
            venues.data.venues.map((v) => (
              <option key={v.slug} value={v.slug}>
                {v.name}
              </option>
            ))}
        </select>
        <div
          className="flex rounded-lg border border-line bg-panel p-0.5"
          role="group"
          aria-label="Date range"
        >
          {RANGES.map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => set("range", r.id === "upcoming" ? "" : r.id)}
              aria-pressed={range === r.id}
              className={`rounded-md px-3 py-1.5 text-sm ${range === r.id ? "bg-accent-soft text-accent" : "text-muted hover:text-ink"}`}
            >
              {r.label}
            </button>
          ))}
        </div>
      </form>

      <p className="text-xs text-muted">
        API call: <Code>GET {apiPath}</Code>
        {events.status === "ok" && <span> · {events.ms} ms</span>}
      </p>

      <ApiStatus
        state={events}
        isEmpty={(d) => d.events.length === 0}
        empty={q || venue ? "No matching shows." : NO_EVENTS_YET}
      >
        {(d) => (
          <>
            <ul className="flex flex-col gap-2">
              {d.events.map((e) => (
                <EventRow key={e.id} event={e} />
              ))}
            </ul>
            {d.truncated && (
              <p className="text-sm text-muted">
                Showing the first 50. Narrow the dates or venue to see more.
              </p>
            )}
          </>
        )}
      </ApiStatus>
    </div>
  );
}
