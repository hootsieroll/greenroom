import Link from "next/link";
import { Section } from "@/components/chrome";
import { UpcomingStrip } from "./upcoming";

const POSSIBLE = [
  {
    title: "Power a listings site",
    body: "A local calendar pulls Greenroom's feed instead of typing in every show, and spends its time on curation and community.",
    href: "/partners/",
  },
  {
    title: "Ask an AI assistant",
    body: "Planned: an MCP server, so any assistant can answer “what's on Friday in West Asheville under $20?” with real, sourced data.",
    href: "/developers/#mcp",
  },
  {
    title: "Build your own app",
    body: "A public, documented REST API with open CORS: a venue map, a bot or a calendar, straight from the browser.",
    href: "/developers/",
  },
];

export default function Home() {
  return (
    <>
      <section className="mx-auto max-w-6xl px-4 pt-16 pb-10 sm:px-6 sm:pt-24">
        <p className="font-mono text-xs uppercase tracking-widest text-accent">
          Asheville, NC · live-music data
        </p>
        <h1 className="mt-4 max-w-4xl text-4xl font-semibold tracking-tight sm:text-6xl">
          An AI agent reads venue sites. You get clean, deduplicated show listings.
        </h1>
        <p className="mt-6 max-w-2xl text-lg leading-relaxed text-muted">
          Greenroom collects gig listings from venues&apos; own websites, turns them into structured
          events, removes duplicates, and links every event back to its sources. It is a data layer:
          a public API that listings sites and apps can build on, with an MCP server for AI
          assistants planned.
        </p>
        <div className="mt-8 flex flex-wrap gap-3">
          <Link
            href="/architecture/"
            className="rounded-lg bg-accent px-4 py-2 font-medium text-bg hover:opacity-90"
          >
            See how it works
          </Link>
          <Link
            href="/explore/"
            className="rounded-lg border border-line px-4 py-2 font-medium hover:border-accent"
          >
            Explore the live data
          </Link>
        </div>
      </section>

      <Section title="Coming up">
        <UpcomingStrip />
      </Section>

      <Section title="What you can build on it">
        <ul className="grid gap-4 md:grid-cols-3">
          {POSSIBLE.map((p) => (
            <li key={p.title}>
              <Link
                href={p.href}
                className="block h-full rounded-lg border border-line bg-panel p-5 hover:border-accent/60"
              >
                <h3 className="font-semibold">{p.title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-muted">{p.body}</p>
              </Link>
            </li>
          ))}
        </ul>
      </Section>

      <Section title="Built on AWS">
        <div className="grid gap-4 rounded-lg border border-line bg-panel p-5 font-mono text-sm sm:grid-cols-4">
          {[
            ["Collect", "Python agent, daily on a Mac mini"],
            ["Move", "MCP tools on AgentCore Gateway → SQS"],
            ["Store", "Aurora Serverless v2, scales to zero"],
            ["Serve", "NestJS on Lambda, HTTP API"],
          ].map(([k, v], i) => (
            <div key={k}>
              <div className="text-xs uppercase tracking-widest text-accent">
                {String(i + 1).padStart(2, "0")} {k}
              </div>
              <div className="mt-1 text-muted">{v}</div>
            </div>
          ))}
        </div>
        <p className="mt-3 text-sm text-muted">
          No NAT gateway, no AWS servers left running, about a dollar a month while idle.{" "}
          <Link className="underline hover:text-ink" href="/architecture/">
            Take the tour
          </Link>
          .
        </p>
      </Section>
    </>
  );
}
