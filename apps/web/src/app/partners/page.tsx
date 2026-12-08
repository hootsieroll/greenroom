import type { Metadata } from "next";
import { PageIntro, Section } from "@/components/chrome";
import { EmbedPreview } from "./embed-preview";

export const metadata: Metadata = {
  title: "Partners",
  description: "Use Greenroom's data to power a listings site, newsletter or venue widget.",
};

const OFFERS = [
  {
    title: "Listings sites and calendars",
    body: "Pull clean events into your own site and spend your time on curation, writing and community instead of data entry.",
  },
  {
    title: "Newsletters and media",
    body: "Build a weekly roundup from a query, with ticket links and sources already attached.",
  },
  {
    title: "Venues",
    body: "Check how your shows appear, and get a feed back you can drop on any page.",
  },
];

export default function PartnersPage() {
  return (
    <>
      <PageIntro eyebrow="Partners" title="The data layer under your listings">
        Greenroom does the tedious part, finding and cleaning up show information, so the people who
        know the scene can do the rest. It isn&apos;t trying to be the place people browse.
      </PageIntro>

      <Section>
        <ul className="grid gap-4 md:grid-cols-3">
          {OFFERS.map((o) => (
            <li key={o.title} className="rounded-lg border border-line bg-panel p-5">
              <h3 className="font-semibold">{o.title}</h3>
              <p className="mt-2 text-sm leading-relaxed text-muted">{o.body}</p>
            </li>
          ))}
        </ul>
      </Section>

      <Section title="What an embed could look like">
        <p className="mb-4 max-w-2xl text-sm text-muted">
          A small widget built only from the public API, with live data. Pick a venue to see it
          change.
        </p>
        <EmbedPreview />
      </Section>

      <Section title="Talk to us">
        <p className="max-w-2xl text-sm leading-relaxed text-muted">
          Greenroom is an early, personal project. If you run a listings site, newsletter or venue
          in the Asheville area and this would help, open an issue on GitHub and say hello.
        </p>
      </Section>
    </>
  );
}
