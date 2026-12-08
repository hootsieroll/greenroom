import type { Metadata } from "next";
import { Suspense } from "react";
import { VenueDetail } from "./venue-detail";

export const metadata: Metadata = { title: "Venue", robots: { index: false, follow: true } };

export default function VenuePage() {
  return (
    <div className="mx-auto max-w-3xl px-4 py-14 sm:px-6">
      <Suspense>
        <VenueDetail />
      </Suspense>
    </div>
  );
}
