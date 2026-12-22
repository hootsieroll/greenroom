import type { Metadata } from "next";
import { Code, CodeBlock, PageIntro, Pill, Section } from "@/components/chrome";
import { API_URL } from "@/lib/api";

export const metadata: Metadata = {
  title: "Developers",
  description: "Greenroom's public REST API for Asheville live-music data.",
};

const ENDPOINTS = [
  {
    path: "GET /events",
    body: "Upcoming events, soonest first. Filters: from, to (ISO 8601), venue (slug), q (title or performer), limit (1–100, default 50). The response says whether it was truncated.",
    example: "/events?venue=the-orange-peel&limit=5",
  },
  {
    path: "GET /events/{id}",
    body: "One event, with performers, price, age limit and every source it was found in.",
    example: null,
  },
  { path: "GET /venues", body: "Every venue Greenroom covers.", example: "/venues" },
  { path: "GET /venues/{slug}", body: "One venue.", example: "/venues/the-grey-eagle" },
  { path: "GET /health", body: "The API is up. Does not touch the database.", example: "/health" },
];

export default function DevelopersPage() {
  return (
    <>
      <PageIntro eyebrow="Developers" title="Build on Greenroom">
        A read-only JSON API with open CORS: call it from a server, a script or straight from the
        browser. No key needed while it&apos;s in preview.
      </PageIntro>

      <Section title="REST API">
        <p className="mb-4 text-sm text-muted">
          Base URL: <Code>{API_URL}</Code>
        </p>
        <ul className="flex flex-col gap-4">
          {ENDPOINTS.map((e) => (
            <li key={e.path} className="rounded-lg border border-line bg-panel p-4">
              <h3 className="font-mono text-sm font-semibold">{e.path}</h3>
              <p className="mt-1 text-sm text-muted">{e.body}</p>
              {e.example && (
                <a
                  href={`${API_URL}${e.example}`}
                  className="mt-2 inline-block font-mono text-xs text-accent underline"
                >
                  Try {e.example}
                </a>
              )}
            </li>
          ))}
        </ul>
      </Section>

      <Section title="Examples">
        <div className="grid gap-4 lg:grid-cols-2">
          <div>
            <p className="mb-2 text-sm font-medium">curl</p>
            <CodeBlock>{`curl "${API_URL}/events?limit=3"`}</CodeBlock>
          </div>
          <div>
            <p className="mb-2 text-sm font-medium">JavaScript</p>
            <CodeBlock>{`const res = await fetch(
  "${API_URL}/events?q=bluegrass"
);
const { events } = await res.json();`}</CodeBlock>
          </div>
        </div>
      </Section>

      <Section title="Good to know">
        <ul className="max-w-2xl list-disc space-y-2 pl-5 text-sm leading-relaxed text-muted">
          <li>
            The database scales to zero. The first request after a quiet spell can take about 15
            seconds while it resumes; after that, responses are fast.
          </li>
          <li>Rate limited to 20 requests per second across all callers during the preview.</li>
          <li>Times are ISO 8601 with an offset; each event also carries its IANA time zone.</li>
          <li>Optional fields are left out rather than sent as null.</li>
          <li>Event types come from one zod contract, published as JSON Schema.</li>
        </ul>
      </Section>

      <Section title="MCP server" id="mcp">
        <div className="rounded-lg border border-dashed border-line p-5">
          <Pill tone="warn">planned</Pill>
          <p className="mt-3 max-w-2xl text-sm leading-relaxed text-muted">
            Not built yet. A public MCP server will expose the same data as tools (search events,
            get venue) so assistants like Claude can answer questions about Asheville shows with
            sourced answers. It will run on Lambda next to the REST API.
          </p>
        </div>
      </Section>
    </>
  );
}
