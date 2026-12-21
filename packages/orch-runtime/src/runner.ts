import * as path from 'node:path';
import type { OutboxEventEnvelope, PlanSpec, PlanTask, Provider } from '@memorybox/contracts';
import {
  canConsumeRepairAttempt,
  checkPreExecutionBudgets,
  detectExecutionLoop,
  generateUlid,
  type GateCatalog,
  type TaskBudgets,
} from '@memorybox/orch-core';
import type { OrchestratorRepository, TaskRunRecord } from '@memorybox/orch-persistence';
import { redactText } from '@memorybox/redaction';
import { runDeterministicGates } from './gate-runner.js';
import {
  createCandidateCommit,
  ensureDisposableWorktree,
  resolveRefSha,
  updateRefConditional,
} from './git-worktree.js';
import type { ProcessIdentity } from './proc-identity.js';
import { recoverOrchestratorState, type BootRecoveryReport } from './recovery.js';
import { ProcessSupervisor } from './supervisor.js';

export type MakerOutcomeKind =
  | 'COMPLETED'
  | 'INFRA_FAILURE'
  | 'AUTH_ERROR'
  | 'INVALID_FLAG'
  | 'QUOTA_EXHAUSTED'
  | 'TIMEOUT_IDLE'
  | 'TIMEOUT_WALL'
  | 'CLI_ERROR';

export interface MakerInvocationContext {
  readonly plan: PlanSpec;
  readonly task: PlanTask;
  readonly runId: string;
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly worktreePath: string;
  readonly artifactDir: string;
  readonly emptyRoDir: string;
  readonly baseSha: string;
  readonly previousGateFeedback: string | null;
  readonly wallTimeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly supervisor: ProcessSupervisor;
  readonly onSpawned: (identity: ProcessIdentity) => void | Promise<void>;
}

export interface MakerInvocationResult {
  readonly outcome: MakerOutcomeKind;
  readonly provider: Provider;
  readonly model?: string;
  readonly cliVersion?: string;
  readonly billingMode: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly durationMs: number;
  readonly stdoutPath: string | null;
  readonly stderrPath: string | null;
  readonly summary: string;
  readonly retryAfterMs?: number;
}

export interface MakerExecutor {
  readonly name: string;
  readonly provider: Provider;
  readonly billingMode: string;
  execute(ctx: MakerInvocationContext): Promise<MakerInvocationResult>;
}

export interface RunnerLifecycleHooks {
  readonly onStageEntered?: (info: {
    readonly stage: 'PREPARING' | 'EXECUTING' | 'GATE_RUNNING' | 'INTEGRATING';
    readonly runId: string;
    readonly taskId: string;
    readonly attemptId?: string;
    readonly worktreePath?: string;
  }) => void | Promise<void>;
  readonly onGateProcessSpawned?: (executionId: string) => void | Promise<void>;
  readonly onBeforeUpdateRef?: (info: {
    readonly runId: string;
    readonly integrationId: string;
    readonly candidateCommit: string;
    readonly targetRef: string;
  }) => void | Promise<void>;
  readonly onAfterUpdateRef?: (info: {
    readonly runId: string;
    readonly integrationId: string;
    readonly candidateCommit: string;
    readonly targetRef: string;
  }) => void | Promise<void>;
}

export interface OrchestratorRunnerOptions {
  readonly repo: OrchestratorRepository;
  readonly orchestratorHome: string;
  readonly maker: MakerExecutor;
  readonly catalog?: GateCatalog;
  readonly supervisor?: ProcessSupervisor;
  readonly holderId?: string;
  readonly sourceId?: string;
  readonly allowEmptyDiff?: boolean;
  /**
   * P1A explicit opt-in enabling `GATE_RUNNING -> INTEGRATING` before P1B attaches the
   * exogenous Checker (`REVIEWING`). Defaults to `true` for the P1A runner.
   */
  readonly allowDirectIntegration?: boolean;
  readonly hooks?: RunnerLifecycleHooks;
}

export interface OrchestratorRunSummary {
  readonly recovery: BootRecoveryReport;
  readonly processedRuns: readonly string[];
  readonly finalRuns: readonly TaskRunRecord[];
}

function getTaskBudgets(task: PlanTask): TaskBudgets {
  return {
    max_repair_attempts: task.max_repair_attempts,
    max_wall_ms: task.max_wall_minutes * 60_000,
    max_idle_ms: task.max_idle_minutes * 60_000,
    max_model_calls: task.max_model_calls,
  };
}

/**
 * Sequential P1A Orchestrator Runner:
 * `RECOVERING (boot) -> QUEUED/RETRY_QUEUED -> CLAIMED -> PREPARING -> EXECUTING -> GATE_RUNNING -> INTEGRATING -> APPROVED`.
 */
export class OrchestratorRunner {
  private readonly repo: OrchestratorRepository;
  private readonly orchestratorHome: string;
  private readonly maker: MakerExecutor;
  private readonly catalog?: GateCatalog;
  private readonly supervisor: ProcessSupervisor;
  private readonly holderId: string;
  private readonly sourceId: string;
  private readonly allowEmptyDiff: boolean;
  private readonly allowDirectIntegration: boolean;
  private readonly hooks?: RunnerLifecycleHooks;

  constructor(options: OrchestratorRunnerOptions) {
    this.repo = options.repo;
    this.orchestratorHome = options.orchestratorHome;
    this.maker = options.maker;
    this.catalog = options.catalog;
    this.supervisor = options.supervisor ?? new ProcessSupervisor();
    this.holderId = options.holderId ?? `orch-${process.pid}`;
    this.sourceId = options.sourceId ?? 'orchestrator';
    this.allowEmptyDiff = options.allowEmptyDiff ?? false;
    this.allowDirectIntegration = options.allowDirectIntegration ?? true;
    this.hooks = options.hooks;
  }

  private resolveEffectiveBaseSha(
    plan: PlanSpec,
    task: PlanTask,
    allPlanRuns: readonly TaskRunRecord[],
  ): string {
    // Approved P1A convention: linear single dependency starts from parent's integrated_commit;
    // independent or multi-dependency tasks start from PlanSpec.base_sha.
    if (task.depends_on.length === 1) {
      const parentTaskId = task.depends_on[0]!;
      const parentRun = allPlanRuns.find(
        (r) => r.task_id === parentTaskId && r.state === 'APPROVED' && r.integrated_commit !== null,
      );
      if (parentRun?.integrated_commit !== undefined && parentRun.integrated_commit !== null) {
        return parentRun.integrated_commit;
      }
    }
    return plan.base_sha;
  }

  private findNextReadyRun(planId?: string): TaskRunRecord | null {
    const runs = this.repo.listTaskRuns(planId);
    const byPlan = new Map<string, TaskRunRecord[]>();
    for (const run of runs) {
      const list = byPlan.get(run.plan_id) ?? [];
      list.push(run);
      byPlan.set(run.plan_id, list);
    }

    for (const run of runs) {
      if (run.state !== 'QUEUED' && run.state !== 'RETRY_QUEUED') {
        continue;
      }
      const planRuns = byPlan.get(run.plan_id) ?? [];
      const task = this.repo.getPlanTask(run.plan_id, run.task_id);
      const depsSatisfied = task.depends_on.every((depId) =>
        planRuns.some((r) => r.task_id === depId && r.state === 'APPROVED'),
      );
      if (depsSatisfied) {
        return run;
      }
    }

    return null;
  }

  async runAll(options?: {
    readonly planId?: string;
    readonly maxIterations?: number;
  }): Promise<OrchestratorRunSummary> {
    const recovery = await recoverOrchestratorState({
      repo: this.repo,
      orchestratorHome: this.orchestratorHome,
      planId: options?.planId,
      sourceId: this.sourceId,
    });

    const processedRuns: string[] = [];
    const maxIterations = options?.maxIterations ?? 100;

    for (let iter = 0; iter < maxIterations; iter += 1) {
      // Check provider cooldown before claiming next task
      const providerHealth = this.repo.getProviderHealth(this.maker.provider);
      if (
        providerHealth?.status === 'COOLDOWN' &&
        providerHealth.resume_at !== null &&
        Date.parse(providerHealth.resume_at) > Date.now()
      ) {
        break;
      }

      const nextRun = this.findNextReadyRun(options?.planId);
      if (nextRun === null) {
        break;
      }
      processedRuns.push(nextRun.run_id);
      await this.executeSingleAttemptCycle(nextRun.run_id);
    }

    return {
      recovery,
      processedRuns,
      finalRuns: this.repo.listTaskRuns(options?.planId),
    };
  }

  async executeSingleAttemptCycle(runId: string): Promise<TaskRunRecord> {
    const initial = this.repo.getTaskRun(runId);
    if (initial === null) {
      throw new Error(`TaskRun not found: ${runId}`);
    }

    const plan = this.repo.getPlanSpec(initial.plan_id);
    const task = this.repo.getPlanTask(initial.plan_id, initial.task_id);
    const budgets = getTaskBudgets(task);

    // Pre-claim budget check
    const preCheck = checkPreExecutionBudgets(budgets, {
      repair_attempts_used: initial.repair_attempts_used,
      model_calls_used: initial.model_calls_used,
      estimated_cost_usd: initial.estimated_cost_usd,
    });
    if (!preCheck.ok) {
      return this.repo.transitionTaskRun({
        runId,
        toState: initial.state === 'RETRY_QUEUED' ? 'FAILED_TERMINAL' : 'CANCELLED',
        eventType: 'run.budget_exhausted',
        eventPayload: { budget: preCheck.budget, reason: preCheck.message },
        updates: {
          blocked_reason: preCheck.message,
          completed_at: new Date().toISOString(),
        },
      });
    }

    // 1. CLAIMED (acquire lease + monotonic fencing_token)
    const { run: claimedRun, lease } = this.repo.acquireLease({
      runId,
      holderId: this.holderId,
    });
    const fencingToken = lease.fencing_token;

    const allPlanRuns = this.repo.listTaskRuns(claimedRun.plan_id);
    const effectiveBaseSha = this.resolveEffectiveBaseSha(plan, task, allPlanRuns);
    const worktreePath = path.join(this.orchestratorHome, 'worktrees', runId);
    const emptyRoDir = path.join(this.orchestratorHome, 'sandbox-empty-ro');

    // 2. PREPARING
    const runStartStream = `run:${runId}`;
    const runStartedOutbox: OutboxEventEnvelope = {
      schema_version: 1,
      event_id: generateUlid(),
      source_id: this.sourceId,
      stream: runStartStream,
      seq: this.repo.peekNextStreamSeq(runStartStream),
      epoch: null,
      occurred_at: new Date().toISOString(),
      fencing_token: fencingToken,
      provenance: {
        origin: 'system',
        integrity: 'verified',
        taint: 'clean',
        review: 'unreviewed',
        channel: 'uds_orchestrator',
      },
      event_type: 'run.started',
      payload: {
        plan_id: plan.plan_id,
        task_id: task.id,
        run_id: runId,
        base_sha: effectiveBaseSha,
        work_item_id: plan.work_item_id,
      },
    };

    this.repo.transitionTaskRun({
      runId,
      toState: 'PREPARING',
      expectedFencingToken: fencingToken,
      eventType: 'run.started',
      outboxEnvelope: runStartedOutbox,
      updates: {
        base_sha: effectiveBaseSha,
        worktree_path: worktreePath,
      },
    });

    await this.hooks?.onStageEntered?.({
      stage: 'PREPARING',
      runId,
      taskId: task.id,
      worktreePath,
    });

    await ensureDisposableWorktree({
      repoPath: plan.repo_path,
      worktreePath,
      baseSha: effectiveBaseSha,
    });

    // 3. EXECUTING (Maker)
    const attempt = this.repo.createAttempt({
      runId,
      role: 'maker',
      expectedFencingToken: fencingToken,
    });

    // Account model call upfront so crashes during EXECUTING preserve model_budget spend!
    this.repo.transitionTaskRun({
      runId,
      toState: 'EXECUTING',
      expectedFencingToken: fencingToken,
      eventType: 'attempt.started',
      eventPayload: {
        attempt_id: attempt.attempt_id,
        attempt_number: attempt.attempt_number,
        provider: this.maker.provider,
      },
      updates: {
        model_calls_used: claimedRun.model_calls_used + 1,
      },
    });

    await this.hooks?.onStageEntered?.({
      stage: 'EXECUTING',
      runId,
      taskId: task.id,
      attemptId: attempt.attempt_id,
      worktreePath,
    });

    const attemptArtifactDir = path.join(
      this.orchestratorHome,
      'artifacts',
      runId,
      attempt.attempt_id,
    );

    let executionId: string | null = null;
    const makerResult = await this.maker.execute({
      plan,
      task,
      runId,
      attemptId: attempt.attempt_id,
      attemptNumber: attempt.attempt_number,
      worktreePath,
      artifactDir: attemptArtifactDir,
      emptyRoDir,
      baseSha: effectiveBaseSha,
      previousGateFeedback: claimedRun.last_gate_feedback,
      wallTimeoutMs: budgets.max_wall_ms,
      idleTimeoutMs: budgets.max_idle_ms,
      supervisor: this.supervisor,
      onSpawned: (identity) => {
        const rec = this.repo.recordExecutionSpawned({
          attemptId: attempt.attempt_id,
          runId,
          provider: this.maker.provider,
          billingMode: this.maker.billingMode,
          pid: identity.pid,
          pgid: identity.pgid,
          procStartTime: identity.procStartTime,
        });
        executionId = rec.execution_id;
      },
    });

    // Ensure execution record exists even for in-process FakeAdapter calls
    if (executionId === null) {
      const rec = this.repo.recordExecutionSpawned({
        attemptId: attempt.attempt_id,
        runId,
        provider: makerResult.provider,
        model: makerResult.model ?? null,
        cliVersion: makerResult.cliVersion ?? null,
        billingMode: makerResult.billingMode,
        pid: null,
        pgid: null,
        procStartTime: null,
      });
      executionId = rec.execution_id;
    }

    const sanitizedSummary = redactText(makerResult.summary).redacted;
    this.repo.recordExecutionFinished({
      executionId,
      status:
        makerResult.outcome === 'COMPLETED'
          ? 'EXITED'
          : makerResult.outcome === 'TIMEOUT_IDLE' || makerResult.outcome === 'TIMEOUT_WALL'
            ? 'TIMED_OUT'
            : 'INFRA_FAILURE',
      exitCode: makerResult.exitCode,
      signal: makerResult.signal,
      inputTokens: makerResult.inputTokens,
      outputTokens: makerResult.outputTokens,
      costUsd: makerResult.costUsd,
      durationMs: makerResult.durationMs,
      stdoutPath: makerResult.stdoutPath,
      stderrPath: makerResult.stderrPath,
      summary: sanitizedSummary,
    });

    if (makerResult.costUsd > 0) {
      this.repo.updateTaskRunBudgetCounters({
        runId,
        expectedFencingToken: fencingToken,
        costUsdDelta: makerResult.costUsd,
      });
    }

    // Handle Maker non-success outcomes
    if (makerResult.outcome === 'QUOTA_EXHAUSTED') {
      const cooldownMs = makerResult.retryAfterMs ?? 60_000;
      this.repo.recordProviderFailure({
        provider: makerResult.provider,
        errorKind: 'QUOTA_EXHAUSTED',
        cooldownMs,
      });
      this.repo.finishAttempt({
        attemptId: attempt.attempt_id,
        status: 'FAILED',
        countedAgainstRepair: false,
      });
      this.repo.releaseLease(runId, fencingToken);
      return this.repo.transitionTaskRun({
        runId,
        toState: 'WAITING_QUOTA',
        expectedFencingToken: fencingToken,
        eventType: 'attempt.waiting_quota',
        eventPayload: {
          attempt_id: attempt.attempt_id,
          provider: makerResult.provider,
          cooldown_ms: cooldownMs,
        },
        updates: {
          blocked_reason: sanitizedSummary,
        },
      });
    }

    if (makerResult.outcome !== 'COMPLETED') {
      this.repo.recordProviderFailure({
        provider: makerResult.provider,
        errorKind: makerResult.outcome,
      });
      this.repo.finishAttempt({
        attemptId: attempt.attempt_id,
        status: 'FAILED',
        countedAgainstRepair: false,
      });
      this.repo.markRunRecovering(runId, `maker_${makerResult.outcome.toLowerCase()}`);

      const fatalProviderError =
        makerResult.outcome === 'AUTH_ERROR' || makerResult.outcome === 'INVALID_FLAG';
      const currentAfter = this.repo.getTaskRun(runId)!;
      if (fatalProviderError || currentAfter.model_calls_used >= budgets.max_model_calls) {
        return this.repo.transitionTaskRun({
          runId,
          toState: 'BLOCKED_ON_HUMAN',
          eventType: 'attempt.blocked_on_human',
          eventPayload: {
            attempt_id: attempt.attempt_id,
            outcome: makerResult.outcome,
            summary: sanitizedSummary,
          },
          updates: {
            blocked_reason: `[${makerResult.outcome}] ${sanitizedSummary}`,
          },
        });
      }

      return this.repo.transitionTaskRun({
        runId,
        toState: 'RETRY_QUEUED',
        eventType: 'attempt.infra_requeued',
        eventPayload: {
          attempt_id: attempt.attempt_id,
          outcome: makerResult.outcome,
          summary: sanitizedSummary,
        },
      });
    }

    this.repo.recordProviderSuccess(makerResult.provider);

    // 4. GATE_RUNNING (Zero LLM)
    this.repo.transitionTaskRun({
      runId,
      toState: 'GATE_RUNNING',
      expectedFencingToken: fencingToken,
      eventType: 'gate.started',
      eventPayload: { attempt_id: attempt.attempt_id, execution_id: executionId },
    });

    await this.hooks?.onStageEntered?.({
      stage: 'GATE_RUNNING',
      runId,
      taskId: task.id,
      attemptId: attempt.attempt_id,
      worktreePath,
    });

    const gateResult = await runDeterministicGates({
      repo: this.repo,
      supervisor: this.supervisor,
      plan,
      task,
      runId,
      attemptId: attempt.attempt_id,
      makerExecutionId: executionId,
      fencingToken,
      worktreePath,
      baseSha: effectiveBaseSha,
      artifactDir: attemptArtifactDir,
      catalog: this.catalog,
      sourceId: this.sourceId,
      allowEmptyDiff: this.allowEmptyDiff,
      onGateProcessSpawned: this.hooks?.onGateProcessSpawned,
    });

    if (!gateResult.passed) {
      // Level 3 scope violations (forbidden_paths, protected tests, gate config) block immediately.
      if (gateResult.scopeGuard.requiresHumanApproval) {
        this.repo.finishAttempt({
          attemptId: attempt.attempt_id,
          status: 'FAILED',
          diffHash: gateResult.diffHash,
          failureFingerprint: gateResult.primaryFailureFingerprint,
          countedAgainstRepair: false,
        });
        this.repo.releaseLease(runId, fencingToken);
        return this.repo.transitionTaskRun({
          runId,
          toState: 'BLOCKED_ON_HUMAN',
          expectedFencingToken: fencingToken,
          eventType: 'scope_guard.level3_blocked',
          eventPayload: {
            violations: gateResult.scopeGuard.violations,
          },
          updates: {
            last_diff_hash: gateResult.diffHash,
            last_failure_fingerprint: gateResult.primaryFailureFingerprint,
            last_gate_feedback: gateResult.redactedFeedback,
            blocked_reason: gateResult.redactedFeedback,
          },
        });
      }

      // Check loop detectors (repeated failure_fingerprint or identical diff_hash)
      const previousAttempts = this.repo
        .listAttempts(runId)
        .filter((a) => a.attempt_id !== attempt.attempt_id && a.counted_against_repair === 1);
      const loopCheck = detectExecutionLoop({
        previousFailureFingerprints: previousAttempts
          .map((a) => a.failure_fingerprint)
          .filter((v): v is string => v !== null),
        currentFailureFingerprint: gateResult.primaryFailureFingerprint,
        previousDiffHashes: previousAttempts
          .map((a) => a.diff_hash)
          .filter((v): v is string => v !== null),
        currentDiffHash: gateResult.diffHash,
      });

      this.repo.finishAttempt({
        attemptId: attempt.attempt_id,
        status: 'FAILED',
        diffHash: gateResult.diffHash,
        failureFingerprint: gateResult.primaryFailureFingerprint,
        countedAgainstRepair: true,
      });
      this.repo.releaseLease(runId, fencingToken);

      const currentRun = this.repo.getTaskRun(runId)!;
      const nextRepairCount = currentRun.repair_attempts_used + 1;

      if (loopCheck.loopDetected) {
        return this.repo.transitionTaskRun({
          runId,
          toState: 'BLOCKED_ON_HUMAN',
          expectedFencingToken: fencingToken,
          eventType: 'loop.detected',
          eventPayload: {
            reason: loopCheck.reason,
            detail: loopCheck.detail,
          },
          updates: {
            repair_attempts_used: nextRepairCount,
            last_diff_hash: gateResult.diffHash,
            last_failure_fingerprint: gateResult.primaryFailureFingerprint,
            last_gate_feedback: gateResult.redactedFeedback,
            blocked_reason: `${loopCheck.reason}: ${loopCheck.detail}`,
          },
        });
      }

      const canRepair = canConsumeRepairAttempt(budgets, {
        repair_attempts_used: currentRun.repair_attempts_used,
        model_calls_used: currentRun.model_calls_used,
        estimated_cost_usd: currentRun.estimated_cost_usd,
      });

      const requeued = this.repo.transitionTaskRun({
        runId,
        toState: 'RETRY_QUEUED',
        expectedFencingToken: fencingToken,
        eventType: 'gate.failed_retry_queued',
        eventPayload: {
          repair_attempts_used: nextRepairCount,
          max_repair_attempts: budgets.max_repair_attempts,
          failure_fingerprint: gateResult.primaryFailureFingerprint,
        },
        updates: {
          repair_attempts_used: nextRepairCount,
          last_diff_hash: gateResult.diffHash,
          last_failure_fingerprint: gateResult.primaryFailureFingerprint,
          last_gate_feedback: gateResult.redactedFeedback,
        },
      });

      if (!canRepair || currentRun.model_calls_used >= budgets.max_model_calls) {
        return this.repo.transitionTaskRun({
          runId,
          toState: 'FAILED_TERMINAL',
          eventType: 'run.repair_budget_exhausted',
          eventPayload: {
            repair_attempts_used: nextRepairCount,
            max_repair_attempts: budgets.max_repair_attempts,
            model_calls_used: currentRun.model_calls_used,
            max_model_calls: budgets.max_model_calls,
          },
          updates: {
            blocked_reason: `Budget exhausted (repair=${nextRepairCount}/${budgets.max_repair_attempts}, model=${currentRun.model_calls_used}/${budgets.max_model_calls})`,
            completed_at: new Date().toISOString(),
          },
        });
      }

      return requeued;
    }

    // 5. INTEGRATING (P1A direct integration opt-in; P1B adds REVIEWING before INTEGRATING)
    this.repo.transitionTaskRun({
      runId,
      toState: 'INTEGRATING',
      expectedFencingToken: fencingToken,
      transitionOptions: { allowDirectIntegration: this.allowDirectIntegration },
      eventType: 'integration.started',
      eventPayload: { attempt_id: attempt.attempt_id, diff_hash: gateResult.diffHash },
      updates: {
        last_diff_hash: gateResult.diffHash,
        last_gate_feedback: null,
      },
    });

    await this.hooks?.onStageEntered?.({
      stage: 'INTEGRATING',
      runId,
      taskId: task.id,
      attemptId: attempt.attempt_id,
      worktreePath,
    });

    const currentRun = this.repo.getTaskRun(runId)!;
    const existingRefSha = await resolveRefSha(plan.repo_path, currentRun.target_ref);
    const refExisted = existingRefSha !== null;
    const expectedHead = existingRefSha ?? effectiveBaseSha;

    const candidateCommit = await createCandidateCommit({
      worktreePath,
      expectedHead,
      message: `orch(${plan.plan_id}/${task.id}): ${task.title}`,
    });

    // Persist durable integration_intent BEFORE git update-ref (verifying fencing_token — SEC-010)
    const intent = this.repo.createIntegrationIntent({
      runId,
      attemptId: attempt.attempt_id,
      fencingToken,
      targetRef: currentRun.target_ref,
      expectedHead,
      refExisted,
      candidateCommit,
    });

    await this.hooks?.onBeforeUpdateRef?.({
      runId,
      integrationId: intent.integration_id,
      candidateCommit,
      targetRef: currentRun.target_ref,
    });

    await updateRefConditional({
      repoPath: plan.repo_path,
      targetRef: currentRun.target_ref,
      candidateCommit,
      expectedHead,
      refExisted,
    });

    await this.hooks?.onAfterUpdateRef?.({
      runId,
      integrationId: intent.integration_id,
      candidateCommit,
      targetRef: currentRun.target_ref,
    });

    // Atomically confirm integration_intent COMMITTED + TaskRun APPROVED + outbox event
    const intStream = `run:${runId}`;
    const integrationOutbox: OutboxEventEnvelope = {
      schema_version: 1,
      event_id: generateUlid(),
      source_id: this.sourceId,
      stream: intStream,
      seq: this.repo.peekNextStreamSeq(intStream),
      epoch: null,
      occurred_at: new Date().toISOString(),
      fencing_token: fencingToken,
      provenance: {
        origin: 'system',
        integrity: 'verified',
        taint: 'clean',
        review: 'unreviewed',
        channel: 'uds_orchestrator',
      },
      event_type: 'integration.finished',
      payload: {
        integration_id: intent.integration_id,
        expected_head: expectedHead,
        candidate_commit: candidateCommit,
        target_ref: currentRun.target_ref,
        status: 'integrated',
      },
    };

    this.repo.finishAttempt({
      attemptId: attempt.attempt_id,
      status: 'COMPLETED',
      diffHash: gateResult.diffHash,
      countedAgainstRepair: false,
    });

    return this.repo.commitIntegrationAndApprove({
      integrationId: intent.integration_id,
      runId,
      expectedFencingToken: fencingToken,
      candidateCommit,
      outboxEnvelope: integrationOutbox,
    });
  }
}
