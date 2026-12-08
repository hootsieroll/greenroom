import Link from "next/link";
import type { ReactNode } from "react";

const NAV = [
  { href: "/architecture/", label: "Architecture" },
  { href: "/explore/", label: "Explore" },
  { href: "/coverage/", label: "Coverage" },
  { href: "/developers/", label: "Developers" },
  { href: "/partners/", label: "Partners" },
];

export const REPO_URL = "https://github.com/hootsieroll/greenroom";

export function SiteHeader() {
  return (
    <header className="border-b border-line bg-bg/90 backdrop-blur supports-[backdrop-filter]:bg-bg/75 sticky top-0 z-20">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-8 gap-y-2 px-4 py-3 sm:px-6">
        <Link href="/" className="flex items-center gap-2 font-semibold tracking-tight">
          <span
            aria-hidden
            className="inline-block size-3 rounded-full bg-accent shadow-[0_0_12px_var(--accent)]"
          />
          Greenroom
        </Link>
        <nav className="-mx-2 flex flex-wrap text-sm text-muted">
          {NAV.map((n) => (
            <Link
              key={n.href}
              href={n.href}
              className="rounded px-2 py-1 hover:bg-accent-soft hover:text-ink"
            >
              {n.label}
            </Link>
          ))}
        </nav>
      </div>
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer className="mt-24 border-t border-line">
      <div className="mx-auto flex max-w-6xl flex-col gap-2 px-4 py-8 text-sm text-muted sm:flex-row sm:justify-between sm:px-6">
        <p>Greenroom is a portfolio project: an AI ingest pipeline and data layer on AWS.</p>
        <p>
          Event data links back to every source it came from.{" "}
          <a className="underline hover:text-ink" href={REPO_URL}>
            Source code
          </a>
        </p>
      </div>
    </footer>
  );
}

export function PageIntro({
  eyebrow,
  title,
  children,
}: {
  eyebrow: string;
  title: string;
  children?: ReactNode;
}) {
  return (
    <section className="mx-auto max-w-6xl px-4 pt-14 pb-8 sm:px-6">
      <p className="font-mono text-xs uppercase tracking-widest text-accent">{eyebrow}</p>
      <h1 className="mt-3 max-w-3xl text-3xl font-semibold tracking-tight sm:text-4xl">{title}</h1>
      {children && (
        <div className="mt-4 max-w-2xl text-lg leading-relaxed text-muted">{children}</div>
      )}
    </section>
  );
}

export function Section({
  title,
  children,
  id,
}: {
  title?: string;
  children: ReactNode;
  id?: string;
}) {
  return (
    <section id={id} className="mx-auto max-w-6xl px-4 py-8 sm:px-6">
      {title && <h2 className="mb-4 text-xl font-semibold tracking-tight">{title}</h2>}
      {children}
    </section>
  );
}

export function Pill({
  children,
  tone = "plain",
}: {
  children: ReactNode;
  tone?: "plain" | "accent" | "warn";
}) {
  const tones = {
    plain: "border-line text-muted",
    accent: "border-accent/40 bg-accent-soft text-accent",
    warn: "border-warn/40 text-warn",
  };
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${tones[tone]}`}
    >
      {children}
    </span>
  );
}

export function Code({ children }: { children: ReactNode }) {
  return (
    <code className="rounded bg-accent-soft px-1.5 py-0.5 font-mono text-[0.85em] text-ink">
      {children}
    </code>
  );
}

export function CodeBlock({ children }: { children: string }) {
  return (
    <pre className="overflow-x-auto rounded-lg border border-line bg-panel p-4 font-mono text-sm leading-relaxed">
      <code>{children}</code>
    </pre>
  );
}
