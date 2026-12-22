import type { Metadata } from "next";
import { PageIntro, Section } from "@/components/chrome";
import { CoverageTable } from "./coverage-table";

export const metadata: Metadata = {
  title: "Coverage",
  description: "Which Asheville venues Greenroom reads, and how each one is collected.",
};

export default function CoveragePage() {
  return (
    <>
      <PageIntro eyebrow="Coverage" title="Venues we cover">
        Greenroom starts from each venue&apos;s own schedule page, the most direct source there is.
        Seven of these nine are read every day. The last column says how.
      </PageIntro>
      <Section>
        <CoverageTable />
      </Section>
      <Section title="How sources are chosen">
        <ul className="max-w-2xl list-disc space-y-2 pl-5 text-sm leading-relaxed text-muted">
          <li>
            Event data a venue already publishes (an events API, schema.org markup, an iCal feed) is
            preferred. An AI model reads the page only when there is none.
          </li>
          <li>
            Pages are fetched politely: robots.txt is respected, requests are spaced out and
            identify Greenroom.
          </li>
          <li>
            Sites that block automated visits are left out, not worked around.
          </li>
          <li>No logged-in scraping of social platforms, and no copying other listings sites.</li>
          <li>Every event links back to where it was found.</li>
        </ul>
      </Section>
    </>
  );
}
