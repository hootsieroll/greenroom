import type { Metadata } from "next";
import { Suspense } from "react";
import { PageIntro, Section } from "@/components/chrome";
import { Explorer } from "./explorer";

// A demo of the data, not a listings site: kept out of search results (ADR-004).
export const metadata: Metadata = {
  title: "Explore",
  robots: { index: false, follow: true },
};

export default function ExplorePage() {
  return (
    <>
      <PageIntro eyebrow="Live demo" title="Explore the data">
        Everything here comes straight from the public API, as any app would see it. Filter by
        venue, date or name; open an event to see every source it was found in.
      </PageIntro>
      <Section>
        <Suspense>
          <Explorer />
        </Suspense>
      </Section>
    </>
  );
}
