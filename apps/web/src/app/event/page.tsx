import type { Metadata } from "next";
import { Suspense } from "react";
import { EventDetail } from "./event-detail";

export const metadata: Metadata = { title: "Event", robots: { index: false, follow: true } };

export default function EventPage() {
  return (
    <div className="mx-auto max-w-3xl px-4 py-14 sm:px-6">
      <Suspense>
        <EventDetail />
      </Suspense>
    </div>
  );
}
