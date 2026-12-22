"use client";

import Link from "next/link";
import { Pill } from "@/components/chrome";
import { ApiStatus } from "@/components/events";
import { type Venue, useApi } from "@/lib/api";

/**
 * How the agent reads each venue's calendar (the `method` in its run report). Update it when a
 * venue changes; agents/ingest/README.md has the same list.
 */
const METHOD: Record<string, { label: string; tone: "plain" | "accent" | "warn" }> = {
  "asheville-music-hall": { label: "Calendar page", tone: "accent" },
  "asheville-yards-amphitheater": { label: "schema.org markup", tone: "accent" },
  "harrahs-cherokee-center-asheville": { label: "Local AI model", tone: "accent" },
  "highland-brewing": { label: "Events API", tone: "accent" },
  "jack-of-the-wood": { label: "iCal feed", tone: "accent" },
  "the-grey-eagle": { label: "Calendar page", tone: "accent" },
  "the-orange-peel": { label: "Calendar page", tone: "accent" },
};
const DEFAULT_METHOD = { label: "Not read yet", tone: "warn" } as const;

export function CoverageTable() {
  const state = useApi<{ venues: Venue[] }>("/venues");
  return (
    <ApiStatus state={state} isEmpty={(d) => d.venues.length === 0} empty="No venues yet.">
      {(d) => (
        <div className="overflow-x-auto rounded-lg border border-line">
          <table className="w-full text-sm">
            <thead className="bg-panel text-left text-xs uppercase tracking-wider text-muted">
              <tr>
                <th className="px-4 py-3 font-medium">Venue</th>
                <th className="px-4 py-3 font-medium">City</th>
                <th className="px-4 py-3 font-medium">Website</th>
                <th className="px-4 py-3 font-medium">How it&apos;s read</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {d.venues.map((v) => {
                const m = METHOD[v.slug] ?? DEFAULT_METHOD;
                return (
                  <tr key={v.slug}>
                    <td className="px-4 py-3">
                      <Link className="font-medium hover:underline" href={`/venue/?slug=${v.slug}`}>
                        {v.name}
                      </Link>
                    </td>
                    <td className="px-4 py-3 text-muted">{v.address.city}</td>
                    <td className="px-4 py-3">
                      {v.websiteUrl && (
                        <a className="text-muted underline hover:text-accent" href={v.websiteUrl}>
                          {v.websiteUrl.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "")}
                        </a>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <Pill tone={m.tone}>{m.label}</Pill>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </ApiStatus>
  );
}
