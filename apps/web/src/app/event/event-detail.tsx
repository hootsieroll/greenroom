"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Code, Pill } from "@/components/chrome";
import { ApiStatus } from "@/components/events";
import { type Event, useApi } from "@/lib/api";
import { AGE_LABEL, SOURCE_LABEL, eventDay, eventTime, priceLabel } from "@/lib/format";

export function EventDetail() {
  const id = useSearchParams().get("id");
  const state = useApi<Event>(id ? `/events/${encodeURIComponent(id)}` : null);
  if (!id) return <p className="text-muted">No event selected.</p>;

  return (
    <ApiStatus state={state} isEmpty={() => false} empty={null}>
      {(e) => (
        <article>
          <Link href="/explore/" className="text-sm text-muted hover:text-ink">
            ← Explore
          </Link>
          <p className="mt-6 font-mono text-sm text-accent">
            {eventDay(e)} · {eventTime(e.startsAt, e.timezone)}
            {e.doorsAt && ` · doors ${eventTime(e.doorsAt, e.timezone)}`}
          </p>
          <h1 className="mt-2 text-3xl font-semibold tracking-tight">{e.title}</h1>
          <p className="mt-1 text-lg text-muted">
            <Link className="hover:text-ink hover:underline" href={`/venue/?slug=${e.venue.slug}`}>
              {e.venue.name}
            </Link>
            , {e.venue.address.city}
          </p>
          <div className="mt-4 flex flex-wrap gap-1.5">
            {e.status !== "scheduled" && <Pill tone="warn">{e.status.replace("_", " ")}</Pill>}
            <Pill tone={e.price.isFree ? "accent" : "plain"}>{priceLabel(e)}</Pill>
            {AGE_LABEL[e.ageRestriction] && <Pill>{AGE_LABEL[e.ageRestriction]}</Pill>}
            {e.genres?.map((g) => (
              <Pill key={g}>{g}</Pill>
            ))}
          </div>
          {e.price.notes && <p className="mt-2 text-sm text-muted">{e.price.notes}</p>}

          {e.performers.length > 0 && (
            <section className="mt-8">
              <h2 className="font-semibold">On the bill</h2>
              <ul className="mt-2 text-muted">
                {e.performers.map((p) => (
                  <li key={p.name}>
                    {p.name}{" "}
                    {p.role === "headliner" && (
                      <span className="text-xs text-accent">headliner</span>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {e.description && (
            <p className="mt-8 leading-relaxed whitespace-pre-line">{e.description}</p>
          )}

          <div className="mt-8 flex flex-wrap gap-3">
            {e.ticketUrl && (
              <a
                href={e.ticketUrl}
                className="rounded-lg bg-accent px-4 py-2 font-medium text-bg hover:opacity-90"
              >
                Tickets
              </a>
            )}
          </div>

          <section className="mt-10 rounded-lg border border-line bg-panel p-5">
            <h2 className="font-semibold">Where this came from</h2>
            <p className="mt-1 text-sm text-muted">
              Every source this event was found in, after deduplication. Greenroom always links
              back.
            </p>
            <ul className="mt-3 space-y-1 text-sm">
              {e.sources.map((s) => (
                <li key={s.url} className="flex gap-2">
                  <Pill>{SOURCE_LABEL[s.type]}</Pill>
                  <a href={s.url} className="truncate underline hover:text-accent">
                    {s.url}
                  </a>
                </li>
              ))}
            </ul>
            <p className="mt-4 text-xs text-muted">
              API: <Code>GET /events/{e.id}</Code> · updated{" "}
              {new Date(e.updatedAt).toLocaleString("en-US")}
            </p>
          </section>
        </article>
      )}
    </ApiStatus>
  );
}
