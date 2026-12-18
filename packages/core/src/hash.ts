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
