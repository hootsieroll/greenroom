import type { Metadata } from "next";
import { ArchitectureDiagram } from "@/components/architecture";
import { PageIntro, Section } from "@/components/chrome";
import { LiveChecks } from "@/components/live-checks";
import { PLATFORM } from "@/lib/architecture";

export const metadata: Metadata = {
  title: "Architecture",
  description: "How Greenroom collects, moves, stores and serves live-music data on AWS.",
};

const COSTS = [
  ["Aurora Serverless v2 (paused)", "~$0.55"],
  ["API Lambda + HTTP API", "~$0"],
  ["Queue, worker and tool Lambdas", "~$0"],
  ["This site (S3 + CloudFront)", "~$0"],
  ["AI model (runs on the mini)", "$0"],
];

export default function ArchitecturePage() {
  return (
    <>
      <PageIntro eyebrow="Architecture" title="Collect, move, store, serve">
        An agent on a Mac mini reads venue sites once a day and submits typed event candidates
        through MCP tools. A queue and worker turn them into deduplicated events in a scale-to-zero
        database, served by a public API. Everything in AWS is serverless and defined in CDK, with
        no NAT gateway.
      </PageIntro>

      <Section>
        <ArchitectureDiagram />
      </Section>

      <Section title="Live checks" id="live">
        <p className="mb-4 max-w-2xl text-sm text-muted">
          These run now, from your browser against the deployed API: the Lambda on its own, then a
          database round trip that signs in with an IAM token.
        </p>
        <LiveChecks />
      </Section>

      <div className="mx-auto grid max-w-6xl gap-8 px-4 py-8 sm:px-6 md:grid-cols-2">
        <section>
          <h2 className="mb-4 text-xl font-semibold tracking-tight">Platform</h2>
          <ul className="list-disc space-y-2 pl-5 text-sm leading-relaxed text-muted">
            {PLATFORM.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </section>
        <section>
          <h2 className="mb-4 text-xl font-semibold tracking-tight">Idle cost per month</h2>
          <table className="w-full text-sm">
            <tbody className="divide-y divide-line">
              {COSTS.map(([item, cost]) => (
                <tr key={item}>
                  <td className="py-2 text-muted">{item}</td>
                  <td className="py-2 text-right font-mono">{cost}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-3 text-xs text-muted">
            us-east-1 list prices, December 2026. Active use adds roughly $0.06–0.12 per hour of
            database time. A $25/month budget alarm covers the whole account.
          </p>
        </section>
      </div>
    </>
  );
}
