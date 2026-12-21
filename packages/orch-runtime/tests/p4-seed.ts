import type { OrchestratorDbHandle } from '@memorybox/orch-persistence';

type Database = OrchestratorDbHandle['db'];

export interface SeedFailure {
  readonly fingerprint: string;
  readonly gateId: string;
  readonly output: string;
  readonly at?: string;
}

export interface SeedRun {
  readonly runId: string;
  readonly planId?: string;
  readonly taskId?: string;
  readonly workItemId: string | null;
  readonly createdAt: string;
  readonly touches?: readonly string[];
  readonly failures?: readonly SeedFailure[];
  readonly passed?: boolean;
  readonly integrated?: boolean;
  readonly firstPass?: boolean;
  readonly commit?: string;
  readonly intents?: ReadonlyArray<{ status: string; createdAt: string; commit?: string }>;
  readonly exposures?: ReadonlyArray<{ factId: string; model?: string }>;
}

let counter = 0;
const next = (p: string): string => `${p}-${(counter += 1)}`;

/** Seeds a coherent plan/task/run/attempt/execution/gate/outcome/exposure/intent chain via raw SQL. */
export function seedRun(db: Database, run: SeedRun): void {
  const planId = run.planId ?? `plan-${run.runId}`;
  const taskId = run.taskId ?? 'task-1';
  const touches = JSON.stringify(run.touches ?? ['src/auth/token.ts']);
  const t = run.createdAt;
  db.prepare(
    `INSERT OR IGNORE INTO plans (plan_id, version, work_item_id, repo_path, base_ref, base_sha, spec_hash, spec_json, status, created_at, updated_at)
     VALUES (?, 1, ?, '/nonexistent/repo', 'main', 'base', ?, '{}', 'RUNNING', ?, ?)`,
  ).run(planId, run.workItemId, `hash-${planId}`, t, t);
  db.prepare(
    `INSERT OR IGNORE INTO tasks (plan_id, task_id, title, objective, depends_on_json, touches_paths_json,
       forbidden_paths_json, acceptance_json, authorized_effects_json, derived_risk_level, effective_risk_level,
       max_repair_attempts, max_wall_minutes, max_idle_minutes, max_model_calls, task_json, created_at)
     VALUES (?, ?, 't', 'o', '[]', ?, '[]', '[]', '[]', 1, 1, 3, 30, 10, 10, '{}', ?)`,
  ).run(planId, taskId, touches, t);
  db.prepare(
    `INSERT INTO task_runs (run_id, plan_id, task_id, work_item_id, base_sha, target_ref, state, integrated_commit, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'base', 'refs/heads/main', ?, ?, ?, ?)`,
  ).run(
    run.runId,
    planId,
    taskId,
    run.workItemId,
    run.integrated === true ? 'APPROVED' : 'FAILED_TERMINAL',
    run.commit ?? null,
    t,
    t,
  );
  const attemptId = next('att');
  const executionId = next('exec');
  db.prepare(
    `INSERT INTO attempts (attempt_id, run_id, attempt_number, role, status, started_at) VALUES (?, ?, 1, 'maker', 'COMPLETED', ?)`,
  ).run(attemptId, run.runId, t);
  db.prepare(
    `INSERT INTO executions (execution_id, attempt_id, run_id, provider, status, started_at) VALUES (?, ?, ?, 'fake', 'EXITED', ?)`,
  ).run(executionId, attemptId, run.runId, t);
  for (const f of run.failures ?? []) {
    db.prepare(
      `INSERT INTO gate_runs (gate_run_id, run_id, attempt_id, execution_id, gate_id, status, exit_code, duration_ms, failure_fingerprint, output_redacted, created_at)
       VALUES (?, ?, ?, ?, ?, 'failed', 1, 1, ?, ?, ?)`,
    ).run(
      next('gate'),
      run.runId,
      attemptId,
      executionId,
      f.gateId,
      f.fingerprint,
      f.output,
      f.at ?? t,
    );
  }
  db.prepare(
    `INSERT INTO verified_outcomes (outcome_id, run_id, plan_id, task_id, execution_id, gate_status, failure_fingerprints_json,
       checker_verdict, repair_count, integrated, input_tokens, output_tokens, duration_ms, first_pass_provisional, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'APPROVED', ?, ?, 0, 0, 1, ?, ?)`,
  ).run(
    next('out'),
    run.runId,
    planId,
    taskId,
    executionId,
    run.passed === false ? 'failed' : 'passed',
    JSON.stringify([...new Set((run.failures ?? []).map((f) => f.fingerprint))]),
    (run.failures ?? []).length,
    run.integrated === false ? 0 : 1,
    run.firstPass === true ? 1 : 0,
    t,
  );
  for (const e of run.exposures ?? []) {
    db.prepare(
      `INSERT INTO memory_exposures (exposure_id, run_id, execution_id, snapshot_id, fact_id, fact_version, reason, estimated_tokens, model, exposure, created_at)
       VALUES (?, ?, ?, 'snap', ?, 1, 'test', 10, ?, 'injected', ?)`,
    ).run(next('exp'), run.runId, executionId, e.factId, e.model ?? 'model-a', t);
  }
  const intents =
    run.intents ??
    (run.integrated === false
      ? []
      : [{ status: 'COMMITTED', createdAt: t, commit: run.commit ?? 'c0ffee1' }]);
  for (const i of intents) {
    db.prepare(
      `INSERT INTO integration_intents (integration_id, run_id, attempt_id, fencing_token, target_ref, expected_head, candidate_commit, status, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'refs/heads/main', 'head', ?, ?, ?, ?)`,
    ).run(
      next('int'),
      run.runId,
      attemptId,
      i.commit ?? 'c0ffee1',
      i.status,
      i.createdAt,
      i.createdAt,
    );
  }
}

export const FP_A = 'a'.repeat(8) + '1b2c3d4e5f60718293a4b5c6d7e8f9012a3b4c5d6e7f8091a2b3c4d5e6f70';
export const FP_B = 'b'.repeat(8) + '2c3d4e5f60718293a4b5c6d7e8f9012a3b4c5d6e7f8091a2b3c4d5e6f7081';
export const FP_C = 'c'.repeat(8) + '3d4e5f60718293a4b5c6d7e8f9012a3b4c5d6e7f8091a2b3c4d5e6f708192';
export const ESLINT_OUT =
  'src/auth/token.ts\n  12:5  error  Unexpected any. Specify a different type  @typescript-eslint/no-explicit-any\n';
export const PLAIN_OUT = 'src/auth/token.ts: token expiry handled in the wrong layer';
