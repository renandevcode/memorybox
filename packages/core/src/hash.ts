import { createHash } from 'node:crypto';
import { z } from 'zod';

export const CONTENT_HASH_REGEX = /^sha256:[0-9a-f]{64}$/;

export const ContentHashSchema = z
  .string()
  .regex(CONTENT_HASH_REGEX, 'Hash must be formatted as sha256:<64 lowercase hex chars>');

export type ContentHash = z.infer<typeof ContentHashSchema>;

export function computeSha256(input: string): ContentHash {
  const digest = createHash('sha256').update(input, 'utf8').digest('hex');
  return `sha256:${digest}`;
}

export interface MemoryContentHashInput {
  readonly title: string;
  readonly summary: string;
  readonly body_md: string;
}

export function computeMemoryContentHash(input: MemoryContentHashInput): ContentHash {
  const canonical = JSON.stringify([input.title, input.summary, input.body_md]);
  return computeSha256(canonical);
}

export interface HandoffChecksumInput {
  readonly repo_id: string;
  readonly agent_from: string;
  readonly branch: string;
  readonly head_sha: string;
  readonly diff_stat: string;
  readonly modified_files: readonly string[];
  readonly failing_checks: readonly string[];
  readonly summary: string;
  readonly next_steps: readonly string[];
  readonly open_questions: readonly string[];
  readonly blockers: readonly string[];
}

export function computeHandoffChecksum(input: HandoffChecksumInput): ContentHash {
  const canonical = JSON.stringify([
    input.repo_id,
    input.agent_from,
    input.branch,
    input.head_sha,
    input.diff_stat,
    input.modified_files,
    input.failing_checks,
    input.summary,
    input.next_steps,
    input.open_questions,
    input.blockers,
  ]);
  return computeSha256(canonical);
}

function normalizeCanonicalValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => normalizeCanonicalValue(entry));
  }
  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record).sort();
  const normalized: Record<string, unknown> = {};
  for (const key of sortedKeys) {
    const entry = record[key];
    if (entry !== undefined) {
      normalized[key] = normalizeCanonicalValue(entry);
    }
  }
  return normalized;
}

/**
 * Produces deterministic canonical JSON with lexicographically sorted object keys
 * (omitting undefined properties) for stable cryptographic hashing.
 */
export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(normalizeCanonicalValue(value));
}

export interface BootstrapHashInput {
  readonly constitution_hash: ContentHash;
  readonly stale: boolean;
  readonly stale_reason?: string;
  readonly handoff?: unknown;
  readonly work_checkpoint?: unknown;
  readonly delta_items: readonly unknown[];
  readonly contested_alerts: readonly string[];
  readonly pending_notifications: readonly unknown[];
}

/**
 * Computes a deterministic SHA-256 hash over the semantic bootstrap context,
 * deliberately excluding per-call ephemeral metadata (`as_of`, `receipt_id`, `token_estimate`).
 */
export function computeBootstrapHash(input: BootstrapHashInput): ContentHash {
  const canonical = canonicalJsonStringify({
    constitution_hash: input.constitution_hash,
    stale: input.stale,
    stale_reason: input.stale_reason ?? null,
    handoff: input.handoff ?? null,
    delta_items: input.delta_items,
    contested_alerts: input.contested_alerts,
    pending_notifications: input.pending_notifications,
  });
  return computeSha256(canonical);
}
