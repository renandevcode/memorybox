import { setTimeout as delay } from 'node:timers/promises';
import { QuotaSlots, validateConcurrency, type ConcurrencyLimits } from './worker-pool.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  WorkerQuestionSchema,
  isBlockingAutonomousDegradation,
  type CheckerMode,
  type CheckerResult,
  type CheckerVerdict,
  type GateStatus,
  type OutboxEventEnvelope,
  type PlanSpec,
  type PlanTask,
  type PrepareContextRequest,
  type PrepareContextResponse,
  type ProcessingPolicy,
  type Provider,
  type RiskLevel,
  type WorkerQuestion,
} from '@memorybox/contracts';
import {
  MAX_TRANSIENT_RETRY_ATTEMPTS,
  TRANSIENT_BACKOFF_SCHEDULE_MS,
  affinityModelKey,
  affinityPreference,
  buildCardHandoffNote,
  buildPlanBranchRef,
  formatCardCommitMessage,
  routingTaskClass,
  type AffinitySample,
  canConsumeRepairAttempt,
  checkPreExecutionBudgets,
  classifyDecisionLevel,
  classifyExecutionFailure,
  computeFailureFingerprint,
  computeLoopSignature,
  detectExecutionLoop,
  evaluateReviewDecision,
  generateUlid,
  getTransientBackoffDelayMs,
  resolveDecisionDeterministically,
  validateExogenousChecker,
  type ApprovedDecisionSnapshot,
  type ClassifiedExecutionFailure,
  type GateCatalog,
  type ModelIdentity,
  type TaskBudgets,
  type WorktreeFileChange,
  evaluateConsultPreflight,
  triageAutoUnlockForCheckerResult,
} from '@memorybox/orch-core';
import type {
  AttemptRecord,
  DecisionRecord,
  OrchestratorRepository,
  TaskRunRecord,
} from '@memorybox/orch-persistence';
import { redactText } from '@memorybox/redaction';
import { redactDeep } from './learning/redact.js';
import {
  DefaultCounterexampleExecutor,
  type CounterexampleExecutionResult,
  type CounterexampleExecutor,
} from './counterexample-runner.js';
import type { ContextCompilerPort } from './context-client.js';
import {
  runDeterministicGates,
  type DeterministicGateSuiteResult,
  type GateCheckOutcome,
} from './gate-runner.js';
import {
  CheckerPool,
  canFailOverChecker,
  type CheckerPoolPolicy,
  type QuotaAvailability,
} from './checker-pool.js';
import { runOrchDoctor, summarizeDoctorForBlockedReason, type DoctorReport } from './doctor.js';
import { SandboxUnavailableError, resolveSandboxEmptyDir } from './sandbox.js';
import {
  RepositoryUnavailableError,
  collectWorktreeChanges,
  createCandidateCommit,
  ensureDisposableWorktree,
  removeDisposableWorktree,
  resolveRefSha,
  resolveWorktreesRoot,
  updateRefConditional,
  withRepositoryIntegrationLock,
  rebaseDisjointCandidate,
} from './git-worktree.js';
import type { ProcessIdentity } from './proc-identity.js';
import type { OutboxDrainer } from './outbox-drainer.js';
import {
  publishCompletedPlanBranches,
  writeCardsBoardProjection,
  type BranchPublicationResult,
  type PlanPublicationOptions,
} from './publisher.js';
import { recoverOrchestratorState, type BootRecoveryReport } from './recovery.js';
import {
  runConditionalLevel2Resolution,
  runShadowConsultation,
  type ShadowArchitectPort,
} from './shadow-resolver.js';
import {
  prepareSkillGuidance,
  releaseSkillGuidance,
  type PreparedSkillGuidance,
} from './skill-packs.js';
import { ProcessSupervisor } from './supervisor.js';
import { deriveOrchestratorRepoId } from './uds-transport.js';
import { buildCheckpointRecordedEnvelope, isCheckpointEligible } from './checkpoint-outbox.js';
import { prospectiveDiffAuthorsFor, sanitizeModelIdentity } from './prospective-authors.js';

export type MakerOutcomeKind =
  | 'COMPLETED'
  | 'NEEDS_DECISION'
  | 'INFRA_FAILURE'
  | 'AUTH_ERROR'
  | 'INVALID_FLAG'
  | 'QUOTA_EXHAUSTED'
  | 'TIMEOUT_IDLE'
  | 'TIMEOUT_WALL'
  | 'CLI_ERROR';

export interface MakerInvocationContext {
  readonly orchestratorHome?: string;
  readonly plan: PlanSpec;
  readonly task: PlanTask;
  readonly cardNumber?: number;
  readonly previousCardHandoffNote?: string | null;
  readonly runId: string;
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly worktreePath: string;
  readonly artifactDir: string;
  readonly emptyRoDir: string;
  readonly baseSha: string;
  readonly compiledBriefing?: string;
  readonly skillGuidanceDir?: string;
  readonly snapshotId?: string;
  readonly previousGateFeedback: string | null;
  readonly previousDecisionFeedback: string | null;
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
  readonly workerQuestion?: WorkerQuestion;
  readonly retryAfterMs?: number;
}

export interface MakerExecutor {
  readonly modelIdentity: ModelIdentity;
  readonly name: string;
  readonly provider: Provider;
  readonly billingMode: string;
  inspectQuota?(): Promise<QuotaAvailability>;
  execute(ctx: MakerInvocationContext): Promise<MakerInvocationResult>;
}

export type CheckerOutcomeKind =
  | 'COMPLETED'
  | 'INFRA_FAILURE'
  | 'AUTH_ERROR'
  | 'INVALID_FLAG'
  | 'QUOTA_EXHAUSTED'
  | 'TIMEOUT_IDLE'
  | 'TIMEOUT_WALL'
  | 'CLI_ERROR'
  | 'RATE_LIMIT'
  | 'PROVIDER_UNAVAILABLE'
  | 'INFRA_TIMEOUT'
  | 'SANDBOX_VIOLATION'
  | 'INCOMPLETE_REVIEW';

/**
 * Exogenous Checker invocation context (`ORCHESTRATOR_SPEC §4`):
 * Structurally contains ONLY `PlanSpec`, `PlanTask`, altered file list, redacted real diff,
 * and deterministic `gate_runs` outputs — NEVER Maker self-justification prose.
 */
/** Registro da consulta exógena consultiva do HOLD de Nível 3 (F3.4). Nunca destrava. */
export interface AdvisoryConsultRecord {
  readonly status: 'DONE' | 'SKIPPED';
  readonly reason?: string;
  readonly estimateUsd?: number;
  readonly executionId?: string;
  readonly provider?: string;
  readonly verdict?: string;
  readonly summary?: string;
  readonly costUsd?: number;
  readonly durationMs?: number;
  readonly withinCap?: boolean;
}

function isInsideDir(dir: string, file: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(file));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function consultExecutionStatus(
  kind: CheckerOutcomeKind,
): 'EXITED' | 'TIMED_OUT' | 'INFRA_FAILURE' {
  if (kind === 'COMPLETED') return 'EXITED';
  if (kind === 'TIMEOUT_IDLE' || kind === 'TIMEOUT_WALL') return 'TIMED_OUT';
  return 'INFRA_FAILURE';
}

export interface CheckerInvocationContext {
  readonly orchestratorHome?: string;
  readonly plan: PlanSpec;
  readonly task: PlanTask;
  readonly runId: string;
  readonly attemptId: string;
  readonly worktreePath: string;
  readonly artifactDir: string;
  readonly emptyRoDir: string;
  readonly baseSha: string;
  readonly compiledBriefing?: string;
  readonly skillGuidanceDir?: string;
  readonly validationGuidance?: string;
  readonly snapshotId?: string;
  readonly changes: readonly WorktreeFileChange[];
  readonly diffRedacted: string;
  readonly gateRuns: readonly GateCheckOutcome[];
  readonly wallTimeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly supervisor: ProcessSupervisor;
  readonly onSpawned: (identity: ProcessIdentity) => void | Promise<void>;
  /** Consulta consultiva read-only (F3.4): effort fixo e sem ferramentas. */
  readonly consultMode?: { readonly effort: 'low' };
}

export interface CheckerInvocationResult {
  readonly outcome: CheckerOutcomeKind;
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
  readonly result?: CheckerResult;
  readonly summary: string;
  readonly retryAfterMs?: number;
  readonly operationalAlert?: boolean;
}

export interface CheckerExecutor {
  readonly modelIdentity: ModelIdentity;
  readonly name: string;
  readonly provider: Provider;
  readonly billingMode: string;
  inspectQuota?(): Promise<QuotaAvailability>;
  /** Honra `consultMode` (read-only). Só checkers com esta flag entram na consulta consultiva. */
  readonly supportsReadOnlyConsult?: boolean;
  review(ctx: CheckerInvocationContext): Promise<CheckerInvocationResult>;
}

export interface RunnerLifecycleHooks {
  readonly onStageEntered?: (info: {
    readonly stage:
      | 'PREPARING'
      | 'EXECUTING'
      | 'GATE_RUNNING'
      | 'REVIEWING'
      | 'BLOCKED_ON_DECISION'
      | 'INTEGRATING';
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
  readonly onDecisionOpened?: (decision: DecisionRecord) => void | Promise<void>;
  /**
   * Invoked immediately whenever a TaskRun enters `APPROVED`, `BLOCKED_ON_HUMAN`, or
   * `FAILED_TERMINAL` so out-of-band notifiers (e.g. Telegram) can alert without waiting for
   * periodic polling.
   */
  readonly onRunStateChanged?: (run: TaskRunRecord) => void | Promise<void>;
}

export const DEFAULT_DECISION_TTL_MS = 72 * 60 * 60 * 1000;
export const MAX_CONSECUTIVE_IDENTICAL_MAKER_CLI_ERRORS = 3;
export const MAX_CONSECUTIVE_IDENTICAL_CHECKER_CLI_ERRORS = 2;

export interface OrchestratorRunnerOptions {
  readonly repo: OrchestratorRepository;
  readonly orchestratorHome: string;
  readonly maker: MakerExecutor;
  readonly makers?: readonly MakerExecutor[];
  readonly concurrency?: ConcurrencyLimits;
  readonly affinity?: {
    readonly enabled: boolean;
    readonly replaySamples?: readonly AffinitySample[];
  };
  readonly checker?: CheckerExecutor;
  readonly checkerPool?: CheckerPoolPolicy;
  readonly onOperationalAlert?: (message: string) => void | Promise<void>;
  readonly contextClient?: ContextCompilerPort;
  readonly processingPolicy?: ProcessingPolicy;
  readonly repoId?: string;
  readonly tenantId?: string;
  readonly workspaceId?: string;
  readonly contextDeadlineMs?: number;
  readonly makerTokenBudget?: number;
  readonly checkerTokenBudget?: number;
  readonly shadowArchitect?: ShadowArchitectPort;
  /**
   * Level 2 LLM Resolver mode (`EXECUTION_PLAN.md` P3B):
   * - `'conditional_active'` (default): fail-closed; stays in shadow mode until `>= 20` audited
   *   shadow doubts with `0` severe errors exist, then resolves Level 2 doubts actively (max 2/WorkItem)
   *   with mandatory deterministic citation validation and circuit-breaker revocation on severe error.
   * - `'shadow_only'`: forces shadow-only observation regardless of shadow audit count.
   */
  readonly level2ResolverMode?: 'shadow_only' | 'conditional_active';
  readonly level2MinShadowDecisions?: number;
  readonly level2MaxActivePerWorkItem?: number;
  readonly outboxDrainer?: OutboxDrainer;
  readonly counterexampleExecutor?: CounterexampleExecutor;
  readonly catalog?: GateCatalog;
  readonly supervisor?: ProcessSupervisor;
  /**
   * Optional supervisor used EXCLUSIVELY for deterministic gates (`runDeterministicGates`).
   * Keeps Maker/Checker executors on the primary `supervisor` so gate-only bwrap wrappers
   * never nest `bwrap` inside `bwrap` or strip executor output.
   */
  readonly gateSupervisor?: ProcessSupervisor;
  /**
   * Optional empty read-only directory used as `--ro-bind` mask source. Defaults to
   * `resolveSandboxEmptyDir(orchestratorHome)` (a sibling outside `orchestratorHome`).
   */
  readonly emptyRoDir?: string;
  readonly holderId?: string;
  readonly sourceId?: string;
  readonly allowEmptyDiff?: boolean;
  /**
   * Explicit opt-in enabling `GATE_RUNNING -> INTEGRATING` without an exogenous Checker.
   * Defaults to `false` (strict P1B flow: `GATE_RUNNING -> REVIEWING -> INTEGRATING`).
   */
  readonly allowDirectIntegration?: boolean;
  /** Default TTL for opened human ApprovalChallenges (defaults to 72h). */
  readonly decisionTtlMs?: number;
  /**
   * Optional override for `orch doctor` diagnostics invoked on `ENVIRONMENT_ERROR` (0 retries).
   */
  readonly runDoctor?: () => Promise<DoctorReport> | DoctorReport;
  /**
   * Exponential backoff schedule for transient network/CLI failures before eligible failover
   * (defaults to `[10_000, 60_000, 300_000]` = 10s, 1m, 5m).
   */
  readonly transientBackoffMs?: readonly number[];
  /** Injectable sleep implementation for deterministic unit tests. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * Daemon-only plan publication (consolidated final review, `orch/*` push, idempotent PR
   * creation without merge, and max 3 handoff memory proposals).
   */
  readonly publication?: PlanPublicationOptions;
  readonly hooks?: RunnerLifecycleHooks;
}

export interface OrchestratorRunSummary {
  readonly recovery: BootRecoveryReport;
  readonly processedRuns: readonly string[];
  readonly finalRuns: readonly TaskRunRecord[];
  readonly publications?: readonly BranchPublicationResult[];
}

function getTaskBudgets(task: PlanTask): TaskBudgets {
  return {
    max_repair_attempts: task.max_repair_attempts,
    max_wall_ms: task.max_wall_minutes * 60_000,
    max_idle_ms: task.max_idle_minutes * 60_000,
    max_model_calls: task.max_model_calls,
  };
}

function toRiskLevel(value: number | undefined): RiskLevel {
  if (value === 0 || value === 1 || value === 2 || value === 3) {
    return value;
  }
  return 1;
}

/**
 * Each dispatched worker follows the durable task state machine:
 * `RECOVERING (boot) -> QUEUED/RETRY_QUEUED -> CLAIMED -> PREPARING -> EXECUTING`
 *   -> `NEEDS_DECISION` -> `BLOCKED_ON_DECISION` -> Deterministic Resolver (`RETRY_QUEUED`) or `BLOCKED_ON_HUMAN`
 *   -> `GATE_RUNNING` -> `REVIEWING` (Exogenous Checker, SEC-006) -> `INTEGRATING` -> `APPROVED`.
 * When a task enters `BLOCKED_ON_HUMAN`, the scheduler skips it and advances to the next ready
 * independent task in the plan.
 */
export class OrchestratorRunner {
  private readonly repo: OrchestratorRepository;
  private readonly orchestratorHome: string;
  private readonly maker: MakerExecutor;
  private readonly makers: readonly MakerExecutor[];
  private readonly flexibleMakers: boolean;
  private readonly concurrency: ConcurrencyLimits;
  private readonly quotaSlots: QuotaSlots;
  private readonly affinity: OrchestratorRunnerOptions['affinity'];
  private readonly inFlight = new Set<string>();
  private dispatching?: Promise<readonly string[]>;
  private providerOverride?: {
    readonly allowedProviders: readonly string[];
    readonly excludedProviders: readonly string[];
    readonly preferredOrder: readonly string[];
  };
  private readonly checker?: CheckerExecutor;
  private readonly checkerPool?: CheckerPool;
  private readonly onOperationalAlert?: OrchestratorRunnerOptions['onOperationalAlert'];
  private readonly contextClient?: ContextCompilerPort;
  private readonly processingPolicy?: ProcessingPolicy;
  private readonly repoIdOverride?: string;
  private readonly tenantId?: string;
  private readonly workspaceId: string;
  private readonly contextDeadlineMs: number;
  private readonly makerTokenBudget: number;
  private readonly checkerTokenBudget: number;
  private readonly shadowArchitect?: ShadowArchitectPort;
  private readonly level2ResolverMode: 'shadow_only' | 'conditional_active';
  private readonly level2MinShadowDecisions?: number;
  private readonly level2MaxActivePerWorkItem?: number;
  private readonly outboxDrainer?: OutboxDrainer;
  private readonly counterexampleExecutor: CounterexampleExecutor;
  private readonly catalog?: GateCatalog;
  private readonly supervisor: ProcessSupervisor;
  private readonly gateSupervisor: ProcessSupervisor;
  private readonly emptyRoDirOverride?: string;
  private readonly holderId: string;
  private readonly sourceId: string;

  /**
   * F3.2: builds a `checkpoint.recorded` envelope for an atomic outbox write in the same
   * transaction as the TaskRun transition. Returns undefined (no emission) unless the plan has a
   * WorkItem and the explicit processing policy allows external transmission.
   */
  private checkpointOutbox(input: {
    readonly runId: string;
    readonly fencingToken: number | undefined;
    readonly workItemId: string | undefined;
    readonly toState: string;
  }): OutboxEventEnvelope | undefined {
    if (input.workItemId === undefined) return undefined;
    if (!isCheckpointEligible({ policy: this.processingPolicy, classification: 'project' })) {
      return undefined;
    }
    return buildCheckpointRecordedEnvelope({
      sourceId: this.sourceId,
      runId: input.runId,
      workItemId: input.workItemId,
      checkpointId: generateUlid(),
      seq: this.repo.peekNextStreamSeq(`run:${input.runId}`),
      ...(input.fencingToken !== undefined ? { fencingToken: input.fencingToken } : {}),
      occurredAt: new Date().toISOString(),
      summary: `Run entrou em ${input.toState}; retomar pelo estado persistido.`,
      nextSteps: [],
    });
  }
  private readonly allowEmptyDiff: boolean;
  private readonly allowDirectIntegration: boolean;
  private readonly decisionTtlMs: number;
  private readonly runDoctorFn: () => Promise<DoctorReport> | DoctorReport;
  private readonly transientBackoffMs: readonly number[];
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly publicationOptions?: PlanPublicationOptions;
  private readonly lastPublications: BranchPublicationResult[] = [];
  private readonly hooks?: RunnerLifecycleHooks;
  private readonly shadowErrors: unknown[] = [];
  private readonly pendingShadowPromises = new Set<Promise<void>>();

  constructor(options: OrchestratorRunnerOptions) {
    this.repo = options.repo;
    this.orchestratorHome = options.orchestratorHome;
    this.maker = options.maker;
    this.makers = options.makers ?? [options.maker];
    this.flexibleMakers = options.makers !== undefined;
    if (this.makers.length === 0) throw new Error('Maker pool must not be empty');
    this.concurrency = validateConcurrency(options.concurrency ?? { global: 1, perQuotaPool: 1 });
    this.quotaSlots = new QuotaSlots(this.concurrency);
    this.affinity = options.affinity;
    this.checker = options.checker;
    this.checkerPool = options.checkerPool && new CheckerPool(options.repo, options.checkerPool);
    this.onOperationalAlert = options.onOperationalAlert;
    this.contextClient = options.contextClient;
    this.processingPolicy = options.processingPolicy;
    this.repoIdOverride = options.repoId;
    this.tenantId = options.tenantId;
    this.workspaceId = options.workspaceId ?? 'local';
    this.contextDeadlineMs = options.contextDeadlineMs ?? 300;
    this.makerTokenBudget = options.makerTokenBudget ?? 4000;
    this.checkerTokenBudget = options.checkerTokenBudget ?? 1500;
    this.shadowArchitect = options.shadowArchitect;
    this.level2ResolverMode = options.level2ResolverMode ?? 'conditional_active';
    this.level2MinShadowDecisions = options.level2MinShadowDecisions;
    this.level2MaxActivePerWorkItem = options.level2MaxActivePerWorkItem;
    this.outboxDrainer = options.outboxDrainer;
    this.counterexampleExecutor =
      options.counterexampleExecutor ?? new DefaultCounterexampleExecutor();
    this.catalog = options.catalog;
    this.supervisor = options.supervisor ?? new ProcessSupervisor();
    this.gateSupervisor = options.gateSupervisor ?? this.supervisor;
    this.emptyRoDirOverride = options.emptyRoDir;
    this.holderId = options.holderId ?? `orch-${process.pid}`;
    this.sourceId = options.sourceId ?? 'orchestrator';
    this.allowEmptyDiff = options.allowEmptyDiff ?? false;
    this.allowDirectIntegration = options.allowDirectIntegration ?? false;
    this.decisionTtlMs = options.decisionTtlMs ?? DEFAULT_DECISION_TTL_MS;
    this.runDoctorFn =
      options.runDoctor ?? (() => runOrchDoctor({ orchestratorHome: this.orchestratorHome }));
    this.transientBackoffMs = options.transientBackoffMs ?? TRANSIENT_BACKOFF_SCHEDULE_MS;
    this.sleepFn =
      options.sleep ??
      (async (ms, signal) => {
        if (ms <= 0 || signal?.aborted) return;
        await delay(ms, undefined, { signal }).catch((err: unknown) => {
          if (!signal?.aborted) throw err;
        });
      });
    this.publicationOptions = options.publication;
    this.hooks = options.hooks;
  }

  hasActiveWork(): boolean {
    return this.inFlight.size > 0 || this.repo.listActiveTaskRuns().length > 0;
  }

  private async diagnoseEnvironmentFailure(
    classified: ClassifiedExecutionFailure,
    rawSummary: string,
  ): Promise<{ readonly blockedReason: string; readonly doctorReport: DoctorReport | null }> {
    let doctorReport: DoctorReport | null = null;
    try {
      doctorReport = await this.runDoctorFn();
    } catch {
      doctorReport = null;
    }
    const doctorNote =
      doctorReport !== null && !doctorReport.ok
        ? ` | Diagnóstico: ${summarizeDoctorForBlockedReason(doctorReport)}`
        : '';
    const blockedReason = redactText(
      `[ENVIRONMENT_ERROR:${classified.reasonCode}] ${rawSummary} | Conserto: ${classified.suggestedFix}${doctorNote}`,
    ).redacted.slice(0, 700);
    return { blockedReason, doctorReport };
  }

  setCheckerProviderPolicy(input: {
    readonly allowedProviders: readonly string[];
    readonly excludedProviders: readonly string[];
    readonly preferredOrder: readonly string[];
  }): void {
    this.providerOverride = input;
  }

  private refreshProviderPolicy(): void {
    const policy = this.repo.getProviderPolicy();
    if (policy.updated_at !== null) {
      this.setCheckerProviderPolicy({
        allowedProviders: policy.allowed_providers,
        excludedProviders: policy.excluded_providers,
        preferredOrder: policy.preferred_order,
      });
    }
  }

  private overrideAllows(executor: MakerExecutor | CheckerExecutor): boolean {
    const provider = executor.modelIdentity.model_provider;
    const override = this.providerOverride;
    return (
      override === undefined ||
      ((override.allowedProviders.length === 0 || override.allowedProviders.includes(provider)) &&
        !override.excludedProviders.includes(provider))
    );
  }

  private orderProviders<T extends MakerExecutor | CheckerExecutor>(
    items: readonly T[],
    context?: {
      readonly role: AffinitySample['role'];
      readonly plan: PlanSpec;
      readonly task: PlanTask;
    },
  ): T[] {
    const order = this.providerOverride?.preferredOrder ?? [];
    const rank = (item: T) => {
      const index = order.indexOf(item.modelIdentity.model_provider);
      return index < 0 ? order.length : index;
    };
    const ordered = [...items].sort((a, b) => rank(a) - rank(b));
    if (!this.affinity?.enabled || context === undefined || ordered.length < 2) return ordered;
    const live: AffinitySample[] = this.repo
      .listAffinityReceipts(context.plan.repo_path)
      .map((row) => ({
        role: row.role,
        taskClass: routingTaskClass(this.repo.getPlanTask(row.plan_id, row.task_id)),
        modelKey: affinityModelKey(row),
        completedAt: row.finished_at,
        firstPass: row.first_pass === 1,
        costUsd: row.cost_usd > 0 ? row.cost_usd : null,
      }));
    const unranked = ordered.filter((item) => rank(item) === order.length);
    const winner = affinityPreference({
      role: context.role,
      taskClass: routingTaskClass(context.task),
      modelKeys: unranked.map((item) => affinityModelKey(item.modelIdentity)),
      samples: [...live, ...(this.affinity.replaySamples ?? [])],
    });
    return ordered.sort(
      (a, b) =>
        rank(a) - rank(b) ||
        Number(affinityModelKey(b.modelIdentity) === winner) -
          Number(affinityModelKey(a.modelIdentity) === winner),
    );
  }

  private buildContextRequest(input: {
    readonly plan: PlanSpec;
    readonly task: PlanTask;
    readonly runId: string;
    readonly attemptId: string;
    readonly executionId: string;
    readonly baseSha: string;
    readonly role: 'maker' | 'checker';
    readonly provider: Provider;
    readonly tokenBudget: number;
  }): PrepareContextRequest {
    const repoId = this.repoIdOverride ?? deriveOrchestratorRepoId(input.plan.repo_path);
    const workItemId = input.plan.work_item_id ?? generateUlid();
    const policy: ProcessingPolicy = this.processingPolicy ?? {
      allowed_providers: [],
      local_only: false,
      external_transmission_allowed: true,
    };
    return {
      schema_version: 1,
      principal: {
        principal_type: 'orchestrator',
        principal_id: this.holderId,
        ...(this.tenantId !== undefined ? { tenant_id: this.tenantId } : {}),
        workspace_id: this.workspaceId,
      },
      execution: {
        orchestrator_id: this.holderId,
        plan_id: input.plan.plan_id,
        task_id: input.task.id,
        run_id: input.runId,
        attempt_id: input.attemptId,
        execution_id: input.executionId,
        role: input.role,
        provider: input.provider,
      },
      work_item: {
        work_item_id: workItemId,
        workspace_id: this.workspaceId,
        repo_id: repoId,
        epoch: null,
        title: input.task.title,
        touches_paths: [...input.task.touches_paths],
      },
      objective: input.task.objective,
      acceptance_criteria: input.task.acceptance.map((check) => check.description ?? check.cmd),
      repository: {
        base_sha: input.baseSha,
        touches_paths: [...input.task.touches_paths],
      },
      token_budget: input.tokenBudget,
      deadline_ms: this.contextDeadlineMs,
      processing_policy: policy,
    };
  }

  private recordContextExposures(input: {
    readonly runId: string;
    readonly executionId: string;
    readonly role: 'maker' | 'checker';
    readonly provider: Provider;
    readonly response: PrepareContextResponse;
  }): void {
    if (input.response.fact_ids.length === 0) {
      return;
    }
    const approxTotalTokens = Math.ceil(Buffer.byteLength(input.response.briefing, 'utf8') / 3.5);
    const perFactTokens = Math.max(
      1,
      Math.floor(approxTotalTokens / Math.max(1, input.response.fact_ids.length)),
    );
    for (const factId of input.response.fact_ids) {
      this.repo.recordMemoryExposure({
        runId: input.runId,
        exposure: {
          execution_id: input.executionId,
          snapshot_id: input.response.snapshot_id,
          fact_id: factId,
          fact_version: 1,
          reason: `context.compile:${input.role}`,
          estimated_tokens: perFactTokens,
          model: input.provider,
          exposure: 'injected',
        },
      });
    }
  }

  private async resolveEffectiveBaseSha(
    plan: PlanSpec,
    task: PlanTask,
    allPlanRuns: readonly TaskRunRecord[],
  ): Promise<string> {
    if (allPlanRuns.some((r) => r.integrated_commit !== null)) {
      const card = this.repo.getPlanCardByTask(plan.plan_id, task.id);
      if (card?.branch_name) {
        const branchTip = await resolveRefSha(plan.repo_path, buildPlanBranchRef(card.branch_name));
        if (branchTip !== null) {
          return branchTip;
        }
      }
    }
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

  private async notifyIfTerminalOrBlocked(run: TaskRunRecord): Promise<void> {
    if (
      run.state === 'APPROVED' ||
      run.state === 'BLOCKED_ON_HUMAN' ||
      run.state === 'FAILED_TERMINAL'
    ) {
      await this.hooks?.onRunStateChanged?.(run);
    }
  }

  private countConsecutiveIdenticalMakerInfraFailures(runId: string, fingerprint: string): number {
    const events = this.repo.listEvents(runId);
    let lastResumeAt: string | null = null;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (events[i]?.event_type === 'run.resume_requested') {
        lastResumeAt = events[i]!.created_at;
        break;
      }
    }
    const attempts = this.repo
      .listAttempts(runId)
      .filter(
        (att) => att.role === 'maker' && (lastResumeAt === null || att.started_at >= lastResumeAt),
      );
    let count = 0;
    for (let i = attempts.length - 1; i >= 0; i -= 1) {
      const att = attempts[i]!;
      if (
        att.status === 'FAILED' &&
        att.counted_against_repair === 0 &&
        att.failure_fingerprint === fingerprint
      ) {
        count += 1;
      } else {
        break;
      }
    }
    return count;
  }

  private countConsecutiveMakerInfraFailures(runId: string): number {
    const events = this.repo.listEvents(runId);
    let lastResumeAt: string | null = null;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (events[i]?.event_type === 'run.resume_requested') {
        lastResumeAt = events[i]!.created_at;
        break;
      }
    }
    const attempts = this.repo
      .listAttempts(runId)
      .filter(
        (att) => att.role === 'maker' && (lastResumeAt === null || att.started_at >= lastResumeAt),
      );
    let count = 0;
    for (let i = attempts.length - 1; i >= 0; i -= 1) {
      const att = attempts[i]!;
      if (att.status === 'FAILED' && att.counted_against_repair === 0) {
        count += 1;
      } else {
        break;
      }
    }
    return count;
  }

  private readyRuns(planId?: string, runId?: string): TaskRunRecord[] {
    const runs =
      runId !== undefined
        ? [this.repo.getTaskRun(runId)].filter(
            (run): run is TaskRunRecord =>
              run !== null && (planId === undefined || run.plan_id === planId),
          )
        : this.repo.listTaskRuns(planId);
    const planRunsCache = new Map<string, readonly TaskRunRecord[]>();
    const approved = new Map<string, Set<string>>();
    const collectApproved = (targetPlanId: string): Set<string> => {
      const existing = approved.get(targetPlanId);
      if (existing !== undefined) return existing;
      const planRuns = planRunsCache.get(targetPlanId) ?? this.repo.listTaskRuns(targetPlanId);
      planRunsCache.set(targetPlanId, planRuns);
      const tasks = new Set<string>();
      for (const r of planRuns) {
        if (r.state === 'APPROVED') tasks.add(r.task_id);
      }
      approved.set(targetPlanId, tasks);
      return tasks;
    };
    const eligible = runs.filter((run) => {
      if (
        this.inFlight.has(run.run_id) ||
        !['QUEUED', 'RETRY_QUEUED', 'WAITING_CAPACITY', 'WAITING_QUOTA'].includes(run.state)
      )
        return false;
      return this.repo
        .getPlanTask(run.plan_id, run.task_id)
        .depends_on.every((depId) => collectApproved(run.plan_id).has(depId));
    });
    const cardOrderCache = new Map<string, Map<string, number>>();
    const getCardNumber = (targetPlanId: string, targetTaskId: string): number => {
      let map = cardOrderCache.get(targetPlanId);
      if (map === undefined) {
        map = new Map(
          this.repo.listPlanCards(targetPlanId).map((card) => [card.task_id, card.card_number]),
        );
        cardOrderCache.set(targetPlanId, map);
      }
      return map.get(targetTaskId) ?? Number.MAX_SAFE_INTEGER;
    };
    return eligible.sort((a, b) => {
      if (a.plan_id !== b.plan_id) return a.plan_id.localeCompare(b.plan_id);
      return getCardNumber(a.plan_id, a.task_id) - getCardNumber(b.plan_id, b.task_id);
    });
  }

  private planCheckerMode(planId: string): CheckerMode {
    return this.repo.getPlanSpec(planId).checker_mode ?? 'exogenous';
  }

  private eligibleMakers(run: TaskRunRecord): MakerExecutor[] {
    const plan = this.repo.getPlanSpec(run.plan_id);
    const checkerMode: CheckerMode = plan.checker_mode ?? 'exogenous';
    return this.orderProviders(
      this.makers.filter(
        (maker) =>
          this.providerAllowed(maker) &&
          (!this.flexibleMakers || this.overrideAllows(maker)) &&
          (this.allowDirectIntegration ||
            this.checkerPool === undefined ||
            this.checkerCandidates(this.prospectiveDiffAuthors(run, maker), checkerMode).length >
              0),
      ),
      {
        role: 'maker',
        plan,
        task: this.repo.getPlanTask(run.plan_id, run.task_id),
      },
    );
  }

  private poolCoolingDown(pool: string, now = Date.now()): boolean {
    const resumeAt = this.repo.getProviderHealth('quota-pool:' + pool)?.resume_at;
    return resumeAt != null && Date.parse(resumeAt) > now;
  }

  private async makerAvailable(maker: MakerExecutor): Promise<boolean> {
    const pool = maker.modelIdentity.quota_pool_id;
    if (!this.quotaSlots.available(pool)) return false;
    const key = 'quota-pool:' + pool;
    const now = Date.now();
    if (this.poolCoolingDown(pool, now)) return false;
    const legacy = this.flexibleMakers ? null : this.repo.getProviderHealth(maker.provider);
    if (legacy?.resume_at && Date.parse(legacy.resume_at) > now) return false;
    const quota = await maker.inspectQuota?.();
    if (quota?.status !== 'exhausted') return true;
    this.repo.recordProviderFailure({
      provider: key,
      errorKind: 'QUOTA_EXHAUSTED',
      cooldownMs: Math.max(1_000, (quota.resetAt ?? now + 60_000) - now),
    });
    return false;
  }

  private async dispatchWorker(run: TaskRunRecord): Promise<
    | {
        readonly maker: MakerExecutor;
        readonly release: () => void;
      }
    | undefined
  > {
    const waiting = run.state === 'WAITING_QUOTA' || run.state === 'WAITING_CAPACITY';
    const checkerMode = this.planCheckerMode(run.plan_id);
    if (run.pending_review_hash !== null) {
      const candidates = this.checkerCandidates(this.repo.listDiffAuthors(run.run_id), checkerMode);
      if (candidates.length > 0 && !(await this.hasCheckerCapacity(candidates))) return undefined;
      if (this.repo.getTaskRun(run.run_id)?.state !== run.state) return undefined;
      this.resumeCapacity(run);
      return { maker: this.maker, release: () => undefined };
    }

    const candidates = this.eligibleMakers(run);
    if (candidates.length === 0) {
      if (waiting) this.resumeCapacity(run);
      if (
        this.repo.getTaskRun(run.run_id)?.state ===
        (waiting ? (run.capacity_resume_state ?? 'RETRY_QUEUED') : run.state)
      ) {
        const blocked = this.repo.transitionTaskRun({
          runId: run.run_id,
          toState: 'BLOCKED_ON_HUMAN',
          eventType: 'workers.ineligible',
          updates: {
            blocked_reason:
              checkerMode === 'same_provider_clean_session'
                ? 'No permitted Maker with an eligible clean-session Checker'
                : 'No permitted Maker with an eligible exogenous Checker (SEC-006)',
            last_deny_cause: this.makers.some((maker) => this.providerAllowed(maker))
              ? null
              : 'AUTHORIZATION_UNAVAILABLE',
          },
        });
        await this.notifyIfTerminalOrBlocked(blocked);
      }
      return undefined;
    }
    for (const maker of candidates) {
      if (!(await this.makerAvailable(maker))) continue;
      if (
        this.checkerPool &&
        !this.allowDirectIntegration &&
        !(await this.hasCheckerCapacity(
          this.checkerCandidates(this.prospectiveDiffAuthors(run, maker), checkerMode),
          false,
        ))
      )
        continue;
      if (this.repo.getTaskRun(run.run_id)?.state !== run.state) return undefined;
      this.refreshProviderPolicy();
      if (
        (this.flexibleMakers && !this.overrideAllows(maker)) ||
        this.poolCoolingDown(maker.modelIdentity.quota_pool_id)
      )
        continue;
      const release = this.quotaSlots.reserve(maker.modelIdentity.quota_pool_id);
      if (release === undefined) continue;
      this.resumeCapacity(run);
      return { maker, release };
    }
    if (!waiting && this.repo.getTaskRun(run.run_id)?.state === run.state) {
      this.repo.transitionTaskRun({
        runId: run.run_id,
        toState: 'WAITING_CAPACITY',
        outboxEnvelope: this.checkpointOutbox({
          runId: run.run_id,
          fencingToken: undefined,
          workItemId: run.work_item_id ?? undefined,
          toState: 'WAITING_CAPACITY',
        }),
        eventType: 'workers.waiting_capacity',
        updates: {
          capacity_resume_state: run.state === 'QUEUED' ? 'QUEUED' : 'RETRY_QUEUED',
        },
      });
    }
    return undefined;
  }

  private resumeCapacity(run: TaskRunRecord): void {
    if (run.state !== 'WAITING_CAPACITY' && run.state !== 'WAITING_QUOTA') return;
    this.repo.transitionTaskRun({
      runId: run.run_id,
      toState: run.capacity_resume_state ?? 'RETRY_QUEUED',
      eventType: 'workers.capacity_restored',
      updates: {
        capacity_resume_state: null,
        capacity_wait_ms:
          run.capacity_wait_ms + Math.max(0, Date.now() - Date.parse(run.updated_at)),
        blocked_reason: null,
      },
    });
  }

  private async hasCheckerCapacity(
    candidates: readonly CheckerExecutor[],
    requireSlot = true,
  ): Promise<boolean> {
    for (const candidate of candidates) {
      if (
        (!requireSlot || this.quotaSlots.available(candidate.modelIdentity.quota_pool_id)) &&
        (this.checkerPool === undefined || (await this.checkerPool.available(candidate)))
      )
        return true;
    }
    return false;
  }

  private checkerCandidates(
    diffAuthors: readonly (string | null)[],
    checkerMode: CheckerMode = 'exogenous',
  ): readonly CheckerExecutor[] {
    const candidates =
      this.checkerPool?.eligible(diffAuthors, checkerMode) ?? (this.checker ? [this.checker] : []);
    return this.orderProviders(
      candidates.filter(
        (candidate) =>
          this.overrideAllows(candidate) &&
          this.providerAllowed(candidate) &&
          validateExogenousChecker({
            candidate: sanitizeModelIdentity(candidate.modelIdentity),
            diffAuthors,
            checkerMode,
          }).eligible,
      ),
    );
  }

  private providerAllowed(executor: CheckerExecutor | MakerExecutor): boolean {
    const policy = this.processingPolicy;
    if (!policy) return true;
    const provider = executor.provider.trim().toLowerCase();
    const local =
      provider.startsWith('local:') ||
      provider.startsWith('ollama:') ||
      provider.startsWith('fake');
    return (
      (local || (!policy.local_only && policy.external_transmission_allowed)) &&
      (policy.allowed_providers.length === 0 ||
        policy.allowed_providers.includes(executor.provider)) &&
      (policy.allowed_models === undefined ||
        policy.allowed_models.includes(executor.modelIdentity.model_id))
    );
  }

  private prospectiveDiffAuthors(run: TaskRunRecord, maker: MakerExecutor): (string | null)[] {
    return prospectiveDiffAuthorsFor({
      authors: this.repo.listDiffAuthors(run.run_id),
      pendingReviewHash: run.pending_review_hash,
      makerIdentity: maker.modelIdentity,
    });
  }

  /**
   * Waits for all in-flight non-blocking shadow consultations to finish persisting.
   */
  async flushPendingShadowConsultations(): Promise<void> {
    await Promise.all(this.pendingShadowPromises);
    if (this.shadowErrors.length > 0) {
      throw new AggregateError(this.shadowErrors.splice(0), 'Failed to persist shadow audits');
    }
  }

  private scheduleShadowConsultation(input: {
    readonly plan: PlanSpec;
    readonly task: PlanTask;
    readonly runId: string;
    readonly decisionId: string;
    readonly question: WorkerQuestion;
    readonly riskLevel: RiskLevel;
    readonly worktreePath: string | null;
    readonly approvedDecisions: readonly ApprovedDecisionSnapshot[];
  }): void {
    if (this.shadowArchitect === undefined || input.riskLevel !== 2) {
      return;
    }
    const architect = this.shadowArchitect;
    const promise = runShadowConsultation({
      repo: this.repo,
      architect,
      plan: input.plan,
      task: input.task,
      runId: input.runId,
      decisionId: input.decisionId,
      question: input.question,
      riskLevel: input.riskLevel,
      worktreePath: input.worktreePath,
      approvedDecisions: input.approvedDecisions,
    })
      .then(() => undefined)
      .catch((error: unknown) => {
        this.shadowErrors.push(error);
      });

    this.pendingShadowPromises.add(promise);
    void promise.finally(() => {
      this.pendingShadowPromises.delete(promise);
    });
  }

  private recordTerminalOutcome(finalRun: TaskRunRecord, fallbackExecutionId?: string): void {
    if (finalRun.state !== 'APPROVED' && finalRun.state !== 'FAILED_TERMINAL') {
      return;
    }
    const executions = this.repo.listExecutions(finalRun.run_id);
    const gateRuns = this.repo.listGateRuns(finalRun.run_id);
    const reviews = this.repo.listReviews(finalRun.run_id);
    const attempts = this.repo.listAttempts(finalRun.run_id);

    const lastExecution = executions[executions.length - 1];
    const executionId =
      lastExecution?.execution_id ?? fallbackExecutionId ?? `exec_none_${finalRun.run_id}`;

    let inputTokens = 0;
    let outputTokens = 0;
    let totalCostUsd = 0;
    let durationMs = 0;
    for (const exec of executions) {
      inputTokens += exec.input_tokens;
      outputTokens += exec.output_tokens;
      totalCostUsd += exec.cost_usd;
      durationMs += exec.duration_ms;
    }
    if (totalCostUsd === 0 && finalRun.estimated_cost_usd > 0) {
      totalCostUsd = finalRun.estimated_cost_usd;
    }

    const fingerprintsSet = new Set<string>();
    for (const gate of gateRuns) {
      if (gate.failure_fingerprint !== null && gate.failure_fingerprint.length > 0) {
        fingerprintsSet.add(gate.failure_fingerprint);
      }
    }
    for (const att of attempts) {
      if (att.failure_fingerprint !== null && att.failure_fingerprint.length > 0) {
        fingerprintsSet.add(att.failure_fingerprint);
      }
    }

    const integrated = finalRun.state === 'APPROVED' && finalRun.integrated_commit !== null;
    const lastGate = gateRuns[gateRuns.length - 1];
    const gateStatus: GateStatus = integrated ? 'passed' : (lastGate?.status ?? 'failed');

    const lastReview = reviews[reviews.length - 1];
    const checkerVerdict: CheckerVerdict =
      lastReview?.verdict ??
      (integrated && this.allowDirectIntegration ? 'APPROVED' : 'UNAVAILABLE');

    this.repo.recordVerifiedOutcome({
      runId: finalRun.run_id,
      planId: finalRun.plan_id,
      taskId: finalRun.task_id,
      costUsd: totalCostUsd,
      outcome: {
        execution_id: executionId,
        gate_status: gateStatus,
        failure_fingerprints: Array.from(fingerprintsSet),
        checker_verdict: checkerVerdict,
        repair_count: finalRun.repair_attempts_used,
        integrated,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        duration_ms: durationMs,
        first_pass_provisional: integrated && finalRun.repair_attempts_used === 0,
      },
    });
  }

  async runAll(options?: {
    readonly planId?: string;
    readonly runId?: string;
    readonly maxIterations?: number;
  }): Promise<OrchestratorRunSummary> {
    const recovery = await recoverOrchestratorState({
      repo: this.repo,
      orchestratorHome: this.orchestratorHome,
      planId: options?.planId,
      runId: options?.runId,
      sourceId: this.sourceId,
    });

    for (const rec of recovery.recoveredRuns) {
      const recoveredRun = this.repo.getTaskRun(rec.runId);
      if (recoveredRun !== null) {
        await this.notifyIfTerminalOrBlocked(recoveredRun);
      }
    }

    this.lastPublications.length = 0;
    const processedRuns = await this.dispatchQueue(options);
    await this.outboxDrainer?.drainOnce();

    const finalRuns =
      options?.runId !== undefined
        ? [this.repo.getTaskRun(options.runId)].filter((run): run is TaskRunRecord => run !== null)
        : this.repo.listTaskRuns(options?.planId);

    return {
      recovery,
      processedRuns,
      finalRuns,
      ...(this.lastPublications.length > 0 ? { publications: [...this.lastPublications] } : {}),
    };
  }

  dispatchQueue(options?: {
    readonly planId?: string;
    readonly runId?: string;
    readonly maxIterations?: number;
    readonly signal?: AbortSignal;
  }): Promise<readonly string[]> {
    this.dispatching ??= this.dispatchBatch(options).finally(() => {
      this.dispatching = undefined;
    });
    return this.dispatching;
  }

  private async dispatchBatch(options?: {
    readonly planId?: string;
    readonly runId?: string;
    readonly maxIterations?: number;
    readonly signal?: AbortSignal;
  }): Promise<readonly string[]> {
    const processed: string[] = [];
    const workers = new Map<string, Promise<void>>();
    const errors: unknown[] = [];
    const max = options?.maxIterations ?? 100;
    let completed = 0;
    try {
      while (!options?.signal?.aborted && errors.length === 0 && processed.length < max) {
        const initialCompletions = completed;
        this.refreshProviderPolicy();
        for (const run of this.readyRuns(options?.planId, options?.runId)) {
          if (
            workers.size >= this.concurrency.global ||
            processed.length >= max ||
            options?.signal?.aborted ||
            errors.length > 0
          )
            break;
          const worker = await this.dispatchWorker(run);
          if (worker === undefined) continue;
          if (options?.signal?.aborted || errors.length > 0) {
            worker.release();
            break;
          }
          this.inFlight.add(run.run_id);
          processed.push(run.run_id);
          const pending = this.executeSingleAttemptCycle(run.run_id, worker, options?.signal)
            .then(
              () => undefined,
              (error: unknown) => {
                errors.push(error);
              },
            )
            .finally(() => {
              worker.release();
              this.inFlight.delete(run.run_id);
              workers.delete(run.run_id);
              completed++;
            });
          workers.set(run.run_id, pending);
        }
        if (workers.size > 0) {
          await Promise.race(workers.values());
        } else if (completed === initialCompletions) {
          break;
        }
      }
    } finally {
      await Promise.all(workers.values());
      await this.flushPendingShadowConsultations();
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'Parallel task execution failed');
    return processed;
  }

  private prepareExecutionSkills(plan: PlanSpec, adapter: string, executionId: string) {
    return prepareSkillGuidance({
      plan,
      adapter,
      contextClient: this.contextClient,
      directory: path.join(this.orchestratorHome, 'skill-mounts', executionId),
    });
  }

  private blockOnSkillError(runId: string, fencingToken: number, error: unknown): TaskRunRecord {
    this.repo.releaseLease(runId, fencingToken);
    return this.repo.transitionTaskRun({
      runId,
      toState: 'BLOCKED_ON_HUMAN',
      expectedFencingToken: fencingToken,
      eventType: 'skills.resolution_blocked',
      updates: {
        blocked_reason: redactText(
          'Skill Pack verification failed: ' +
            (error instanceof Error ? error.message : String(error)),
        ).redacted,
      },
    });
  }

  private async runMaker(input: {
    readonly maker: MakerExecutor;
    readonly runId: string;
    readonly plan: PlanSpec;
    readonly task: PlanTask;
    readonly budgets: TaskBudgets;
    readonly taskEffectiveRiskLevel: RiskLevel;
    readonly claimedRun: TaskRunRecord;
    readonly fencingToken: number;
    readonly effectiveBaseSha: string;
    readonly worktreePath: string;
    readonly emptyRoDir: string;
    readonly signal?: AbortSignal;
  }): Promise<
    | TaskRunRecord
    | {
        readonly attempt: AttemptRecord;
        readonly executionId: string;
        readonly attemptArtifactDir: string;
      }
  > {
    const {
      maker,
      runId,
      plan,
      task,
      budgets,
      taskEffectiveRiskLevel,
      claimedRun,
      fencingToken,
      effectiveBaseSha,
      worktreePath,
      emptyRoDir,
    } = input;
    const currentCard = this.repo.getPlanCardByTask(plan.plan_id, task.id);
    const previousCardHandoff = this.repo.getLatestPreviousCardHandoffNote(plan.plan_id, task.id);
    const approvedHash = claimedRun.last_diff_hash;
    let retainApprovedCandidate = false;
    try {
      retainApprovedCandidate =
        approvedHash !== null &&
        claimedRun.base_sha === effectiveBaseSha &&
        this.repo.hasApprovedAgentInstructionDiff(runId, approvedHash) &&
        (await resolveRefSha(worktreePath, 'HEAD')) !== null &&
        (await collectWorktreeChanges(worktreePath, effectiveBaseSha)).diffHash === approvedHash;
      if (!retainApprovedCandidate) {
        await ensureDisposableWorktree({
          repoPath: plan.repo_path,
          worktreePath,
          baseSha: effectiveBaseSha,
        });
      }
    } catch (error) {
      if (
        error instanceof RepositoryUnavailableError ||
        (error instanceof Error &&
          ((error as NodeJS.ErrnoException).code === 'ENOENT' ||
            /not a git repository|does not exist|no such file or directory/i.test(error.message)))
      ) {
        const reason = redactText(
          `Repository or worktree unavailable: ${error instanceof Error ? error.message : String(error)}`,
        ).redacted;
        this.repo.releaseLease(runId, fencingToken);
        return this.repo.transitionTaskRun({
          runId,
          toState: 'BLOCKED_ON_HUMAN',
          expectedFencingToken: fencingToken,
          eventType: 'worktree.repo_unavailable',
          eventPayload: { repo_path: redactText(plan.repo_path).redacted },
          updates: { blocked_reason: reason.slice(0, 500) },
        });
      }
      throw error;
    }

    // Optional P3A surgical context compilation during PREPARING (zero LLM, ADR-012)
    let compiledMakerContext: PrepareContextResponse | null = null;
    const plannedMakerExecutionId = `exec_${generateUlid()}`;
    if (this.contextClient !== undefined) {
      const ctxReq = this.buildContextRequest({
        plan,
        task,
        runId,
        attemptId: `pre_att_${runId}`,
        executionId: plannedMakerExecutionId,
        baseSha: effectiveBaseSha,
        role: 'maker',
        provider: maker.provider,
        tokenBudget: this.makerTokenBudget,
      });

      compiledMakerContext = await this.contextClient.compile(ctxReq, {
        plan,
        task,
        role: 'maker',
      });

      const blockingReasons = compiledMakerContext.degradation_reasons.filter(
        isBlockingAutonomousDegradation,
      );
      if (blockingReasons.length > 0) {
        const blockMsg = redactText(
          `Context compilation blocked in PREPARING (${blockingReasons.join(', ')}): ${compiledMakerContext.warnings.join('; ')}`,
        ).redacted;
        this.repo.releaseLease(runId, fencingToken);
        return this.repo.transitionTaskRun({
          runId,
          toState: 'BLOCKED_ON_HUMAN',
          expectedFencingToken: fencingToken,
          eventType: 'context.compile_blocked',
          eventPayload: {
            role: 'maker',
            snapshot_id: compiledMakerContext.snapshot_id,
            briefing_hash: compiledMakerContext.briefing_hash,
            degradation_reasons: compiledMakerContext.degradation_reasons,
          },
          updates: {
            snapshot_id: compiledMakerContext.snapshot_id,
            briefing_hash: compiledMakerContext.briefing_hash,
            blocked_reason: blockMsg,
            last_deny_cause: blockingReasons.join(','),
          },
        });
      }
    }

    // 3. EXECUTING (Maker)
    let skillGuidance: PreparedSkillGuidance | undefined;
    try {
      skillGuidance = await this.prepareExecutionSkills(
        plan,
        maker.modelIdentity.adapter,
        plannedMakerExecutionId,
      );
    } catch (error) {
      return this.blockOnSkillError(runId, fencingToken, error);
    }

    const attempt = this.repo.createAttempt({
      runId,
      role: 'maker',
      expectedFencingToken: fencingToken,
    });

    this.repo.transitionTaskRun({
      runId,
      toState: 'EXECUTING',
      expectedFencingToken: fencingToken,
      eventType: 'attempt.started',
      eventPayload: {
        attempt_id: attempt.attempt_id,
        attempt_number: attempt.attempt_number,
        provider: maker.provider,
        ...(compiledMakerContext !== null
          ? {
              snapshot_id: compiledMakerContext.snapshot_id,
              briefing_hash: compiledMakerContext.briefing_hash,
              degradation_reasons: compiledMakerContext.degradation_reasons,
            }
          : {}),
      },
      updates: {
        model_calls_used: claimedRun.model_calls_used + 1,
        ...(compiledMakerContext !== null
          ? {
              snapshot_id: compiledMakerContext.snapshot_id,
              briefing_hash: compiledMakerContext.briefing_hash,
            }
          : {}),
      },
    });

    if (compiledMakerContext !== null) {
      this.recordContextExposures({
        runId,
        executionId: plannedMakerExecutionId,
        role: 'maker',
        provider: maker.provider,
        response: compiledMakerContext,
      });
    }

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

    let spawnedExecutionId: string | null = null;
    const makerResult = await maker
      .execute({
        orchestratorHome: this.orchestratorHome,
        plan,
        task,
        ...(currentCard !== null ? { cardNumber: currentCard.card_number } : {}),
        previousCardHandoffNote: previousCardHandoff?.handoffNote ?? null,
        runId,
        attemptId: attempt.attempt_id,
        attemptNumber: attempt.attempt_number,
        worktreePath,
        artifactDir: attemptArtifactDir,
        emptyRoDir,
        baseSha: effectiveBaseSha,
        skillGuidanceDir: skillGuidance?.directory,
        ...(compiledMakerContext !== null
          ? {
              compiledBriefing: compiledMakerContext.briefing,
              snapshotId: compiledMakerContext.snapshot_id,
            }
          : {}),
        previousGateFeedback: claimedRun.last_gate_feedback,
        previousDecisionFeedback: claimedRun.last_decision_feedback,
        wallTimeoutMs: budgets.max_wall_ms,
        idleTimeoutMs: budgets.max_idle_ms,
        supervisor: this.supervisor,
        onSpawned: (identity) => {
          const rec = this.repo.recordExecutionSpawned({
            executionId: plannedMakerExecutionId,
            skillPackDigests: skillGuidance?.digests,
            attemptId: attempt.attempt_id,
            runId,
            provider: maker.provider,
            modelIdentity: sanitizeModelIdentity(maker.modelIdentity),
            billingMode: maker.billingMode,
            pid: identity.pid,
            pgid: identity.pgid,
            procStartTime: identity.procStartTime,
          });
          spawnedExecutionId = rec.execution_id;
        },
      })
      .finally(() => releaseSkillGuidance(skillGuidance));

    if (spawnedExecutionId === null) {
      const rec = this.repo.recordExecutionSpawned({
        executionId: plannedMakerExecutionId,
        skillPackDigests: skillGuidance?.digests,
        attemptId: attempt.attempt_id,
        runId,
        provider: maker.provider,
        modelIdentity: sanitizeModelIdentity(maker.modelIdentity),
        model: makerResult.model ?? null,
        cliVersion: makerResult.cliVersion ?? null,
        billingMode: makerResult.billingMode,
        pid: null,
        pgid: null,
        procStartTime: null,
      });
      spawnedExecutionId = rec.execution_id;
    }

    const executionId = spawnedExecutionId;
    const sanitizedSummary = redactText(makerResult.summary).redacted;
    this.repo.recordExecutionFinished({
      executionId,
      status:
        makerResult.outcome === 'COMPLETED' || makerResult.outcome === 'NEEDS_DECISION'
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
      outcome: makerResult.outcome,
      repairCount: claimedRun.repair_attempts_used,
      capacityWaitMs: claimedRun.capacity_wait_ms,
    });

    const makerChanges = await collectWorktreeChanges(worktreePath, effectiveBaseSha);
    this.repo.recordMakerDiffContribution(
      executionId,
      makerChanges.changes.length > 0 &&
        (!retainApprovedCandidate || makerChanges.diffHash !== approvedHash),
    );

    if (makerResult.costUsd > 0) {
      this.repo.updateTaskRunBudgetCounters({
        runId,
        expectedFencingToken: fencingToken,
        costUsdDelta: makerResult.costUsd,
      });
    }

    // Handle NEEDS_DECISION -> BLOCKED_ON_DECISION -> Deterministic Resolver (Stage A) or BLOCKED_ON_HUMAN
    if (makerResult.outcome === 'NEEDS_DECISION') {
      this.repo.recordProviderSuccess(makerResult.provider);
      this.repo.recordProviderSuccess('quota-pool:' + maker.modelIdentity.quota_pool_id);
      const parsedQuestion = WorkerQuestionSchema.safeParse(
        makerResult.workerQuestion !== undefined
          ? { ...makerResult.workerQuestion, execution_id: executionId }
          : undefined,
      );

      if (!parsedQuestion.success) {
        this.repo.finishAttempt({
          attemptId: attempt.attempt_id,
          status: 'FAILED',
          countedAgainstRepair: false,
        });
        this.repo.markRunRecovering(runId, 'invalid_worker_question_payload');
        return this.repo.transitionTaskRun({
          runId,
          toState: 'BLOCKED_ON_HUMAN',
          eventType: 'decision.invalid_question',
          eventPayload: { error: parsedQuestion.error.message },
          updates: {
            blocked_reason: `Invalid NEEDS_DECISION payload: ${parsedQuestion.error.message}`,
          },
        });
      }

      const question = parsedQuestion.data;
      // ZERO repair_budget consumed on NEEDS_DECISION!
      this.repo.finishAttempt({
        attemptId: attempt.attempt_id,
        status: 'NEEDS_DECISION',
        countedAgainstRepair: false,
      });

      this.repo.transitionTaskRun({
        runId,
        toState: 'BLOCKED_ON_DECISION',
        expectedFencingToken: fencingToken,
        eventType: 'attempt.needs_decision',
        eventPayload: {
          attempt_id: attempt.attempt_id,
          execution_id: executionId,
          question_id: question.question_id,
          suggested_category: question.category,
        },
      });

      await this.hooks?.onStageEntered?.({
        stage: 'BLOCKED_ON_DECISION',
        runId,
        taskId: task.id,
        attemptId: attempt.attempt_id,
        worktreePath,
      });

      // Deterministic classification (0–3) strictly by objective code rules
      const classification = classifyDecisionLevel({
        question,
        plan,
        task,
        taskEffectiveRiskLevel,
      });

      const approvedSnapshots: ApprovedDecisionSnapshot[] = this.repo
        .listApprovedDecisionsForContext({
          planId: plan.plan_id,
          workItemId: plan.work_item_id,
        })
        .filter((d) => d.chosen_option_id !== null && d.answered_by !== 'llm_architect_l2')
        .map((d) => {
          const prevQ = JSON.parse(d.question_json) as WorkerQuestion;
          const prevOpt = prevQ.options.find((o) => o.id === d.chosen_option_id);
          return {
            decision_id: d.decision_id,
            question_text: prevQ.question,
            chosen_option_id: d.chosen_option_id!,
            chosen_option_label: prevOpt?.label,
            affected_paths: prevQ.affected_paths,
          };
        });

      const recentGateRuns = this.repo.listGateRuns(runId).map((g) => ({
        gate_run_id: g.gate_run_id,
        gate_id: g.gate_id,
        status: g.status,
        output_redacted: g.output_redacted,
      }));

      // Deterministic Resolver — Stage A (zero LLM)
      const resolution = resolveDecisionDeterministically({
        question,
        classification,
        plan,
        task,
        approvedDecisions: approvedSnapshots,
        recentGateRuns,
      });

      if (resolution.resolved) {
        const { run: requeued } = this.repo.recordDeterministicDecision({
          runId,
          executionId,
          expectedFencingToken: fencingToken,
          question,
          riskLevel: classification.level,
          chosenOptionId: resolution.chosen_option_id,
          chosenOptionLabel: resolution.chosen_option_label,
          rationale: resolution.rationale,
          evidenceRefs: resolution.evidence_refs,
          source: resolution.source,
        });
        return requeued;
      }

      // Conditional Level 2 LLM Resolver (P3B: fail-closed unless >= 20 audited shadow doubts & 0 severe errors)
      let effectiveEscalationLevel: RiskLevel = classification.level;
      let effectiveBlockedReason = `[Level ${classification.level}] ${resolution.detail}`;
      let shouldScheduleShadow = classification.level === 2;
      let activeFallbackAudit: {
        readonly provider: string;
        readonly model: string;
        readonly abstained: boolean;
        readonly recommendedOptionId: string | null;
        readonly recommendedRiskLevel: RiskLevel | null;
        readonly rationaleRedacted: string;
        readonly citations: readonly string[];
        readonly citationsValid: boolean;
        readonly citationErrors: readonly string[];
        readonly latencyMs: number;
      } | null = null;

      if (
        classification.level === 2 &&
        this.shadowArchitect !== undefined &&
        this.level2ResolverMode === 'conditional_active'
      ) {
        const l2Res = await runConditionalLevel2Resolution({
          repo: this.repo,
          architect: this.shadowArchitect,
          plan,
          task,
          runId,
          question,
          riskLevel: classification.level,
          worktreePath,
          approvedDecisions: approvedSnapshots,
          gateOptions:
            this.level2MinShadowDecisions !== undefined
              ? { minAuditedShadowDecisions: this.level2MinShadowDecisions }
              : undefined,
          maxActivePerWorkItem: this.level2MaxActivePerWorkItem,
        });

        if (l2Res.outcome === 'RESOLVED_ACTIVE') {
          const saved = this.repo.recordActiveLevel2Decision({
            minShadowDecisions: this.level2MinShadowDecisions,
            maxActivePerWorkItem: this.level2MaxActivePerWorkItem,
            runId,
            executionId,
            expectedFencingToken: fencingToken,
            question,
            riskLevel: 2,
            chosenOptionId: l2Res.chosenOptionId,
            chosenOptionLabel: l2Res.chosenOptionLabel,
            provider: l2Res.provider,
            model: l2Res.model,
            rationaleRedacted: l2Res.rationaleRedacted,
            citations: l2Res.citations,
            latencyMs: l2Res.latencyMs,
            workItemId: plan.work_item_id ?? null,
            planId: plan.plan_id,
            gateSummary: l2Res.gate.reasons.join('; '),
          });
          if (saved) return saved.run;
          effectiveBlockedReason =
            '[Level 2] Eligibility or scope limit changed during consultation';
          shouldScheduleShadow = false;
        }

        if (l2Res.outcome === 'ELEVATED_TO_LEVEL_3') {
          effectiveEscalationLevel = 3;
          effectiveBlockedReason = `[Level 3 — elevated by Level 2 architect] ${l2Res.rationaleRedacted}`;
          shouldScheduleShadow = false;
          activeFallbackAudit = {
            provider: l2Res.provider,
            model: l2Res.model,
            abstained: true,
            recommendedOptionId: null,
            recommendedRiskLevel: 3,
            rationaleRedacted: l2Res.rationaleRedacted,
            citations: l2Res.citations,
            citationsValid: l2Res.citationsValid,
            citationErrors: l2Res.citationErrors,
            latencyMs: l2Res.latencyMs,
          };
        } else if (l2Res.outcome === 'FALLBACK_INVALID_OR_ABSTAINED') {
          effectiveBlockedReason = `[Level 2 — fail-closed fallback] ${l2Res.reason}`;
          shouldScheduleShadow = false;
          activeFallbackAudit = {
            provider: l2Res.provider,
            model: l2Res.model,
            abstained: l2Res.abstained,
            recommendedOptionId: l2Res.recommendedOptionId,
            recommendedRiskLevel: l2Res.recommendedRiskLevel,
            rationaleRedacted: l2Res.rationaleRedacted,
            citations: l2Res.citations,
            citationsValid: l2Res.citationsValid,
            citationErrors: l2Res.citationErrors,
            latencyMs: l2Res.latencyMs,
          };
        } else if (l2Res.outcome === 'FALLBACK_CAP_REACHED') {
          effectiveBlockedReason = `[Level 2 — WorkItem cap reached] ${l2Res.reason}`;
          shouldScheduleShadow = false;
        }
        // FALLBACK_TO_SHADOW keeps shouldScheduleShadow = true so shadow log continues accumulating
      }

      // Escalate to BLOCKED_ON_HUMAN with ApprovalChallenge (Telegram HITL)
      const expiresAt = new Date(Date.now() + this.decisionTtlMs).toISOString();
      const { decision, run: blockedRun } = this.repo.createDecisionChallenge({
        runId,
        executionId,
        expectedFencingToken: fencingToken,
        question,
        riskLevel: effectiveEscalationLevel,
        isSecurityCritical: classification.isSecurityCritical || effectiveEscalationLevel === 3,
        requiredChannel: 'telegram',
        expiresAt,
        blockedReason: redactText(effectiveBlockedReason).redacted,
        sourceId: this.sourceId,
        activeFallbackAudit: activeFallbackAudit ?? undefined,
      });

      await this.hooks?.onDecisionOpened?.(decision);

      // Non-blocking Level 2 shadow consultation (ORCHESTRATOR_SPEC §6):
      // never alters the human escalation path or blocks the scheduler.
      if (shouldScheduleShadow) {
        this.scheduleShadowConsultation({
          plan,
          task,
          runId,
          decisionId: decision.decision_id,
          question,
          riskLevel: classification.level,
          worktreePath,
          approvedDecisions: approvedSnapshots,
        });
      }

      return blockedRun;
    }

    // Handle Maker non-success outcomes
    if (makerResult.outcome === 'QUOTA_EXHAUSTED') {
      const cooldownMs = makerResult.retryAfterMs ?? 60_000;
      this.repo.recordProviderFailure({
        provider: 'quota-pool:' + maker.modelIdentity.quota_pool_id,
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
        toState: this.flexibleMakers ? 'WAITING_CAPACITY' : 'WAITING_QUOTA',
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
      const cliErrorFingerprint = computeFailureFingerprint(
        `maker:${maker.provider}:${makerResult.outcome}`,
        makerResult.exitCode ?? 1,
        sanitizedSummary,
      );
      const classified = classifyExecutionFailure({
        outcome: makerResult.outcome,
        summary: sanitizedSummary,
        exitCode: makerResult.exitCode,
      });

      this.repo.finishAttempt({
        attemptId: attempt.attempt_id,
        status: 'FAILED',
        failureFingerprint: cliErrorFingerprint,
        countedAgainstRepair: false,
      });

      const consecutiveIdentical = this.countConsecutiveIdenticalMakerInfraFailures(
        runId,
        cliErrorFingerprint,
      );
      const consecutiveInfra = this.countConsecutiveMakerInfraFailures(runId);
      const effectiveConsecutive = Math.max(consecutiveIdentical, consecutiveInfra);
      const maxTransientAttempts = Math.min(
        MAX_TRANSIENT_RETRY_ATTEMPTS,
        MAX_CONSECUTIVE_IDENTICAL_MAKER_CLI_ERRORS,
      );
      const failFastCooldownMs = Math.max(
        1_000,
        getTransientBackoffDelayMs(maxTransientAttempts - 1, this.transientBackoffMs),
      );
      const reachedFailFastThreshold =
        classified.failureClass !== 'ENVIRONMENT_ERROR' &&
        effectiveConsecutive >= maxTransientAttempts;

      this.repo.recordProviderFailure({
        provider: makerResult.provider,
        errorKind: makerResult.outcome,
        ...(reachedFailFastThreshold ? { cooldownMs: failFastCooldownMs } : {}),
      });
      this.repo.markRunRecovering(runId, `maker_${makerResult.outcome.toLowerCase()}`);

      const currentAfter = this.repo.getTaskRun(runId)!;

      // 1. Environment error (ENOENT, bwrap, incompatible version/model, AUTH_ERROR, INVALID_FLAG):
      //    0 retries -> run orch doctor diagnostics and pause immediately in BLOCKED_ON_HUMAN.
      if (classified.failureClass === 'ENVIRONMENT_ERROR') {
        const { blockedReason, doctorReport } = await this.diagnoseEnvironmentFailure(
          classified,
          sanitizedSummary,
        );
        return this.repo.transitionTaskRun({
          runId,
          toState: 'BLOCKED_ON_HUMAN',
          eventType: 'attempt.environment_error_blocked',
          eventPayload: {
            attempt_id: attempt.attempt_id,
            outcome: makerResult.outcome,
            reason_code: classified.reasonCode,
            suggested_fix: classified.suggestedFix,
            doctor_ok: doctorReport?.ok ?? null,
            doctor_summary: doctorReport?.summary ?? null,
            summary: sanitizedSummary,
          },
          updates: {
            last_failure_fingerprint: cliErrorFingerprint,
            blocked_reason: blockedReason,
          },
        });
      }

      if (currentAfter.model_calls_used >= budgets.max_model_calls) {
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

      // 2. Transient network/CLI error: exponential backoff (10s, 1m, 5m, max 3 attempts)
      //    before eligible failover (preserving Checker exogeneity, SEC-006).
      if (effectiveConsecutive >= maxTransientAttempts) {
        this.repo.recordProviderFailure({
          provider: 'quota-pool:' + maker.modelIdentity.quota_pool_id,
          errorKind: makerResult.outcome,
          cooldownMs: failFastCooldownMs,
        });
        const checkerMode = this.planCheckerMode(currentAfter.plan_id);
        const hasEligibleAlternateMaker = this.eligibleMakers(currentAfter).some((candidate) => {
          if (
            candidate.modelIdentity.quota_pool_id === maker.modelIdentity.quota_pool_id ||
            this.poolCoolingDown(candidate.modelIdentity.quota_pool_id)
          ) {
            return false;
          }
          if (this.allowDirectIntegration || this.checkerPool === undefined) {
            return true;
          }
          const checkers = this.checkerCandidates(
            this.prospectiveDiffAuthors(currentAfter, candidate),
            checkerMode,
          );
          return checkers.some(
            (checker) => !this.poolCoolingDown(checker.modelIdentity.quota_pool_id),
          );
        });
        if (hasEligibleAlternateMaker) {
          return this.repo.transitionTaskRun({
            runId,
            toState: 'RETRY_QUEUED',
            outboxEnvelope: this.checkpointOutbox({
              runId,
              fencingToken: undefined,
              workItemId: plan.work_item_id,
              toState: 'RETRY_QUEUED',
            }),
            eventType: 'attempt.maker_cli_error_failover',
            eventPayload: {
              attempt_id: attempt.attempt_id,
              outcome: makerResult.outcome,
              consecutive_failures: effectiveConsecutive,
              consecutive_identical_failures: consecutiveIdentical,
              failure_fingerprint: cliErrorFingerprint,
              cooled_down_pool: maker.modelIdentity.quota_pool_id,
              backoff_ms: failFastCooldownMs,
            },
          });
        }

        const repeatedLabel =
          consecutiveIdentical >= maxTransientAttempts
            ? `Repeated identical ${makerResult.outcome} (${consecutiveIdentical} consecutive failures)`
            : `Repeated ${makerResult.outcome} (${effectiveConsecutive} consecutive infra failures)`;
        return this.repo.transitionTaskRun({
          runId,
          toState: 'BLOCKED_ON_HUMAN',
          eventType: 'attempt.repeated_cli_error_blocked',
          eventPayload: {
            attempt_id: attempt.attempt_id,
            outcome: makerResult.outcome,
            consecutive_failures: effectiveConsecutive,
            consecutive_identical_failures: consecutiveIdentical,
            failure_fingerprint: cliErrorFingerprint,
            summary: sanitizedSummary,
          },
          updates: {
            last_failure_fingerprint: cliErrorFingerprint,
            blocked_reason: `${repeatedLabel}: ${sanitizedSummary}`,
          },
        });
      }

      const backoffMs = getTransientBackoffDelayMs(
        Math.max(0, effectiveConsecutive - 1),
        this.transientBackoffMs,
      );
      await this.sleepFn(backoffMs, input.signal);

      return this.repo.transitionTaskRun({
        runId,
        toState: 'RETRY_QUEUED',
        outboxEnvelope: this.checkpointOutbox({
          runId,
          fencingToken: undefined,
          workItemId: plan.work_item_id,
          toState: 'RETRY_QUEUED',
        }),
        eventType: 'attempt.infra_requeued',
        eventPayload: {
          attempt_id: attempt.attempt_id,
          outcome: makerResult.outcome,
          consecutive_failures: effectiveConsecutive,
          backoff_ms: backoffMs,
          summary: sanitizedSummary,
        },
      });
    }

    this.repo.recordProviderSuccess(makerResult.provider);
    this.repo.recordProviderSuccess('quota-pool:' + maker.modelIdentity.quota_pool_id);
    return { attempt, executionId, attemptArtifactDir };
  }

  /**
   * Consulta exógena consultiva (F3.4, endurecida): um checker read-only, diferente do revisor,
   * no máximo uma vez por card. Pré-check conservador ANTES da chamada, custo medido DEPOIS,
   * execução registrada no mesmo mecanismo de supervisão da revisão, e artefatos redigidos por
   * @memorybox/redaction (SEC-008) antes de ficarem em disco. Nunca destrava (CLAUDE.md).
   */
  private async runAdvisoryConsult(input: {
    readonly capUsd: number;
    readonly firstCheckerCostUsd: number;
    readonly firstCheckerTokens: number;
    readonly runId: string;
    readonly attemptId: string;
    readonly candidates: readonly CheckerExecutor[];
    readonly diffRedacted: string;
    readonly gateRuns: readonly GateCheckOutcome[];
    readonly base: Omit<CheckerInvocationContext, 'artifactDir' | 'onSpawned' | 'consultMode'>;
    readonly artifactRoot: string;
  }): Promise<AdvisoryConsultRecord> {
    const consultChecker = input.candidates[0];
    if (consultChecker === undefined) {
      return { status: 'SKIPPED', reason: 'NO_READ_ONLY_EXOGENOUS_CONSULTANT' };
    }
    const preflight = evaluateConsultPreflight({
      capUsd: input.capUsd,
      firstCheckerCostUsd: input.firstCheckerCostUsd,
      firstCheckerTokens: input.firstCheckerTokens,
      payloadChars: input.diffRedacted.length + JSON.stringify(input.gateRuns).length,
    });
    if (preflight.action === 'SKIP') {
      return {
        status: 'SKIPPED',
        reason: preflight.reason,
        ...(preflight.estimateUsd !== undefined ? { estimateUsd: preflight.estimateUsd } : {}),
      };
    }

    const consultDir = path.join(input.artifactRoot, 'advisory-consult');
    await fs.mkdir(consultDir, { recursive: true });
    const executionId = `exec_${generateUlid()}`;
    const started = Date.now();
    let spawned = false;
    let outcome: CheckerInvocationResult;
    try {
      outcome = await consultChecker.review({
        ...input.base,
        artifactDir: consultDir,
        consultMode: { effort: 'low' },
        onSpawned: (identity) => {
          spawned = true;
          this.repo.recordExecutionSpawned({
            executionId,
            attemptId: input.attemptId,
            runId: input.runId,
            provider: consultChecker.provider,
            modelIdentity: sanitizeModelIdentity(consultChecker.modelIdentity),
            billingMode: consultChecker.billingMode,
            pid: identity.pid,
            pgid: identity.pgid,
            procStartTime: identity.procStartTime,
          });
        },
      });
    } catch (error: unknown) {
      const message = redactText(error instanceof Error ? error.message : String(error)).redacted;
      if (spawned) {
        this.repo.recordExecutionFinished({
          executionId,
          status: 'INFRA_FAILURE',
          durationMs: Math.max(0, Date.now() - started),
          summary: message,
          outcome: 'CONSULT_THREW',
        });
      }
      return {
        status: 'SKIPPED',
        reason: 'CONSULT_FAILED',
        provider: consultChecker.provider,
        summary: message,
      };
    }

    const durationMs = Math.max(0, Date.now() - started);
    // SEC-008: artefatos da consulta são redigidos ANTES de ficarem em disco.
    for (const artifact of [outcome.stdoutPath, outcome.stderrPath]) {
      if (artifact && isInsideDir(consultDir, artifact)) {
        const raw = await fs.readFile(artifact, 'utf8');
        await fs.writeFile(artifact, redactText(raw).redacted, 'utf8');
      }
    }
    const summary = redactText(outcome.summary).redacted;
    const withinCap = outcome.costUsd <= input.capUsd;
    if (spawned) {
      this.repo.recordExecutionFinished({
        executionId,
        status: consultExecutionStatus(outcome.outcome),
        exitCode: outcome.exitCode,
        signal: outcome.signal,
        inputTokens: outcome.inputTokens,
        outputTokens: outcome.outputTokens,
        costUsd: outcome.costUsd,
        durationMs,
        stdoutPath: outcome.stdoutPath,
        stderrPath: outcome.stderrPath,
        summary,
        outcome: outcome.outcome,
      });
    }
    const record: AdvisoryConsultRecord = {
      status: 'DONE',
      executionId,
      provider: consultChecker.provider,
      verdict:
        outcome.outcome === 'COMPLETED'
          ? (outcome.result?.verdict ?? 'UNAVAILABLE')
          : outcome.outcome,
      summary,
      costUsd: outcome.costUsd,
      durationMs,
      withinCap,
      ...(withinCap ? {} : { reason: 'CONSULT_COST_ABOVE_CAP' }),
    };
    await fs.writeFile(
      path.join(consultDir, 'advisory-consult.json'),
      JSON.stringify(record, null, 2),
      'utf8',
    );
    return record;
  }

  private async reviewCandidate(input: {
    readonly checker: CheckerExecutor;
    readonly failoverCount: number;
    readonly diffAuthors: readonly (string | null)[];
    readonly gateResult: DeterministicGateSuiteResult;
    readonly attempt: AttemptRecord;
    readonly runId: string;
    readonly plan: PlanSpec;
    readonly task: PlanTask;
    readonly budgets: TaskBudgets;
    readonly taskEffectiveRiskLevel: RiskLevel;
    readonly fencingToken: number;
    readonly effectiveBaseSha: string;
    readonly worktreePath: string;
    readonly emptyRoDir: string;
    readonly signal?: AbortSignal;
  }): Promise<
    | TaskRunRecord
    | 'FAILOVER'
    | 'INTEGRATE'
    | {
        readonly kind: 'CHECKER_CLI_ERROR';
        readonly fingerprint: string;
        readonly summary: string;
      }
  > {
    const {
      checker,
      failoverCount,
      diffAuthors,
      gateResult,
      attempt,
      runId,
      plan,
      task,
      budgets,
      taskEffectiveRiskLevel,
      fencingToken,
      effectiveBaseSha,
      worktreePath,
      emptyRoDir,
    } = input;
    const callsUsed = this.repo.getTaskRun(runId)!.model_calls_used;
    if (callsUsed >= budgets.max_model_calls) {
      this.repo.finishAttempt({
        attemptId: attempt.attempt_id,
        status: 'COMPLETED',
        diffHash: gateResult.diffHash,
        countedAgainstRepair: false,
      });
      this.repo.releaseLease(runId, fencingToken);
      return this.repo.transitionTaskRun({
        runId,
        toState: 'BLOCKED_ON_HUMAN',
        expectedFencingToken: fencingToken,
        eventType: 'checker.model_budget_exhausted',
        updates: { blocked_reason: 'No model calls remain for the exogenous Checker' },
      });
    }

    // Optional P3A isolated Checker context compilation before REVIEWING (SEC-006 / fail-closed)
    let compiledCheckerContext: PrepareContextResponse | null = null;
    const plannedCheckerExecutionId = `exec_${generateUlid()}`;
    if (this.contextClient !== undefined) {
      const checkerCtxReq = this.buildContextRequest({
        plan,
        task,
        runId,
        attemptId: `pre_chk_${runId}`,
        executionId: plannedCheckerExecutionId,
        baseSha: effectiveBaseSha,
        role: 'checker',
        provider: checker.provider,
        tokenBudget: this.checkerTokenBudget,
      });

      compiledCheckerContext = await this.contextClient.compile(checkerCtxReq, {
        plan,
        task,
        role: 'checker',
      });

      const checkerBlockingReasons = compiledCheckerContext.degradation_reasons.filter(
        isBlockingAutonomousDegradation,
      );
      if (checkerBlockingReasons.length > 0) {
        const blockMsg = redactText(
          `Checker context compilation blocked before REVIEWING (${checkerBlockingReasons.join(', ')}): ${compiledCheckerContext.warnings.join('; ')}`,
        ).redacted;
        this.repo.finishAttempt({
          attemptId: attempt.attempt_id,
          status: 'COMPLETED',
          diffHash: gateResult.diffHash,
          countedAgainstRepair: false,
        });
        this.repo.releaseLease(runId, fencingToken);
        return this.repo.transitionTaskRun({
          runId,
          toState: 'BLOCKED_ON_HUMAN',
          expectedFencingToken: fencingToken,
          eventType: 'context.compile_blocked',
          eventPayload: {
            role: 'checker',
            snapshot_id: compiledCheckerContext.snapshot_id,
            briefing_hash: compiledCheckerContext.briefing_hash,
            degradation_reasons: compiledCheckerContext.degradation_reasons,
          },
          updates: {
            last_diff_hash: gateResult.diffHash,
            blocked_reason: blockMsg,
            last_deny_cause: checkerBlockingReasons.join(','),
          },
        });
      }
    }

    let skillGuidance: PreparedSkillGuidance | undefined;
    try {
      skillGuidance = await this.prepareExecutionSkills(
        plan,
        checker.modelIdentity.adapter,
        plannedCheckerExecutionId,
      );
    } catch (error) {
      this.repo.finishAttempt({
        attemptId: attempt.attempt_id,
        status: 'COMPLETED',
        diffHash: gateResult.diffHash,
        countedAgainstRepair: false,
      });
      return this.blockOnSkillError(runId, fencingToken, error);
    }

    const preReviewRun = this.repo.getTaskRun(runId)!;
    const checkerAttempt = this.repo.createAttempt({
      runId,
      role: 'checker',
      expectedFencingToken: fencingToken,
    });

    if (preReviewRun.state === 'REVIEWING') {
      this.repo.updateTaskRunBudgetCounters({
        runId,
        expectedFencingToken: fencingToken,
        modelCallsDelta: 1,
      });
    } else
      this.repo.transitionTaskRun({
        runId,
        toState: 'REVIEWING',
        expectedFencingToken: fencingToken,
        eventType: 'review.started',
        eventPayload: {
          attempt_id: checkerAttempt.attempt_id,
          checker_provider: checker.modelIdentity.model_provider,
          diff_authors: diffAuthors,
          ...(compiledCheckerContext !== null
            ? {
                checker_snapshot_id: compiledCheckerContext.snapshot_id,
                checker_briefing_hash: compiledCheckerContext.briefing_hash,
                checker_degradation_reasons: compiledCheckerContext.degradation_reasons,
              }
            : {}),
        },
        updates: {
          model_calls_used: preReviewRun.model_calls_used + 1,
          last_diff_hash: gateResult.diffHash,
        },
      });

    if (compiledCheckerContext !== null) {
      this.recordContextExposures({
        runId,
        executionId: plannedCheckerExecutionId,
        role: 'checker',
        provider: checker.provider,
        response: compiledCheckerContext,
      });
    }

    await this.hooks?.onStageEntered?.({
      stage: 'REVIEWING',
      runId,
      taskId: task.id,
      attemptId: checkerAttempt.attempt_id,
      worktreePath,
    });

    const checkerArtifactDir = path.join(
      this.orchestratorHome,
      'artifacts',
      runId,
      checkerAttempt.attempt_id,
    );

    let checkerExecutionId: string | null = null;
    const checkerInvocation = await checker
      .review({
        orchestratorHome: this.orchestratorHome,
        plan,
        task,
        runId,
        attemptId: checkerAttempt.attempt_id,
        worktreePath,
        artifactDir: checkerArtifactDir,
        emptyRoDir,
        baseSha: effectiveBaseSha,
        skillGuidanceDir: skillGuidance?.directory,
        validationGuidance: skillGuidance?.validationGuidance,
        ...(compiledCheckerContext !== null
          ? {
              compiledBriefing: compiledCheckerContext.briefing,
              snapshotId: compiledCheckerContext.snapshot_id,
            }
          : {}),
        changes: gateResult.changes,
        diffRedacted: gateResult.diffRedacted,
        gateRuns: gateResult.checks,
        wallTimeoutMs: budgets.max_wall_ms,
        idleTimeoutMs: budgets.max_idle_ms,
        supervisor: this.supervisor,
        onSpawned: (identity) => {
          const rec = this.repo.recordExecutionSpawned({
            executionId: plannedCheckerExecutionId,
            skillPackDigests: skillGuidance?.digests,
            attemptId: checkerAttempt.attempt_id,
            runId,
            provider: checker.provider,
            modelIdentity: sanitizeModelIdentity(checker.modelIdentity),
            billingMode: checker.billingMode,
            pid: identity.pid,
            pgid: identity.pgid,
            procStartTime: identity.procStartTime,
          });
          checkerExecutionId = rec.execution_id;
        },
      })
      .finally(() => releaseSkillGuidance(skillGuidance))
      .catch((error: unknown): CheckerInvocationResult => {
        if (!(error instanceof SandboxUnavailableError)) throw error;
        return {
          outcome: 'SANDBOX_VIOLATION',
          provider: checker.provider,
          billingMode: checker.billingMode,
          summary: redactText(error.message).redacted,
          exitCode: null,
          signal: null,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          durationMs: 0,
          stdoutPath: null,
          stderrPath: null,
        };
      });

    if (checkerExecutionId === null) {
      const rec = this.repo.recordExecutionSpawned({
        executionId: plannedCheckerExecutionId,
        skillPackDigests: skillGuidance?.digests,
        attemptId: checkerAttempt.attempt_id,
        runId,
        provider: checker.provider,
        modelIdentity: sanitizeModelIdentity(checker.modelIdentity),
        model: checkerInvocation.model ?? null,
        cliVersion: checkerInvocation.cliVersion ?? null,
        billingMode: checkerInvocation.billingMode,
        pid: null,
        pgid: null,
        procStartTime: null,
      });
      checkerExecutionId = rec.execution_id;
    }

    const sanitizedCheckerSummary = redactText(checkerInvocation.summary).redacted;
    this.repo.recordExecutionFinished({
      executionId: checkerExecutionId,
      status:
        checkerInvocation.outcome === 'COMPLETED'
          ? 'EXITED'
          : checkerInvocation.outcome === 'TIMEOUT_IDLE' ||
              checkerInvocation.outcome === 'TIMEOUT_WALL'
            ? 'TIMED_OUT'
            : 'INFRA_FAILURE',
      exitCode: checkerInvocation.exitCode,
      signal: checkerInvocation.signal,
      inputTokens: checkerInvocation.inputTokens,
      outputTokens: checkerInvocation.outputTokens,
      costUsd: checkerInvocation.costUsd,
      durationMs: checkerInvocation.durationMs,
      stdoutPath: checkerInvocation.stdoutPath,
      stderrPath: checkerInvocation.stderrPath,
      summary: sanitizedCheckerSummary,
      outcome:
        checkerInvocation.outcome === 'COMPLETED'
          ? (checkerInvocation.result?.verdict ?? 'UNAVAILABLE')
          : checkerInvocation.outcome,
      repairCount: preReviewRun.repair_attempts_used,
      capacityWaitMs: preReviewRun.capacity_wait_ms,
      failoverCount,
      gateFirstPass: preReviewRun.repair_attempts_used === 0,
    });

    if (checkerInvocation.costUsd > 0) {
      this.repo.updateTaskRunBudgetCounters({
        runId,
        expectedFencingToken: fencingToken,
        costUsdDelta: checkerInvocation.costUsd,
      });
    }

    if (this.checkerPool && canFailOverChecker(checkerInvocation.outcome)) {
      this.checkerPool.recordCooldown(
        checker,
        checkerInvocation.outcome,
        checkerInvocation.retryAfterMs,
      );
      this.repo.finishAttempt({
        attemptId: checkerAttempt.attempt_id,
        status: 'FAILED',
        diffHash: gateResult.diffHash,
        countedAgainstRepair: false,
      });
      return 'FAILOVER';
    }
    if (checkerInvocation.outcome !== 'COMPLETED') {
      const classifiedCheckerFailure = classifyExecutionFailure({
        outcome: checkerInvocation.outcome,
        summary: sanitizedCheckerSummary,
        exitCode: checkerInvocation.exitCode,
      });
      if (classifiedCheckerFailure.failureClass === 'ENVIRONMENT_ERROR') {
        if (
          checkerInvocation.operationalAlert ||
          checkerInvocation.outcome === 'SANDBOX_VIOLATION' ||
          checkerInvocation.outcome === 'AUTH_ERROR'
        ) {
          await this.onOperationalAlert?.(
            redactText(
              `Checker ${checker.provider} requires operator attention (${checkerInvocation.outcome}, run ${runId})`,
            ).redacted,
          );
        }
        const { blockedReason, doctorReport } = await this.diagnoseEnvironmentFailure(
          classifiedCheckerFailure,
          sanitizedCheckerSummary,
        );
        this.repo.recordProviderFailure({
          provider: checkerInvocation.provider,
          errorKind: checkerInvocation.outcome,
        });
        this.repo.finishAttempt({
          attemptId: checkerAttempt.attempt_id,
          status: 'FAILED',
          diffHash: gateResult.diffHash,
          countedAgainstRepair: false,
        });
        this.repo.finishAttempt({
          attemptId: attempt.attempt_id,
          status: 'COMPLETED',
          diffHash: gateResult.diffHash,
          countedAgainstRepair: false,
        });
        this.repo.releaseLease(runId, fencingToken);
        return this.repo.transitionTaskRun({
          runId,
          toState: 'BLOCKED_ON_HUMAN',
          expectedFencingToken: fencingToken,
          eventType: 'checker.environment_error_blocked',
          eventPayload: {
            provider: checkerInvocation.provider,
            outcome: checkerInvocation.outcome,
            reason_code: classifiedCheckerFailure.reasonCode,
            suggested_fix: classifiedCheckerFailure.suggestedFix,
            doctor_ok: doctorReport?.ok ?? null,
            doctor_summary: doctorReport?.summary ?? null,
          },
          updates: {
            last_diff_hash: gateResult.diffHash,
            blocked_reason: blockedReason,
          },
        });
      }
    }
    if (
      this.checkerPool &&
      (checkerInvocation.outcome === 'CLI_ERROR' || checkerInvocation.outcome === 'INFRA_FAILURE')
    ) {
      const checkerCliFp = computeFailureFingerprint(
        `checker:${checker.provider}:${checkerInvocation.outcome}`,
        checkerInvocation.exitCode ?? 1,
        sanitizedCheckerSummary,
      );
      this.repo.recordProviderFailure({
        provider: checkerInvocation.provider,
        errorKind: checkerInvocation.outcome,
      });
      this.repo.finishAttempt({
        attemptId: checkerAttempt.attempt_id,
        status: 'FAILED',
        diffHash: gateResult.diffHash,
        failureFingerprint: checkerCliFp,
        countedAgainstRepair: false,
      });
      return {
        kind: 'CHECKER_CLI_ERROR',
        fingerprint: checkerCliFp,
        summary: sanitizedCheckerSummary,
      };
    }
    if (
      checkerInvocation.operationalAlert ||
      checkerInvocation.outcome === 'SANDBOX_VIOLATION' ||
      checkerInvocation.outcome === 'AUTH_ERROR'
    ) {
      await this.onOperationalAlert?.(
        redactText(
          `Checker ${checker.provider} requires operator attention (${checkerInvocation.outcome}, run ${runId})`,
        ).redacted,
      );
    }

    if (checkerInvocation.outcome === 'QUOTA_EXHAUSTED') {
      const cooldownMs = checkerInvocation.retryAfterMs ?? 60_000;
      this.repo.recordProviderFailure({
        provider: checkerInvocation.provider,
        errorKind: 'QUOTA_EXHAUSTED',
        cooldownMs,
      });
      this.repo.finishAttempt({
        attemptId: checkerAttempt.attempt_id,
        status: 'FAILED',
        countedAgainstRepair: false,
      });
      this.repo.finishAttempt({
        attemptId: attempt.attempt_id,
        status: 'COMPLETED',
        diffHash: gateResult.diffHash,
        countedAgainstRepair: false,
      });
      this.repo.releaseLease(runId, fencingToken);
      return this.repo.transitionTaskRun({
        runId,
        toState: 'WAITING_QUOTA',
        outboxEnvelope: this.checkpointOutbox({
          runId,
          fencingToken: fencingToken,
          workItemId: plan.work_item_id,
          toState: 'WAITING_QUOTA',
        }),
        expectedFencingToken: fencingToken,
        eventType: 'checker.waiting_quota',
        eventPayload: {
          provider: checkerInvocation.provider,
          cooldown_ms: cooldownMs,
        },
        updates: {
          blocked_reason: sanitizedCheckerSummary,
        },
      });
    }

    const checkerResult: CheckerResult =
      checkerInvocation.outcome === 'COMPLETED' && checkerInvocation.result !== undefined
        ? redactDeep(checkerInvocation.result)
        : {
            verdict: 'UNAVAILABLE',
            scope_compliant: gateResult.scopeGuard.compliant,
            summary: sanitizedCheckerSummary || 'Checker unavailable',
            evidence: [],
            concerns: [],
            unavailable_reason: checkerInvocation.outcome,
          };

    if (checkerResult.verdict !== 'UNAVAILABLE') {
      this.repo.recordProviderSuccess(checkerInvocation.provider);
      this.repo.recordProviderSuccess('quota-pool:' + checker.modelIdentity.quota_pool_id);
    } else {
      this.repo.recordProviderFailure({
        provider: checkerInvocation.provider,
        errorKind: checkerInvocation.outcome,
      });
    }

    // Run proposed counterexamples in an isolated disposable worktree if REJECTED_WITH_EVIDENCE
    const counterexampleResults: CounterexampleExecutionResult[] = [];
    if (checkerResult.verdict === 'REJECTED_WITH_EVIDENCE') {
      for (const ev of checkerResult.evidence) {
        if (ev.command_or_test !== undefined && ev.command_or_test.trim().length > 0) {
          const ceRes = await this.counterexampleExecutor.execute({
            commandOrTest: ev.command_or_test,
            repoPath: plan.repo_path,
            makerWorktreePath: worktreePath,
            orchestratorHome: this.orchestratorHome,
            runId,
            baseSha: effectiveBaseSha,
            artifactDir: checkerArtifactDir,
            emptyRoDir,
            supervisor: this.supervisor,
            catalog: this.catalog,
          });
          counterexampleResults.push(ceRes);
        }
      }
    }

    // Persist review row + checker.finished outbox atomically
    const reviewStream = `run:${runId}`;
    const checkerOutbox: OutboxEventEnvelope = {
      schema_version: 1,
      event_id: generateUlid(),
      source_id: this.sourceId,
      stream: reviewStream,
      seq: this.repo.peekNextStreamSeq(reviewStream),
      epoch: null,
      occurred_at: new Date().toISOString(),
      fencing_token: fencingToken,
      provenance: {
        origin: 'agent',
        integrity: 'unverified',
        taint: 'clean',
        review: 'unreviewed',
        channel: 'uds_orchestrator',
      },
      event_type: 'checker.finished',
      payload: {
        execution_id: checkerExecutionId,
        checker_provider: checkerInvocation.provider,
        checker_model: checkerInvocation.model,
        result: checkerResult,
      },
    };

    this.repo.recordReview({
      runId,
      attemptId: checkerAttempt.attempt_id,
      executionId: checkerExecutionId,
      checkerProvider: checkerInvocation.provider,
      checkerModel: checkerInvocation.model ?? null,
      result: checkerResult,
      evidenceMetadata:
        counterexampleResults.length > 0
          ? {
              evidence: checkerResult.evidence,
              counterexamples: counterexampleResults,
            }
          : checkerResult.evidence,
      outboxEnvelope: checkerOutbox,
    });

    const decision = evaluateReviewDecision({
      gatesPassed: gateResult.passed,
      scopeCompliant: gateResult.scopeGuard.compliant,
      taskEffectiveRiskLevel,
      checkerResult,
    });

    if (decision.action === 'REJECT_INVALID_APPROVAL') {
      this.repo.finishAttempt({
        attemptId: checkerAttempt.attempt_id,
        status: 'FAILED',
        countedAgainstRepair: false,
      });
      this.repo.finishAttempt({
        attemptId: attempt.attempt_id,
        status: 'FAILED',
        diffHash: gateResult.diffHash,
        countedAgainstRepair: false,
      });
      this.repo.releaseLease(runId, fencingToken);
      return this.repo.transitionTaskRun({
        runId,
        toState: 'BLOCKED_ON_HUMAN',
        expectedFencingToken: fencingToken,
        eventType: 'checker.invalid_approval_rejected',
        eventPayload: { reason: decision.reason, detail: decision.detail },
        updates: {
          blocked_reason: decision.detail,
        },
      });
    }

    if (decision.action === 'HOLD_FOR_HUMAN') {
      const autoUnlock = triageAutoUnlockForCheckerResult(checkerResult);
      const advisoryConsult: AdvisoryConsultRecord =
        autoUnlock.action === 'CONSULT_TECHNICAL_ONCE'
          ? await this.runAdvisoryConsult({
              capUsd: autoUnlock.capUsd,
              firstCheckerCostUsd: checkerInvocation.costUsd,
              firstCheckerTokens: checkerInvocation.inputTokens + checkerInvocation.outputTokens,
              runId,
              attemptId: checkerAttempt.attempt_id,
              candidates: this.checkerCandidates(
                input.diffAuthors,
                plan.checker_mode ?? 'exogenous',
              ).filter(
                (candidate) =>
                  candidate.provider !== checker.provider &&
                  candidate.supportsReadOnlyConsult === true,
              ),
              diffRedacted: gateResult.diffRedacted,
              gateRuns: gateResult.checks,
              artifactRoot: checkerArtifactDir,
              base: {
                orchestratorHome: this.orchestratorHome,
                plan,
                task,
                runId,
                attemptId: checkerAttempt.attempt_id,
                worktreePath,
                emptyRoDir,
                baseSha: effectiveBaseSha,
                skillGuidanceDir: skillGuidance?.directory,
                validationGuidance: skillGuidance?.validationGuidance,
                changes: gateResult.changes,
                diffRedacted: gateResult.diffRedacted,
                gateRuns: gateResult.checks,
                wallTimeoutMs: budgets.max_wall_ms,
                idleTimeoutMs: budgets.max_idle_ms,
                supervisor: this.supervisor,
              },
            })
          : { status: 'SKIPPED', reason: autoUnlock.reason };
      this.repo.finishAttempt({
        attemptId: checkerAttempt.attempt_id,
        status: checkerResult.verdict === 'UNAVAILABLE' ? 'FAILED' : 'COMPLETED',
        countedAgainstRepair: false,
      });
      this.repo.finishAttempt({
        attemptId: attempt.attempt_id,
        status: 'COMPLETED',
        diffHash: gateResult.diffHash,
        countedAgainstRepair: false,
      });
      this.repo.releaseLease(runId, fencingToken);
      const concernsFeedback =
        decision.reason === 'CHECKER_UNAVAILABLE'
          ? null
          : redactText(
              [
                `Checker (${checkerInvocation.provider}) CONCERNS on Level ${String(taskEffectiveRiskLevel)} task: ${checkerResult.summary}`,
                ...checkerResult.concerns.map((concern) => `- ${concern}`),
              ].join('\n'),
            ).redacted;
      return this.repo.transitionTaskRun({
        runId,
        toState: 'BLOCKED_ON_HUMAN',
        expectedFencingToken: fencingToken,
        eventType:
          decision.reason === 'CHECKER_UNAVAILABLE'
            ? 'checker.unavailable_hold'
            : 'checker.concerns_critical_hold',
        eventPayload: {
          reason: decision.reason,
          detail: decision.detail,
          concerns: checkerResult.concerns,
          auto_unlock: autoUnlock,
          advisory_consult: advisoryConsult,
        },
        updates: {
          blocked_reason: redactText(decision.detail).redacted,
          last_diff_hash: gateResult.diffHash,
          ...(concernsFeedback !== null ? { last_gate_feedback: concernsFeedback } : {}),
        },
      });
    }

    if (decision.action === 'RETRY_MAKER') {
      const evidenceLines = decision.evidence.map((ev) => {
        const loc =
          ev.file !== undefined
            ? `${ev.file}${ev.line !== undefined ? `:${String(ev.line)}` : ''}`
            : (ev.command_or_test ?? 'evidence');
        return `- [${loc}] ${ev.violation}`;
      });
      const ceLines = counterexampleResults.map(
        (ce) => `- Counterexample "${ce.command}" -> ${ce.status} (exit=${String(ce.exitCode)})`,
      );
      const checkerFeedback = redactText(
        [
          `Checker (${checkerInvocation.provider}) REJECTED_WITH_EVIDENCE: ${decision.summary}`,
          ...evidenceLines,
          ...ceLines,
        ].join('\n'),
      ).redacted;

      const checkerFingerprint = computeFailureFingerprint('checker', 1, checkerFeedback);
      const touchedPaths = gateResult.changes.flatMap((c) =>
        c.oldPath !== undefined ? [c.oldPath, c.path] : [c.path],
      );
      const checkerLoopSig = computeLoopSignature({
        normalizedErrorFingerprint: checkerFingerprint,
        touchedPaths,
        diffHash: gateResult.diffHash,
      });
      const previousRepairAttempts = this.repo
        .listAttempts(runId)
        .filter(
          (a) =>
            a.attempt_id !== checkerAttempt.attempt_id &&
            a.attempt_id !== attempt.attempt_id &&
            a.counted_against_repair === 1,
        );
      const previousCheckerLoopSigs = previousRepairAttempts
        .filter((a) => a.failure_fingerprint !== null && a.diff_hash !== null)
        .map((a) =>
          computeLoopSignature({
            normalizedErrorFingerprint: a.failure_fingerprint!,
            touchedPaths,
            diffHash: a.diff_hash,
          }),
        );
      const loopCheck = detectExecutionLoop({
        previousFailureFingerprints: previousRepairAttempts
          .map((a) => a.failure_fingerprint)
          .filter((v): v is string => v !== null),
        currentFailureFingerprint: checkerFingerprint,
        previousDiffHashes: previousRepairAttempts
          .map((a) => a.diff_hash)
          .filter((v): v is string => v !== null),
        currentDiffHash: gateResult.diffHash,
        previousLoopSignatures: previousCheckerLoopSigs,
        currentLoopSignature: checkerLoopSig,
      });

      this.repo.finishAttempt({
        attemptId: attempt.attempt_id,
        status: 'COMPLETED',
        diffHash: gateResult.diffHash,
        countedAgainstRepair: false,
      });
      this.repo.finishAttempt({
        attemptId: checkerAttempt.attempt_id,
        status: 'FAILED',
        diffHash: gateResult.diffHash,
        failureFingerprint: checkerFingerprint,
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
          eventPayload: { reason: loopCheck.reason, detail: loopCheck.detail },
          updates: {
            repair_attempts_used: nextRepairCount,
            last_diff_hash: gateResult.diffHash,
            last_failure_fingerprint: checkerFingerprint,
            last_gate_feedback: checkerFeedback,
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
        outboxEnvelope: this.checkpointOutbox({
          runId,
          fencingToken: fencingToken,
          workItemId: plan.work_item_id,
          toState: 'RETRY_QUEUED',
        }),
        expectedFencingToken: fencingToken,
        eventType: 'checker.rejected_retry_queued',
        eventPayload: {
          repair_attempts_used: nextRepairCount,
          max_repair_attempts: budgets.max_repair_attempts,
          counterexamples: counterexampleResults.map((c) => ({
            command: c.command,
            status: c.status,
          })),
        },
        updates: {
          repair_attempts_used: nextRepairCount,
          last_diff_hash: gateResult.diffHash,
          last_failure_fingerprint: checkerFingerprint,
          last_gate_feedback: checkerFeedback,
        },
      });

      if (!canRepair || currentRun.model_calls_used >= budgets.max_model_calls) {
        const failed = this.repo.transitionTaskRun({
          runId,
          toState: 'FAILED_TERMINAL',
          eventType: 'run.repair_budget_exhausted',
          eventPayload: {
            repair_attempts_used: nextRepairCount,
            max_repair_attempts: budgets.max_repair_attempts,
          },
          updates: {
            blocked_reason: `Budget exhausted after Checker rejection (repair=${nextRepairCount}/${budgets.max_repair_attempts})`,
            completed_at: new Date().toISOString(),
          },
        });
        this.recordTerminalOutcome(failed, checkerExecutionId);
        return failed;
      }

      return requeued;
    }

    // INTEGRATE (APPROVED or non-critical CONCERNS)
    this.repo.finishAttempt({
      attemptId: checkerAttempt.attempt_id,
      status: 'COMPLETED',
      diffHash: gateResult.diffHash,
      countedAgainstRepair: false,
    });
    return 'INTEGRATE';
  }

  private async cleanupTerminalWorktree(run: TaskRunRecord): Promise<void> {
    if (run.state !== 'APPROVED' && run.state !== 'FAILED_TERMINAL' && run.state !== 'CANCELLED') {
      return;
    }
    if (run.worktree_path === null) {
      return;
    }
    const plan = this.repo.getPlan(run.plan_id);
    if (plan === null) {
      return;
    }
    await removeDisposableWorktree(plan.repo_path, run.worktree_path).catch(() => undefined);
  }

  async executeSingleAttemptCycle(
    runId: string,
    selected?: { readonly maker: MakerExecutor; readonly release: () => void },
    signal?: AbortSignal,
  ): Promise<TaskRunRecord> {
    const result = await this.executeSingleAttemptCycleInternal(runId, selected, signal);
    await this.cleanupTerminalWorktree(result);
    await writeCardsBoardProjection({
      orchestratorHome: this.orchestratorHome,
      repo: this.repo,
      planId: result.plan_id,
    }).catch(() => undefined);
    if (result.state === 'APPROVED') {
      const card = this.repo.getPlanCardByTask(result.plan_id, result.task_id);
      const branchName = card?.branch_name ?? null;
      const cardsInBranch = this.repo
        .listPlanCards(result.plan_id)
        .filter((c) => branchName === null || c.branch_name === branchName);
      if (
        cardsInBranch.length > 0 &&
        cardsInBranch.every((c) => c.status === 'done' && c.commit_sha !== null)
      ) {
        const pubResults = await publishCompletedPlanBranches({
          planId: result.plan_id,
          repo: this.repo,
          orchestratorHome: this.orchestratorHome,
          supervisor: this.gateSupervisor,
          catalog: this.catalog,
          sourceId: this.sourceId,
          options: this.publicationOptions,
        });
        this.lastPublications.push(...pubResults);
      }
    }
    await this.notifyIfTerminalOrBlocked(result);
    return result;
  }

  private async executeSingleAttemptCycleInternal(
    runId: string,
    selected?: { readonly maker: MakerExecutor; readonly release: () => void },
    signal?: AbortSignal,
  ): Promise<TaskRunRecord> {
    const assignedMaker = selected?.maker ?? this.maker;
    const initial = this.repo.getTaskRun(runId);
    if (initial === null) {
      throw new Error(`TaskRun not found: ${runId}`);
    }

    const plan = this.repo.getPlanSpec(initial.plan_id);
    const task = this.repo.getPlanTask(initial.plan_id, initial.task_id);
    const taskRecord = this.repo.getTask(initial.plan_id, initial.task_id);
    const taskEffectiveRiskLevel = toRiskLevel(taskRecord?.effective_risk_level);
    const budgets = getTaskBudgets(task);

    // Pre-claim budget check
    const preCheck = checkPreExecutionBudgets(budgets, {
      repair_attempts_used: initial.repair_attempts_used,
      model_calls_used: initial.model_calls_used,
      estimated_cost_usd: initial.estimated_cost_usd,
    });
    if (!preCheck.ok) {
      const terminated = this.repo.transitionTaskRun({
        runId,
        toState: initial.state === 'RETRY_QUEUED' ? 'FAILED_TERMINAL' : 'CANCELLED',
        eventType: 'run.budget_exhausted',
        eventPayload: { budget: preCheck.budget, reason: preCheck.message },
        updates: {
          blocked_reason: preCheck.message,
          completed_at: new Date().toISOString(),
        },
      });
      this.recordTerminalOutcome(terminated);
      return terminated;
    }

    if (
      this.checkerPool &&
      !this.allowDirectIntegration &&
      (initial.state === 'QUEUED' || initial.state === 'RETRY_QUEUED')
    ) {
      const checkerMode: CheckerMode = plan.checker_mode ?? 'exogenous';
      const candidates = this.checkerCandidates(
        this.prospectiveDiffAuthors(initial, assignedMaker),
        checkerMode,
      );
      const currentState = initial.state;
      if (candidates.length === 0 || !this.providerAllowed(assignedMaker)) {
        return this.repo.transitionTaskRun({
          runId,
          toState: 'BLOCKED_ON_HUMAN',
          eventType: 'checker.ineligible_sec006',
          updates: {
            blocked_reason:
              checkerMode === 'same_provider_clean_session'
                ? 'No verified clean-session Checker in the configured pool'
                : 'No verified exogenous Checker in the configured pool (SEC-006)',
          },
        });
      }
      let available = false;
      for (const candidate of candidates) {
        if (await this.checkerPool.available(candidate)) {
          available = true;
          break;
        }
      }
      const current = this.repo.getTaskRun(runId);
      if (current && current.state !== initial.state) return current;
      if (!available) {
        return this.repo.transitionTaskRun({
          runId,
          toState: 'WAITING_CAPACITY',
          outboxEnvelope: this.checkpointOutbox({
            runId,
            fencingToken: undefined,
            workItemId: plan.work_item_id,
            toState: 'WAITING_CAPACITY',
          }),
          eventType: 'checker.waiting_capacity',
          updates: { capacity_resume_state: currentState },
        });
      }
    }

    // 1. CLAIMED (acquire lease + monotonic fencing_token)
    const { run: claimedRun, lease } = this.repo.acquireLease({
      runId,
      holderId: this.holderId,
    });
    const fencingToken = lease.fencing_token;

    const allPlanRuns = this.repo.listTaskRuns(claimedRun.plan_id);
    const effectiveBaseSha = await this.resolveEffectiveBaseSha(plan, task, allPlanRuns);
    const worktreePath = path.join(resolveWorktreesRoot(this.orchestratorHome), runId);
    const emptyRoDir = this.emptyRoDirOverride ?? resolveSandboxEmptyDir(this.orchestratorHome);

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

    let attempt: ReturnType<OrchestratorRepository['createAttempt']>;
    let executionId: string;
    let attemptArtifactDir: string;
    if (claimedRun.pending_review_hash !== null) {
      const previousMaker = this.repo
        .listAttempts(runId)
        .findLast(
          (prior) => prior.role === 'maker' && prior.diff_hash === claimedRun.pending_review_hash,
        );
      const previousExecution = this.repo
        .listExecutions(runId)
        .findLast(
          (prior) => prior.attempt_id === previousMaker?.attempt_id && prior.adapter !== null,
        );
      let unchanged = false;
      try {
        unchanged =
          claimedRun.base_sha === effectiveBaseSha &&
          (await resolveRefSha(worktreePath, 'HEAD')) === effectiveBaseSha &&
          (await collectWorktreeChanges(worktreePath, effectiveBaseSha)).diffHash ===
            claimedRun.pending_review_hash;
      } catch (error) {
        const reason = redactText(
          `Repository or worktree unavailable while awaiting Checker capacity: ${error instanceof Error ? error.message : String(error)}`,
        ).redacted;
        this.repo.releaseLease(runId, fencingToken);
        return this.repo.transitionTaskRun({
          runId,
          toState: 'BLOCKED_ON_HUMAN',
          expectedFencingToken: fencingToken,
          eventType: 'worktree.repo_unavailable',
          updates: { blocked_reason: reason.slice(0, 500), pending_review_hash: null },
        });
      }
      if (!unchanged || previousMaker === undefined || previousExecution === undefined) {
        this.repo.releaseLease(runId, fencingToken);
        return this.repo.transitionTaskRun({
          runId,
          toState: 'BLOCKED_ON_HUMAN',
          expectedFencingToken: fencingToken,
          eventType: 'checker.pending_diff_changed',
          updates: {
            blocked_reason: 'The candidate changed while awaiting Checker capacity',
            pending_review_hash: null,
          },
        });
      }
      attempt = previousMaker;
      executionId = previousExecution.execution_id;
      attemptArtifactDir = path.join(this.orchestratorHome, 'artifacts', runId, attempt.attempt_id);
    } else {
      const maker = await this.runMaker({
        maker: assignedMaker,
        runId,
        plan,
        task,
        budgets,
        taskEffectiveRiskLevel,
        claimedRun,
        fencingToken,
        effectiveBaseSha,
        worktreePath,
        emptyRoDir,
        signal,
      }).finally(() => selected?.release());
      if ('state' in maker) return maker;
      ({ attempt, executionId, attemptArtifactDir } = maker);
    }

    // 4. GATE_RUNNING (Zero LLM)
    this.repo.transitionTaskRun({
      runId,
      toState: 'GATE_RUNNING',
      expectedFencingToken: fencingToken,
      eventType: 'gate.started',
      updates: { pending_review_hash: null },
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
      supervisor: this.gateSupervisor,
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

    this.repo.recordGateFirstPass(
      executionId,
      gateResult.passed && claimedRun.repair_attempts_used === 0,
    );
    if (!gateResult.passed) {
      const instructionViolations = gateResult.scopeGuard.violations.filter(
        (violation) => violation.code === 'AGENT_INSTRUCTIONS_MODIFIED',
      );
      if (instructionViolations.length > 0) {
        this.repo.finishAttempt({
          attemptId: attempt.attempt_id,
          status: 'NEEDS_DECISION',
          diffHash: gateResult.diffHash,
          failureFingerprint: gateResult.primaryFailureFingerprint,
          countedAgainstRepair: false,
        });
        const { decision, run } = this.repo.createDecisionChallenge({
          runId,
          executionId,
          expectedFencingToken: fencingToken,
          question: WorkerQuestionSchema.parse({
            question_id: `q_${generateUlid()}`,
            execution_id: executionId,
            category: 'permission',
            question: `Approve agent instruction changes for diff ${gateResult.diffHash}?`,
            options: [
              { id: 'approve_diff', label: 'Approve this diff' },
              { id: 'deny_diff', label: 'Reject this diff' },
            ],
            affected_paths: instructionViolations.map(({ path }) => redactText(path).redacted),
            evidence_refs: [gateResult.diffHash],
          }),
          riskLevel: 3,
          isSecurityCritical: true,
          requiredChannel: 'telegram',
          expiresAt: new Date(Date.now() + this.decisionTtlMs).toISOString(),
          blockedReason: gateResult.redactedFeedback,
          agentInstructionDiffHash: gateResult.diffHash,
          sourceId: this.sourceId,
        });
        await this.hooks?.onDecisionOpened?.(decision);
        return run;
      }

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

      const previousAttempts = this.repo
        .listAttempts(runId)
        .filter((a) => a.attempt_id !== attempt.attempt_id && a.counted_against_repair === 1);
      const gateTouchedPaths = gateResult.changes.flatMap((c) =>
        c.oldPath !== undefined ? [c.oldPath, c.path] : [c.path],
      );
      const currentGateLoopSig =
        gateResult.primaryFailureFingerprint !== null
          ? computeLoopSignature({
              normalizedErrorFingerprint: gateResult.primaryFailureFingerprint,
              touchedPaths: gateTouchedPaths,
              diffHash: gateResult.diffHash,
            })
          : null;
      const previousGateLoopSigs = previousAttempts
        .filter((a) => a.failure_fingerprint !== null && a.diff_hash !== null)
        .map((a) =>
          computeLoopSignature({
            normalizedErrorFingerprint: a.failure_fingerprint!,
            touchedPaths: gateTouchedPaths,
            diffHash: a.diff_hash,
          }),
        );
      const loopCheck = detectExecutionLoop({
        previousFailureFingerprints: previousAttempts
          .map((a) => a.failure_fingerprint)
          .filter((v): v is string => v !== null),
        currentFailureFingerprint: gateResult.primaryFailureFingerprint,
        previousDiffHashes: previousAttempts
          .map((a) => a.diff_hash)
          .filter((v): v is string => v !== null),
        currentDiffHash: gateResult.diffHash,
        previousLoopSignatures: previousGateLoopSigs,
        currentLoopSignature: currentGateLoopSig,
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
        outboxEnvelope: this.checkpointOutbox({
          runId,
          fencingToken: fencingToken,
          workItemId: plan.work_item_id,
          toState: 'RETRY_QUEUED',
        }),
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
        const failed = this.repo.transitionTaskRun({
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
        this.recordTerminalOutcome(failed, executionId);
        return failed;
      }

      return requeued;
    }

    // 5. REVIEWING (Exogenous Checker, default P1B flow; skipped only on explicit allowDirectIntegration opt-in)
    if (!this.allowDirectIntegration) {
      this.refreshProviderPolicy();
      const diffAuthors = this.repo.listDiffAuthors(runId);
      const checkerMode: CheckerMode = plan.checker_mode ?? 'exogenous';
      const candidates = this.orderProviders(this.checkerCandidates(diffAuthors, checkerMode), {
        role: 'checker',
        plan,
        task,
      });
      if (candidates.length === 0) {
        this.repo.finishAttempt({
          attemptId: attempt.attempt_id,
          status: 'COMPLETED',
          diffHash: gateResult.diffHash,
          countedAgainstRepair: false,
        });
        this.repo.releaseLease(runId, fencingToken);
        return this.repo.transitionTaskRun({
          runId,
          toState: 'BLOCKED_ON_HUMAN',
          expectedFencingToken: fencingToken,
          eventType: 'checker.ineligible_sec006',
          eventPayload: { diff_authors: diffAuthors, checker_mode: checkerMode },
          updates: {
            last_diff_hash: gateResult.diffHash,
            blocked_reason:
              checkerMode === 'same_provider_clean_session'
                ? 'No verified clean-session Checker for diff authors'
                : 'No verified exogenous Checker for diff authors (SEC-006)',
          },
        });
      }

      let failoverCount = this.checkerPool
        ? this.repo.countCheckerFailovers(runId, attempt.attempt_number)
        : 0;
      let reviewAccepted = false;
      let hadCapacityFailover = false;
      let lastCheckerCliErrorSummary: string | null = null;
      for (const checker of candidates) {
        if (this.checkerPool && !(await this.checkerPool.available(checker))) continue;
        this.refreshProviderPolicy();
        if (
          !this.overrideAllows(checker) ||
          this.poolCoolingDown(checker.modelIdentity.quota_pool_id)
        )
          continue;
        const release = this.quotaSlots.reserve(checker.modelIdentity.quota_pool_id);
        if (release === undefined) continue;
        let sameCheckerCliFp: string | null = null;
        let sameCheckerCliCount = 0;
        let candidateOutcome: TaskRunRecord | 'FAILOVER' | 'CLI_ERROR_FAILOVER' | 'INTEGRATE' =
          'FAILOVER';
        try {
          for (
            let attemptIdx = 0;
            attemptIdx < MAX_CONSECUTIVE_IDENTICAL_CHECKER_CLI_ERRORS;
            attemptIdx += 1
          ) {
            const reviewed = await this.reviewCandidate({
              checker,
              failoverCount,
              diffAuthors,
              gateResult,
              attempt,
              runId,
              plan,
              task,
              budgets,
              taskEffectiveRiskLevel,
              fencingToken,
              effectiveBaseSha,
              worktreePath,
              emptyRoDir,
            });
            if (typeof reviewed === 'object' && 'kind' in reviewed) {
              lastCheckerCliErrorSummary = reviewed.summary;
              if (sameCheckerCliFp === reviewed.fingerprint) {
                sameCheckerCliCount += 1;
              } else {
                sameCheckerCliFp = reviewed.fingerprint;
                sameCheckerCliCount = 1;
              }
              if (
                sameCheckerCliCount >= MAX_CONSECUTIVE_IDENTICAL_CHECKER_CLI_ERRORS ||
                attemptIdx + 1 >= MAX_CONSECUTIVE_IDENTICAL_CHECKER_CLI_ERRORS
              ) {
                const cooldownMs = getTransientBackoffDelayMs(
                  MAX_TRANSIENT_RETRY_ATTEMPTS - 1,
                  this.transientBackoffMs,
                );
                this.checkerPool?.recordCooldown(checker, 'CLI_ERROR', Math.max(1_000, cooldownMs));
                candidateOutcome = 'CLI_ERROR_FAILOVER';
                break;
              }
              const checkerBackoffMs = getTransientBackoffDelayMs(
                attemptIdx,
                this.transientBackoffMs,
              );
              await this.sleepFn(checkerBackoffMs, signal);
              continue;
            }
            candidateOutcome = reviewed;
            break;
          }
        } finally {
          release();
        }
        if (candidateOutcome === 'FAILOVER') {
          hadCapacityFailover = true;
          failoverCount += 1;
          continue;
        }
        if (candidateOutcome === 'CLI_ERROR_FAILOVER') {
          failoverCount += 1;
          continue;
        }
        if (candidateOutcome !== 'INTEGRATE') return candidateOutcome;
        reviewAccepted = true;
        break;
      }

      if (!reviewAccepted) {
        this.repo.finishAttempt({
          attemptId: attempt.attempt_id,
          status: 'COMPLETED',
          diffHash: gateResult.diffHash,
          countedAgainstRepair: false,
        });
        this.repo.releaseLease(runId, fencingToken);
        if (!hadCapacityFailover && lastCheckerCliErrorSummary !== null) {
          return this.repo.transitionTaskRun({
            runId,
            toState: 'BLOCKED_ON_HUMAN',
            expectedFencingToken: fencingToken,
            eventType: 'checker.repeated_cli_error_blocked',
            eventPayload: { summary: lastCheckerCliErrorSummary },
            updates: {
              last_diff_hash: gateResult.diffHash,
              blocked_reason: `Checker unavailable (CLI_ERROR): ${lastCheckerCliErrorSummary}`,
            },
          });
        }
        return this.repo.transitionTaskRun({
          runId,
          toState: 'WAITING_CAPACITY',
          outboxEnvelope: this.checkpointOutbox({
            runId,
            fencingToken: fencingToken,
            workItemId: plan.work_item_id,
            toState: 'WAITING_CAPACITY',
          }),
          expectedFencingToken: fencingToken,
          eventType: 'checker.waiting_capacity',
          updates: {
            capacity_resume_state: 'RETRY_QUEUED',
            pending_review_hash: gateResult.diffHash,
          },
        });
      }
    }

    // 6. INTEGRATING
    return withRepositoryIntegrationLock(plan.repo_path, async () => {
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

      const integrationChanges = await collectWorktreeChanges(worktreePath, effectiveBaseSha);
      if (integrationChanges.diffHash !== gateResult.diffHash) {
        this.repo.releaseLease(runId, fencingToken);
        return this.repo.transitionTaskRun({
          runId,
          toState: 'BLOCKED_ON_HUMAN',
          expectedFencingToken: fencingToken,
          eventType: 'integration.candidate_changed',
          updates: { blocked_reason: 'Candidate diff changed after deterministic validation' },
        });
      }

      const currentRun = this.repo.getTaskRun(runId)!;
      const card = this.repo.getPlanCardByTask(plan.plan_id, task.id);
      const branchRef = card?.branch_name ? buildPlanBranchRef(card.branch_name) : null;
      const existingRefSha = await resolveRefSha(plan.repo_path, currentRun.target_ref);
      const existingBranchSha =
        branchRef !== null ? await resolveRefSha(plan.repo_path, branchRef) : null;
      const refExisted = existingRefSha !== null;
      const expectedHead = existingRefSha ?? effectiveBaseSha;
      const rebaseTargetHead =
        existingRefSha !== null && existingRefSha !== effectiveBaseSha
          ? existingRefSha
          : existingBranchSha !== null && existingBranchSha !== effectiveBaseSha
            ? existingBranchSha
            : effectiveBaseSha;

      const message =
        card !== null
          ? formatCardCommitMessage(card.card_number, task.title)
          : `orch(${plan.plan_id}/${task.id}): ${task.title}`;
      let candidateCommit = await createCandidateCommit({
        worktreePath,
        expectedHead: effectiveBaseSha,
        message,
      });
      if (rebaseTargetHead !== effectiveBaseSha) {
        const rebased = await rebaseDisjointCandidate({
          worktreePath,
          baseSha: effectiveBaseSha,
          expectedHead: rebaseTargetHead,
          candidateCommit,
          changedPaths: integrationChanges.changes.flatMap(({ path, oldPath }) =>
            oldPath === undefined ? [path] : [oldPath, path],
          ),
        });
        if (!rebased) {
          this.repo.releaseLease(runId, fencingToken);
          return this.repo.transitionTaskRun({
            runId,
            toState: 'BLOCKED_ON_HUMAN',
            expectedFencingToken: fencingToken,
            eventType: 'integration.rebase_conflict',
            updates: {
              blocked_reason: 'Target ref changed incompatibly with the reviewed candidate',
            },
          });
        }
        const verified = await runDeterministicGates({
          repo: this.repo,
          supervisor: this.gateSupervisor,
          plan,
          task,
          runId,
          attemptId: attempt.attempt_id,
          makerExecutionId: executionId,
          fencingToken,
          worktreePath,
          baseSha: rebaseTargetHead,
          artifactDir: path.join(attemptArtifactDir, 'integration'),
          catalog: this.catalog,
          sourceId: this.sourceId,
          allowEmptyDiff: this.allowEmptyDiff,
          onGateProcessSpawned: this.hooks?.onGateProcessSpawned,
        });
        if (!verified.passed) {
          this.repo.releaseLease(runId, fencingToken);
          return this.repo.transitionTaskRun({
            runId,
            toState: 'BLOCKED_ON_HUMAN',
            expectedFencingToken: fencingToken,
            eventType: 'integration.rebase_gate_failed',
            updates: { blocked_reason: verified.redactedFeedback },
          });
        }
        const finalChanges = await collectWorktreeChanges(worktreePath, rebaseTargetHead);
        if (finalChanges.diffHash !== verified.diffHash)
          throw new Error('Rebased candidate changed during Gate execution');
        candidateCommit = await createCandidateCommit({
          worktreePath,
          expectedHead: rebaseTargetHead,
          message,
        });
      }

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

      if (branchRef !== null && branchRef !== currentRun.target_ref) {
        await updateRefConditional({
          repoPath: plan.repo_path,
          targetRef: branchRef,
          candidateCommit,
          expectedHead: existingBranchSha ?? effectiveBaseSha,
          refExisted: existingBranchSha !== null,
        });
      }

      await this.hooks?.onAfterUpdateRef?.({
        runId,
        integrationId: intent.integration_id,
        candidateCommit,
        targetRef: currentRun.target_ref,
      });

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

      const approvedRun = this.repo.commitIntegrationAndApprove({
        integrationId: intent.integration_id,
        runId,
        expectedFencingToken: fencingToken,
        candidateCommit,
        outboxEnvelope: integrationOutbox,
      });
      if (card !== null) {
        const lastExec = this.repo
          .listExecutions(runId)
          .find((e) => e.execution_id === executionId);
        const lastReview = this.repo.listReviews(runId).at(-1);
        const handoffNote = buildCardHandoffNote({
          cardNumber: card.card_number,
          title: task.title,
          commitSha: candidateCommit,
          changedPaths: integrationChanges.changes.map((c) => c.path),
          gateSummary: gateResult.checks
            .filter((c) => c.status === 'passed')
            .map((c) => c.gateId)
            .join(', '),
          makerSummary: lastExec?.summary ?? null,
          checkerSummary: lastReview?.summary ?? null,
        });
        this.repo.setPlanCardHandoffNote({
          planId: plan.plan_id,
          taskId: task.id,
          handoffNote,
          commitSha: candidateCommit,
          branchName: card.branch_name,
        });
      }
      this.recordTerminalOutcome(approvedRun, executionId);
      return approvedRun;
    });
  }
}
