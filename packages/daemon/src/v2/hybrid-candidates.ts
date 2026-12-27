import type { Scope } from '@memorybox/core';

/**
 * Pure helpers for hybrid (structural + FTS5/BM25) candidate selection in `context.compile()`.
 * No I/O, no clocks, no randomness: identical inputs always yield identical outputs.
 */

export interface LexicalHit {
  readonly id: string;
  readonly score: number;
}

/** Maximum number of FTS5 hits hydrated per compile (bounds latency and briefing noise). */
export const LEXICAL_CANDIDATE_LIMIT = 20;

/**
 * Maps each hit id to its 0-based rank in the order returned by storage (already BM25-sorted).
 * Duplicated ids keep their first (best) rank. Hits with non-finite scores are ignored.
 */
export function lexicalRankMap(hits: readonly LexicalHit[]): ReadonlyMap<string, number> {
  const ranks = new Map<string, number>();
  for (const hit of hits) {
    if (!Number.isFinite(hit.score) || ranks.has(hit.id)) {
      continue;
    }
    ranks.set(hit.id, ranks.size);
  }
  return ranks;
}

/**
 * Merges structural candidates with lexical-only candidates, deduplicating by id.
 * Structural entries win on duplicates and keep their original relative order; lexical entries
 * whose id is already structural are dropped (the same item must never be briefed twice).
 */
export function mergeCandidatesById<T extends { readonly id: string }>(
  structural: readonly T[],
  lexical: readonly T[],
): T[] {
  const seen = new Set<string>();
  const merged: T[] = [];
  for (const entry of structural) {
    if (!seen.has(entry.id)) {
      seen.add(entry.id);
      merged.push(entry);
    }
  }
  for (const entry of lexical) {
    if (!seen.has(entry.id)) {
      seen.add(entry.id);
      merged.push(entry);
    }
  }
  return merged;
}

/**
 * Ids to hydrate from storage: lexical hit ids in rank order, deduplicated, capped at `limit`.
 */
export function selectLexicalHydrationIds(
  hits: readonly LexicalHit[],
  limit: number = LEXICAL_CANDIDATE_LIMIT,
): string[] {
  return [...lexicalRankMap(hits).keys()].slice(0, Math.max(0, limit));
}

/**
 * Sort key for lexical relevance: a hit beats a non-hit; among hits, lower rank wins.
 */
export function compareLexicalRank(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

/**
 * Layering precedence `org > project > personal` (lower rank = higher precedence).
 */
export const SCOPE_PRECEDENCE: Readonly<Record<Scope, number>> = {
  org: 1,
  project: 2,
  personal: 3,
};

export function scopePrecedenceRank(scope: Scope): number {
  return SCOPE_PRECEDENCE[scope];
}

/** Standard RRF constant (Cormack et al.); damps the influence of top ranks. */
export const RRF_K = 60;
/** Max vector hits admitted per compile (before fusion). */
export const VECTOR_CANDIDATE_LIMIT = 20;
/**
 * Minimum cosine similarity for a vector hit to be admitted (paraphrase-multilingual-MiniLM-L12-v2).
 * Calibrated ONLY on out-of-domain negatives (evals/hybrid-recall-ood-negatives.json): their highest
 * top-1 cosine is 0.261, so 0.30 rejects all of them with margin. The lowest cosine of any relevant
 * in-domain item in the recall set is 0.356, so no relevant hit is cut by this value (verification,
 * not a fit). In-domain near-miss negatives are reported separately, not used for calibration.
 */
export const EMBEDDING_MIN_COSINE = 0.3;

export interface FusedRank {
  readonly id: string;
  readonly score: number;
}

/**
 * Reciprocal Rank Fusion: score(id) = sum over lists of 1 / (k + rank), rank 1-based.
 * Pure and deterministic: ties break by best single-list rank, then by id (ascending).
 * With a single list the output order equals that list's order.
 */
export function reciprocalRankFusion(
  rankings: ReadonlyArray<readonly string[]>,
  k: number = RRF_K,
): FusedRank[] {
  const scores = new Map<string, number>();
  const bestRank = new Map<string, number>();
  for (const ranking of rankings) {
    const seenInList = new Set<string>();
    ranking.forEach((id, index) => {
      if (seenInList.has(id)) {
        return;
      }
      seenInList.add(id);
      const rank = index + 1;
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank));
      const previous = bestRank.get(id);
      if (previous === undefined || rank < previous) {
        bestRank.set(id, rank);
      }
    });
  }
  return [...scores.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      const rankA = bestRank.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const rankB = bestRank.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      if (rankA !== rankB) return rankA - rankB;
      return a.id.localeCompare(b.id);
    });
}
