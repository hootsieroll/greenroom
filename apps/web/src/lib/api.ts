"use client";

import type { Event, Venue } from "@greenroom/contracts";
import { useEffect, useState } from "react";

export type { Event, Venue };

/** The public REST API (GreenroomApi). Set at build time; defaults to the live stage. */
export const API_URL = (
  process.env.NEXT_PUBLIC_API_URL ?? "https://wmhu5uho61.execute-api.us-east-1.amazonaws.com"
).replace(/\/$/, "");

export interface EventList {
  events: Event[];
  truncated: boolean;
}

export type ApiState<T> =
  | { status: "loading"; slow: boolean }
  | { status: "ok"; data: T; ms: number }
  | { status: "not_found" }
  | { status: "error"; message: string };

/**
 * After this long, say why: Aurora scales to zero and takes ~15 s to resume (ADR-003).
 * The wait is part of the architecture, so the UI explains it instead of hiding it.
 */
const SLOW_AFTER_MS = 2500;

/** Fetches `path` from the API in the browser. Pass null to skip. */
export function useApi<T>(path: string | null): ApiState<T> {
  // State is keyed by path, so a new path reads as "loading" without resetting state in the effect.
  const [entry, setEntry] = useState<{ path: string | null; state: ApiState<T> }>({
    path: null,
    state: { status: "loading", slow: false },
  });

  useEffect(() => {
    if (path === null) return;
    const controller = new AbortController();
    const started = performance.now();
    const settle = (state: ApiState<T>) => setEntry({ path, state });
    const slowTimer = setTimeout(
      () =>
        setEntry((e) => (e.path === path ? e : { path, state: { status: "loading", slow: true } })),
      SLOW_AFTER_MS,
    );

    fetch(`${API_URL}${path}`, { signal: controller.signal })
      .then(async (res) => {
        if (res.status === 404) return settle({ status: "not_found" });
        if (!res.ok) throw new Error(`API answered ${res.status}`);
        const data = (await res.json()) as T;
        settle({ status: "ok", data, ms: Math.round(performance.now() - started) });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        settle({ status: "error", message: err instanceof Error ? err.message : String(err) });
      })
      .finally(() => clearTimeout(slowTimer));

    return () => {
      controller.abort();
      clearTimeout(slowTimer);
    };
  }, [path]);

  return entry.path === path ? entry.state : { status: "loading", slow: false };
}
