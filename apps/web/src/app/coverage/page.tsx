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
      <PageIntro eyebrow="Coverage" title="Venues we read">
        Greenroom starts from each venue&apos;s own schedule page, the most direct source there is.
        Venues come from the live API below; the collection method is how the agent reaches each
        site.
      </PageIntro>
      <Section>
        <CoverageTable />
      </Section>
      <Section title="How sources are chosen">
        <ul className="max-w-2xl list-disc space-y-2 pl-5 text-sm leading-relaxed text-muted">
          <li>
            A venue&apos;s structured feed (iCal, JSON-LD, ticketing API) is preferred to reading
            its HTML.
          </li>
          <li>
            Pages are fetched politely: robots.txt is respected, requests are spaced out and
            identify Greenroom.
          </li>
          <li>
            Sites that block scripted requests are read in a managed browser (AgentCore Browser),
            not worked around.
          </li>
          <li>No logged-in scraping of social platforms, and no copying other listings sites.</li>
          <li>Every event links back to where it was found.</li>
        </ul>
      </Section>
    </>
  );
}
