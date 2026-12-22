"use client";

import { useState } from "react";
import { NODES, type Node, STAGES, type Status } from "@/lib/architecture";
import { REPO_URL } from "./chrome";

const STATUS: Record<Status, { label: string; dot: string; text: string }> = {
  live: { label: "Live", dot: "bg-accent shadow-[0_0_8px_var(--accent)]", text: "text-accent" },
  building: { label: "Building", dot: "bg-warn", text: "text-warn" },
  planned: { label: "Planned", dot: "border border-muted", text: "text-muted" },
};

function StatusDot({ status }: { status: Status }) {
  return <span aria-hidden className={`inline-block size-2 rounded-full ${STATUS[status].dot}`} />;
}

/** The pipeline as clickable columns, with a detail panel for the selected part. */
export function ArchitectureDiagram() {
  const [selectedId, setSelectedId] = useState("db");
  const selected = NODES.find((n) => n.id === selectedId) ?? NODES[0]!;

  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_22rem]">
      <div>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {STAGES.map((stage, i) => (
            <div key={stage.id} className="relative">
              <div className="mb-2 flex items-center gap-2 font-mono text-xs uppercase tracking-widest text-muted">
                <span>{String(i + 1).padStart(2, "0")}</span>
                <span>{stage.label}</span>
                {i < STAGES.length - 1 && (
                  <span aria-hidden className="hidden xl:inline">
                    →
                  </span>
                )}
              </div>
              <ul className="flex flex-col gap-2">
                {NODES.filter((n) => n.stage === stage.id).map((n) => (
                  <li key={n.id}>
                    <NodeCard
                      node={n}
                      active={n.id === selected.id}
                      onSelect={() => setSelectedId(n.id)}
                    />
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        <Legend />
      </div>
      <Detail node={selected} />
    </div>
  );
}

function NodeCard({
  node,
  active,
  onSelect,
}: {
  node: Node;
  active: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={active}
      className={`w-full rounded-lg border p-3 text-left transition ${
        active ? "border-accent bg-accent-soft" : "border-line bg-panel hover:border-accent/50"
      } ${node.status === "planned" ? "border-dashed" : ""}`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">{node.title}</span>
        <StatusDot status={node.status} />
      </div>
      <div className="mt-0.5 text-xs text-muted">{node.subtitle}</div>
    </button>
  );
}

function Legend() {
  return (
    <div className="mt-4 flex flex-wrap gap-4 text-xs text-muted">
      {(Object.keys(STATUS) as Status[])
        .filter((s) => NODES.some((n) => n.status === s))
        .map((s) => (
          <span key={s} className="flex items-center gap-1.5">
            <StatusDot status={s} /> {STATUS[s].label}
          </span>
        ))}
      <span>Select a part to see how it works.</span>
    </div>
  );
}

function Detail({ node }: { node: Node }) {
  return (
    <aside
      className="h-fit rounded-lg border border-line bg-panel p-5 lg:sticky lg:top-20"
      aria-live="polite"
    >
      <div className={`flex items-center gap-2 text-xs font-medium ${STATUS[node.status].text}`}>
        <StatusDot status={node.status} /> {STATUS[node.status].label}
      </div>
      <h3 className="mt-2 text-lg font-semibold">{node.title}</h3>
      <p className="text-sm text-muted">{node.subtitle}</p>
      <p className="mt-3 text-sm leading-relaxed">{node.summary}</p>
      <ul className="mt-3 list-disc space-y-1.5 pl-5 text-sm leading-relaxed text-muted">
        {node.details.map((d) => (
          <li key={d}>{d}</li>
        ))}
      </ul>
      {node.cost && (
        <p className="mt-3 text-sm">
          <span className="font-medium">Cost:</span> <span className="text-muted">{node.cost}</span>
        </p>
      )}
      {(node.adr || node.code) && (
        <div className="mt-4 flex flex-wrap gap-2 border-t border-line pt-4 text-xs">
          {node.adr?.map((a) => (
            <a
              key={a.path}
              href={`${REPO_URL}/blob/main/${a.path}`}
              className="rounded border border-line px-2 py-1 hover:border-accent"
            >
              {a.label}
            </a>
          ))}
          {node.code?.map((c) => (
            <a
              key={c}
              href={`${REPO_URL}/${c.endsWith("/") ? "tree" : "blob"}/main/${c}`}
              className="rounded border border-line px-2 py-1 font-mono hover:border-accent"
            >
              {c}
            </a>
          ))}
        </div>
      )}
    </aside>
  );
}
