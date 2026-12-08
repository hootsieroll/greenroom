"use client";

import { useEffect, useState } from "react";
import { API_URL } from "@/lib/api";

type Check = { label: string; path: string; note: string };
type Result =
  | { status: "pending" }
  | { status: "ok"; ms: number; detail: string }
  | { status: "fail"; detail: string };

const CHECKS: Check[] = [
  { label: "API Lambda", path: "/health", note: "Answers without touching the database." },
  {
    label: "Database via IAM auth",
    path: "/venues",
    note: "Wakes Aurora if paused, signs in with an IAM token.",
  },
  {
    label: "Event query",
    path: "/events?limit=1",
    note: "Joins events, venues, performers and sources.",
  },
];

function describe(path: string, body: unknown): string {
  if (path === "/health") return "ok";
  if (path === "/venues" && body && typeof body === "object" && "venues" in body)
    return `${(body as { venues: unknown[] }).venues.length} venues`;
  if (path.startsWith("/events") && body && typeof body === "object" && "events" in body) {
    const { events, truncated } = body as { events: unknown[]; truncated: boolean };
    return events.length === 0
      ? "no events yet"
      : truncated
        ? "events found"
        : `${events.length} event`;
  }
  return "ok";
}

/** Calls the real API from this browser and shows what answered and how fast. */
export function LiveChecks() {
  const [results, setResults] = useState<Result[]>(CHECKS.map(() => ({ status: "pending" })));
  const [run, setRun] = useState(0);

  useEffect(() => {
    let cancelled = false;
    // One after another: the first database call may wake Aurora, and the timings show it.
    (async () => {
      for (const [i, check] of CHECKS.entries()) {
        const started = performance.now();
        let result: Result;
        try {
          const res = await fetch(`${API_URL}${check.path}`, { cache: "no-store" });
          const body: unknown = await res.json();
          result = res.ok
            ? {
                status: "ok",
                ms: Math.round(performance.now() - started),
                detail: describe(check.path, body),
              }
            : { status: "fail", detail: `HTTP ${res.status}` };
        } catch (err) {
          result = { status: "fail", detail: err instanceof Error ? err.message : "failed" };
        }
        if (cancelled) return;
        setResults((prev) => prev.map((r, j) => (j === i ? result : r)));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [run]);

  return (
    <div className="rounded-lg border border-line bg-panel">
      <ul className="divide-y divide-line">
        {CHECKS.map((c, i) => {
          const r = results[i]!;
          return (
            <li
              key={c.path}
              className="grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-0.5 p-4 sm:grid-cols-[14rem_1fr_auto]"
            >
              <div className="font-medium">{c.label}</div>
              <div className="order-3 col-span-2 text-sm text-muted sm:order-none sm:col-span-1">
                <span className="font-mono text-xs">GET {c.path}</span> · {c.note}
              </div>
              <div className="text-right font-mono text-sm">
                {r.status === "pending" && <span className="animate-pulse text-muted">…</span>}
                {r.status === "ok" && (
                  <span
                    className={r.ms > 3000 ? "text-warn" : "text-accent"}
                    title={r.ms > 3000 ? "Database was waking up" : undefined}
                  >
                    {r.ms} ms · {r.detail}
                  </span>
                )}
                {r.status === "fail" && <span className="text-warn">{r.detail}</span>}
              </div>
            </li>
          );
        })}
      </ul>
      <div className="flex items-center justify-between border-t border-line px-4 py-3 text-xs text-muted">
        <span>
          Calls go from your browser to{" "}
          <span className="font-mono">{API_URL.replace("https://", "")}</span>. A slow database call
          means Aurora was asleep.
        </span>
        <button
          type="button"
          onClick={() => {
            setResults(CHECKS.map(() => ({ status: "pending" })));
            setRun((n) => n + 1);
          }}
          className="rounded border border-line px-2 py-1 hover:border-accent"
        >
          Run again
        </button>
      </div>
    </div>
  );
}
