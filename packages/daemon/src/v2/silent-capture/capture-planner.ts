/**
 * Pure dedup/conflict planning for silent capture (Etapa 2a). It never mutates existing items:
 * a conflict only becomes a candidate supersession (`replaces_id`) that the existing human approval
 * path applies later (SEC-002).
 */
import type { MemoryItem } from '@memorybox/core';
import type { CaptureCandidate } from './candidate-extractor.js';

export const CAPTURE_NEAR_DUPLICATE_JACCARD = 0.8;
/**
 * Conflict = same subject. Measured with the overlap coefficient |A∩B| / min(|A|,|B|) (not Jaccard,
 * which penalises a short statement contradicting a longer one), and requiring at least
 * CAPTURE_CONFLICT_MIN_SHARED shared tokens so a coincidental word cannot create a conflict.
 */
export const CAPTURE_CONFLICT_OVERLAP = 0.5;
export const CAPTURE_CONFLICT_MIN_SHARED = 4;

export type CaptureSkipReason = 'duplicate' | 'near_duplicate' | 'batch_duplicate' | 'limit';

export interface PlannedProposal {
  readonly candidate: CaptureCandidate;
  /** Active item this proposal would supersede on approval (candidate only; never applied here). */
  readonly replacesId: string | null;
}

export interface CapturePlan {
  readonly proposals: readonly PlannedProposal[];
  readonly skipped: ReadonlyArray<{
    readonly candidate: CaptureCandidate;
    readonly reason: CaptureSkipReason;
  }>;
}

const STOPWORDS = new Set([
  'para',
  'com',
  'uma',
  'que',
  'não',
  'nao',
  'the',
  'and',
  'for',
  'das',
  'dos',
  'com',
]);

export function normalizeForCapture(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function captureTokens(text: string): Set<string> {
  return new Set(
    normalizeForCapture(text)
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length >= 3 && !STOPWORDS.has(token)),
  );
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const token of a) if (b.has(token)) inter += 1;
  return inter / (a.size + b.size - inter);
}

export function overlapCoefficient(
  a: Set<string>,
  b: Set<string>,
): { shared: number; ratio: number } {
  if (a.size === 0 || b.size === 0) return { shared: 0, ratio: 0 };
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return { shared, ratio: shared / Math.min(a.size, b.size) };
}

export function planCaptureProposals(input: {
  readonly candidates: readonly CaptureCandidate[];
  readonly existing: readonly MemoryItem[];
  readonly maxProposals: number;
}): CapturePlan {
  const existingTokens = input.existing.map((item) => ({
    item,
    key: normalizeForCapture(`${item.title} ${item.body_md}`),
    tokens: captureTokens(`${item.title} ${item.body_md}`),
  }));
  const batchKeys = new Set<string>();
  const proposals: PlannedProposal[] = [];
  const skipped: Array<{ candidate: CaptureCandidate; reason: CaptureSkipReason }> = [];

  for (const candidate of input.candidates) {
    const key = normalizeForCapture(`${candidate.title} ${candidate.body}`);
    if (batchKeys.has(key)) {
      skipped.push({ candidate, reason: 'batch_duplicate' });
      continue;
    }
    batchKeys.add(key);

    const tokens = captureTokens(`${candidate.title} ${candidate.body}`);
    let best: { item: MemoryItem; score: number; exact: boolean } | null = null;
    for (const entry of existingTokens) {
      const exact = entry.key === key;
      const score = exact ? 1 : jaccard(tokens, entry.tokens);
      if (best === null || score > best.score) {
        best = { item: entry.item, score, exact };
      }
    }

    if (best !== null && (best.exact || best.score >= CAPTURE_NEAR_DUPLICATE_JACCARD)) {
      skipped.push({ candidate, reason: best.exact ? 'duplicate' : 'near_duplicate' });
      continue;
    }
    if (proposals.length >= input.maxProposals) {
      skipped.push({ candidate, reason: 'limit' });
      continue;
    }

    // Conflict: similar to an ACTIVE item => candidate supersession, never an in-place rewrite.
    let replacesId: string | null = null;
    for (const entry of existingTokens) {
      if (entry.item.lifecycle !== 'active') continue;
      const overlap = overlapCoefficient(tokens, entry.tokens);
      if (
        overlap.shared >= CAPTURE_CONFLICT_MIN_SHARED &&
        overlap.ratio >= CAPTURE_CONFLICT_OVERLAP
      ) {
        replacesId = entry.item.id;
        break;
      }
    }
    proposals.push({ candidate, replacesId });
  }
  return { proposals, skipped };
}
