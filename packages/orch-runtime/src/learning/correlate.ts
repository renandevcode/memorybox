import type {
  LearningGateFailureRow,
  LearningRunRow,
  MemoryExposureRecord,
  IntegrationIntentRecord,
} from '@memorybox/orch-persistence';
import { deriveAnchor, extractMechanicalId } from './mechanical.js';
import type {
  AncestryChecker,
  ExposureView,
  FailureOccurrence,
  IntentView,
  RunView,
} from './types.js';

export interface CorrelationInput {
  readonly runs: readonly LearningRunRow[];
  readonly gateFailures: readonly LearningGateFailureRow[];
  readonly exposures: readonly MemoryExposureRecord[];
  readonly intents: readonly IntegrationIntentRecord[];
}

export interface Correlation {
  readonly runs: ReadonlyMap<string, RunView>;
  readonly occurrences: readonly FailureOccurrence[];
  readonly exposuresByRun: ReadonlyMap<string, readonly ExposureView[]>;
  readonly intentsByRun: ReadonlyMap<string, readonly IntentView[]>;
}

function parsePaths(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === 'string') : [];
  } catch {
    return [];
  }
}

function parseStrings(json: string | null): string[] {
  if (json === null) return [];
  return parsePaths(json);
}

/**
 * Correlates `MemoryExposure` x `VerifiedOutcome` x gate failures (read-only, deterministic).
 * Failure fingerprints come from `gate_runs` (with gate id + output) and from the outcome's
 * `failure_fingerprints[]` when no gate row carries them (e.g. checker-originated failures).
 */
export function correlate(input: CorrelationInput): Correlation {
  const runs = new Map<string, RunView>();
  for (const r of input.runs) {
    runs.set(r.run_id, {
      runId: r.run_id,
      planId: r.plan_id,
      taskId: r.task_id,
      workItemId: r.work_item_id,
      repoPath: r.repo_path,
      targetRef: r.target_ref,
      integratedCommit: r.integrated_commit,
      createdAt: r.created_at,
      touches: parsePaths(r.touches_paths_json),
      executionId: r.execution_id,
      gatePassed: r.gate_status === 'passed',
      integrated: r.integrated === 1,
      firstPass: r.first_pass_provisional === null ? null : r.first_pass_provisional === 1,
      repairCount: r.repair_count,
    });
  }

  const occurrences: FailureOccurrence[] = [];
  const covered = new Set<string>();
  for (const g of input.gateFailures) {
    const run = runs.get(g.run_id);
    if (run === undefined) continue;
    covered.add(`${g.run_id}\u0000${g.failure_fingerprint}`);
    occurrences.push({
      fingerprint: g.failure_fingerprint,
      gateRunId: g.gate_run_id,
      runId: g.run_id,
      executionId: g.execution_id ?? run.executionId,
      gateId: g.gate_id,
      anchor: deriveAnchor(run.touches, g.output_redacted),
      workItemId: run.workItemId,
      createdAt: g.created_at,
      mechanical: extractMechanicalId(g.gate_id, g.output_redacted),
    });
  }
  for (const r of input.runs) {
    const run = runs.get(r.run_id)!;
    for (const fp of parseStrings(r.failure_fingerprints_json)) {
      if (covered.has(`${r.run_id}\u0000${fp}`)) continue;
      occurrences.push({
        fingerprint: fp,
        gateRunId: null,
        runId: r.run_id,
        executionId: run.executionId,
        gateId: null,
        anchor: deriveAnchor(run.touches, ''),
        workItemId: run.workItemId,
        createdAt: run.createdAt,
        mechanical: null,
      });
    }
  }
  occurrences.sort((a, b) =>
    a.createdAt === b.createdAt
      ? (a.gateRunId ?? a.runId).localeCompare(b.gateRunId ?? b.runId)
      : a.createdAt.localeCompare(b.createdAt),
  );

  const exposuresByRun = new Map<string, ExposureView[]>();
  for (const e of input.exposures) {
    const list = exposuresByRun.get(e.run_id) ?? [];
    list.push({ runId: e.run_id, factId: e.fact_id, model: e.model });
    exposuresByRun.set(e.run_id, list);
  }
  const intentsByRun = new Map<string, IntentView[]>();
  for (const i of input.intents) {
    const list = intentsByRun.get(i.run_id) ?? [];
    list.push({
      runId: i.run_id,
      status: i.status,
      candidateCommit: i.candidate_commit,
      createdAt: i.created_at,
    });
    intentsByRun.set(i.run_id, list);
  }
  return { runs, occurrences, exposuresByRun, intentsByRun };
}

/**
 * "Correction confirmed by a deterministic gate and not reverted": the same run (repair loop) or a
 * later run of the same WorkItem + task passed its gates, was integrated, has a COMMITTED
 * integration intent with no later ABORTED/CONFLICT, and (when available) the commit is still an
 * ancestor of the target ref. Unavailable git degrades gracefully (`null` => accepted).
 */
export function isFixConfirmed(
  occ: FailureOccurrence,
  corr: Correlation,
  ancestry: AncestryChecker | undefined,
): boolean {
  if (occ.workItemId === null) return false;
  const origin = corr.runs.get(occ.runId);
  if (origin === undefined) return false;
  for (const run of corr.runs.values()) {
    if (run.workItemId !== occ.workItemId || run.taskId !== origin.taskId) continue;
    if (run.createdAt < origin.createdAt) continue;
    if (!run.gatePassed || !run.integrated) continue;
    const intents = corr.intentsByRun.get(run.runId) ?? [];
    const committed = intents.filter((i) => i.status === 'COMMITTED');
    if (committed.length === 0) continue;
    const lastCommitted = committed[committed.length - 1]!;
    const reverted = intents.some(
      (i) =>
        (i.status === 'ABORTED' || i.status === 'CONFLICT') &&
        i.createdAt > lastCommitted.createdAt,
    );
    if (reverted) continue;
    if (ancestry !== undefined) {
      const commit = run.integratedCommit ?? lastCommitted.candidateCommit;
      const reachable = ancestry({ repoPath: run.repoPath, targetRef: run.targetRef, commit });
      if (reachable === false) continue;
    }
    return true;
  }
  return false;
}
