/**
 * Fuzzy dedupe rules (ADR-001 §5, ADR-010 "Worker flow"). The exact key
 * (`Event_dedupe_key`: venue + local date + normalized title) is checked first, in
 * SQL; this decides what to do with the other events at the same venue on the same date.
 *
 * Thresholds are pg_trgm `similarity()` scores between normalized titles. They live in
 * code, not the schema, so ADR-007 can tune them without a migration.
 */

/** At or above this, a title match alone is enough to merge. */
export const MERGE_SIMILARITY = 0.6;
/** Below MERGE_SIMILARITY but at or above this, the pair is ambiguous unless the headliner agrees. */
export const AMBIGUOUS_SIMILARITY = 0.3;

/** An event already stored at the candidate's venue on the candidate's local date. */
export interface Peer {
  eventId: string;
  /** pg_trgm similarity of the normalized titles, 0–1. */
  score: number;
  /** The candidate's headliner is one of this event's headliners (normalized names). */
  sameHeadliner: boolean;
}

export type DedupeDecision =
  | { kind: "merge"; eventId: string; score: number }
  | { kind: "ambiguous"; eventId: string; score: number; reason: string }
  | { kind: "new" };

const byScore = (a: Peer, b: Peer) => b.score - a.score || a.eventId.localeCompare(b.eventId);

/**
 * - **merge**: exactly one peer is a strong match: a similar title (≥ MERGE_SIMILARITY), or
 *   a somewhat similar title (≥ AMBIGUOUS_SIMILARITY) with the same headliner
 *   ("Big Thief" vs "Big Thief w/ Strand of Oaks").
 * - **ambiguous**: more than one strong match, or only a weak one (a somewhat similar
 *   title, or the same headliner under a different title). Flag it; never guess.
 * - **new**: nothing at that venue and date looks like it.
 */
export function decide(peers: Peer[]): DedupeDecision {
  const strong = peers
    .filter(
      (p) => p.score >= MERGE_SIMILARITY || (p.sameHeadliner && p.score >= AMBIGUOUS_SIMILARITY),
    )
    .sort(byScore);
  const [best, second] = strong;
  if (best && !second) return { kind: "merge", eventId: best.eventId, score: best.score };
  if (best && second) {
    return {
      kind: "ambiguous",
      eventId: best.eventId,
      score: best.score,
      reason: `${strong.length} events match (best ${best.eventId}, then ${second.eventId})`,
    };
  }
  const weak = peers
    .filter((p) => p.score >= AMBIGUOUS_SIMILARITY || p.sameHeadliner)
    .sort(byScore)[0];
  if (weak) {
    return {
      kind: "ambiguous",
      eventId: weak.eventId,
      score: weak.score,
      reason: weak.sameHeadliner
        ? `same headliner as event ${weak.eventId} under a different title`
        : `title resembles event ${weak.eventId}`,
    };
  }
  return { kind: "new" };
}
