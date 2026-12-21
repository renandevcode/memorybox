import { createHash } from 'node:crypto';
import type { ContentHash, GateId } from '@memorybox/contracts';
import { redactText } from '@memorybox/redaction';

export interface TaskBudgets {
  readonly max_repair_attempts: number;
  readonly max_wall_ms: number;
  readonly max_idle_ms: number;
  readonly max_model_calls: number;
}

export interface BudgetUsage {
  readonly repair_attempts_used: number;
  readonly model_calls_used: number;
  readonly estimated_cost_usd: number;
}

export type BudgetCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly budget: 'repair' | 'model' | 'execution_wall' | 'execution_idle';
      readonly message: string;
    };

export function checkPreExecutionBudgets(
  budgets: TaskBudgets,
  usage: BudgetUsage,
): BudgetCheckResult {
  if (usage.model_calls_used >= budgets.max_model_calls) {
    return {
      ok: false,
      budget: 'model',
      message: `Model call budget exhausted (${usage.model_calls_used}/${budgets.max_model_calls})`,
    };
  }
  if (usage.repair_attempts_used > budgets.max_repair_attempts) {
    return {
      ok: false,
      budget: 'repair',
      message: `Repair budget exhausted (${usage.repair_attempts_used}/${budgets.max_repair_attempts})`,
    };
  }
  return { ok: true };
}

export function canConsumeRepairAttempt(budgets: TaskBudgets, usage: BudgetUsage): boolean {
  return usage.repair_attempts_used < budgets.max_repair_attempts;
}

/**
 * Computes a stable failure fingerprint by redacting secrets and stripping volatile noise
 * (timestamps, temp directories, durations, memory addresses) before hashing.
 */
export function computeFailureFingerprint(
  gateId: GateId | string,
  exitCode: number,
  rawOutput: string,
): ContentHash {
  const { redacted } = redactText(rawOutput);
  const normalized = redacted
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, '<ISO_TS>')
    .replace(/\/tmp\/[A-Za-z0-9._/-]+/g, '<TMP_PATH>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/g, '<DURATION>')
    .replace(/0x[0-9a-fA-F]{6,16}/g, '<ADDR>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 4000);

  const payload = `${gateId}|exit:${exitCode}|${normalized}`;
  const digest = createHash('sha256').update(payload, 'utf8').digest('hex');
  return `sha256:${digest}`;
}

export function computeDiffHash(canonicalDiff: string): ContentHash {
  const digest = createHash('sha256').update(canonicalDiff, 'utf8').digest('hex');
  return `sha256:${digest}`;
}

export interface LoopDetectionInput {
  readonly previousFailureFingerprints: readonly string[];
  readonly currentFailureFingerprint?: string | null;
  readonly previousDiffHashes: readonly string[];
  readonly currentDiffHash?: string | null;
}

export type LoopDetectionResult =
  | { readonly loopDetected: false }
  | {
      readonly loopDetected: true;
      readonly reason: 'REPEATED_FAILURE_FINGERPRINT' | 'IDENTICAL_DIFF_LOOP';
      readonly detail: string;
    };

/**
 * Deterministic loop detectors (ORCHESTRATOR_SPEC §5):
 * Escalates to `BLOCKED_ON_HUMAN` if the same failure fingerprint repeats or if an identical
 * diff_hash is produced again across repair attempts.
 */
export function detectExecutionLoop(input: LoopDetectionInput): LoopDetectionResult {
  if (
    input.currentDiffHash !== undefined &&
    input.currentDiffHash !== null &&
    input.previousDiffHashes.includes(input.currentDiffHash)
  ) {
    return {
      loopDetected: true,
      reason: 'IDENTICAL_DIFF_LOOP',
      detail: `Identical diff_hash repeated across attempts (${input.currentDiffHash})`,
    };
  }

  if (
    input.currentFailureFingerprint !== undefined &&
    input.currentFailureFingerprint !== null &&
    input.previousFailureFingerprints.includes(input.currentFailureFingerprint)
  ) {
    return {
      loopDetected: true,
      reason: 'REPEATED_FAILURE_FINGERPRINT',
      detail: `Repeated failure_fingerprint detected (${input.currentFailureFingerprint})`,
    };
  }

  return { loopDetected: false };
}
