import {
  ApprovalChallengeSchema,
  isBlockingAutonomousDegradation,
  type ApprovalChannel,
  type ApprovalChallenge,
  type ContentHash,
  type PlanConstraint,
} from '@memorybox/contracts';
import {
  buildPlanDraft,
  evaluateLevel2ActivationGate,
  generateUlid,
  validatePlan,
  type Level2ActivationAssessment,
  type LintPlanSpecOptions,
  type PlanDraftInput,
  type PlanDraftResult,
  type ValidatePlanResponse,
} from '@memorybox/orch-core';
import type {
  ApprovePlanChallengeCasResult,
  ImportPlanResult,
  OrchestratorRepository,
  PlanApprovalRecord,
} from '@memorybox/orch-persistence';
import { redactText } from '@memorybox/redaction';
import type { ContextCompilerPort } from './context-client.js';
import { runGit } from './git-worktree.js';
import { DEFAULT_DECISION_TTL_MS } from './runner.js';
import { deriveOrchestratorRepoId } from './uds-transport.js';

export class PlanValidationError extends Error {
  readonly validation: ValidatePlanResponse;

  constructor(validation: ValidatePlanResponse) {
    const summary = validation.errors.map((e) => `${e.code} (${e.path}): ${e.message}`).join('; ');
    super(`Plan validation failed: ${summary}`);
    this.name = 'PlanValidationError';
    this.validation = validation;
  }
}

export interface RequestPlanApprovalResult {
  readonly challenge: ApprovalChallenge;
  readonly approval: PlanApprovalRecord;
  readonly spec_hash: ContentHash;
  readonly plan_id: string;
}

export type DraftPlanServiceInput = Omit<PlanDraftInput, 'base_sha'> & {
  readonly base_sha?: string;
  readonly fetch_memory_constraints?: boolean;
};

export interface DraftPlanServiceResult extends PlanDraftResult {
  readonly resolved_base_sha: string;
  readonly memory_context_used: boolean;
  readonly warnings: readonly string[];
}

export type McpSubmitPlanResult =
  | {
      readonly status: 'AWAITING_OUT_OF_BAND_APPROVAL';
      readonly auto_approved: false;
      readonly plan_id: string;
      readonly spec_hash: ContentHash;
      readonly challenge: ApprovalChallenge;
      readonly reused_existing_challenge: boolean;
      readonly telegram_card_dispatched: boolean;
      readonly message: string;
    }
  | {
      readonly status: 'APPROVED';
      readonly auto_approved: false;
      readonly plan_id: string;
      readonly spec_hash: ContentHash;
      readonly challenge_id: string;
      readonly already_imported: boolean;
      readonly runs: readonly {
        readonly run_id: string;
        readonly task_id: string;
        readonly state: string;
        readonly target_ref: string;
      }[];
    }
  | {
      readonly status: 'REJECTED';
      readonly auto_approved: false;
      readonly code:
        | 'VALIDATION_FAILED'
        | 'CHALLENGE_NOT_FOUND'
        | 'SPEC_HASH_MISMATCH'
        | 'APPROVAL_DENIED_OR_EXPIRED'
        | 'FORBIDDEN_SELF_APPROVAL_FIELD';
      readonly message: string;
      readonly validation?: ValidatePlanResponse;
    };

export interface PlanStatusQuery {
  readonly planId?: string;
  readonly challengeId?: string;
  readonly specHash?: ContentHash;
}

export interface PlanStatusReport {
  readonly plan: {
    readonly plan_id: string;
    readonly repo_path: string;
    readonly version: number;
    readonly status: string;
    readonly spec_hash: string;
    readonly base_ref: string;
    readonly base_sha: string;
    readonly work_item_id: string | null;
    readonly created_at: string;
    readonly updated_at: string;
  } | null;
  readonly approval_challenges: readonly {
    readonly challenge_id: string;
    readonly plan_id: string;
    readonly spec_hash: string;
    readonly required_channel: ApprovalChannel;
    readonly status: string;
    readonly approved_by: string | null;
    readonly last_deny_cause: string | null;
    readonly expires_at: string;
    readonly created_at: string;
    readonly resolved_at: string | null;
  }[];
  readonly runs: readonly {
    readonly run_id: string;
    readonly plan_id: string;
    readonly task_id: string;
    readonly state: string;
    readonly target_ref: string;
    readonly integrated_commit: string | null;
    readonly repair_attempts_used: number;
    readonly model_calls_used: number;
    readonly blocked_reason: string | null;
    readonly last_deny_cause: string | null;
    readonly updated_at: string;
  }[];
  readonly open_decisions_count: number;
  readonly outcomes_summary: {
    readonly total: number;
    readonly integrated: number;
    readonly first_pass_provisional: number;
  };
  readonly level2_resolver_gate: Level2ActivationAssessment;
}

const FORBIDDEN_SELF_APPROVAL_KEYS = [
  'trust',
  'required_channel',
  'auto_approved',
  'auto_approve',
  'autoApprove',
  'approved',
  'approve',
  'skip_approval',
  'skipApproval',
  'origin',
  'approved_by',
  'approvedBy',
  'human_message_id',
];

function toApprovalChallenge(record: PlanApprovalRecord): ApprovalChallenge {
  return ApprovalChallengeSchema.parse({
    challenge_id: record.challenge_id,
    target_type: 'plan',
    content_hash: record.spec_hash,
    nonce: record.nonce,
    required_channel: record.required_channel,
    expires_at: record.expires_at,
    status: record.status,
  });
}

/**
 * Programmatic & MCP-backing service for `plan.draft`, `plan.validate`, `plan.submit`, and
 * `plan.status` (`P1C` -> `P3B`).
 *
 * Enforces `SEC-002` / `SEC-007`:
 * - MCP submissions (`submitFromMcp`) NEVER auto-approve and NEVER enqueue runnable tasks
 *   without an already-verified out-of-band `ApprovalChallenge` (`required_channel: 'telegram'`)
 *   bound to the exact canonical `spec_hash`.
 */
export class PlanSubmissionService {
  private readonly repo: OrchestratorRepository;
  private readonly defaultTtlMs: number;
  private readonly contextClient?: ContextCompilerPort;
  private readonly onPlanApprovalRequested?: (
    approval: PlanApprovalRecord,
  ) => Promise<boolean> | boolean;

  constructor(options: {
    readonly repo: OrchestratorRepository;
    readonly defaultTtlMs?: number;
    readonly contextClient?: ContextCompilerPort;
    readonly onPlanApprovalRequested?: (approval: PlanApprovalRecord) => Promise<boolean> | boolean;
  }) {
    this.repo = options.repo;
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_DECISION_TTL_MS;
    this.contextClient = options.contextClient;
    this.onPlanApprovalRequested = options.onPlanApprovalRequested;
  }

  /**
   * Builds and validates a canonical `PlanSpec` draft (`plan_draft`).
   * Auto-resolves `base_sha` via read-only `git rev-parse` if omitted and optionally reads
   * Memory Box context via UDS (`context:compile`, ADR-002) with graceful offline fallback.
   * Never persists an executable plan or auto-approves (`SEC-002`).
   */
  async draft(
    input: DraftPlanServiceInput,
    options?: LintPlanSpecOptions,
  ): Promise<DraftPlanServiceResult> {
    const warnings: string[] = [];
    const baseRef = input.base_ref ?? 'HEAD';
    let resolvedBaseSha = input.base_sha;

    if (resolvedBaseSha === undefined || resolvedBaseSha.trim().length === 0) {
      const rev = await runGit(input.repo_path, [
        'rev-parse',
        '--verify',
        '--end-of-options',
        `${baseRef}^{commit}`,
      ]);
      resolvedBaseSha = rev.stdout.trim();
    }

    const mergedConstraints: PlanConstraint[] = [...(input.constraints ?? [])];
    let memoryContextUsed = false;

    const initial = buildPlanDraft(
      { ...input, base_ref: baseRef, base_sha: resolvedBaseSha },
      { catalog: options?.catalog },
    );
    const initialPlan = initial.validation.plan;
    if (
      initialPlan &&
      initial.validation.valid &&
      input.fetch_memory_constraints !== false &&
      this.contextClient !== undefined
    ) {
      try {
        const allTouches = Array.from(new Set(input.tasks.flatMap((t) => t.touches_paths)));
        const firstTask = input.tasks[0];
        const ctxResp = await this.contextClient.compile(
          {
            schema_version: 1,
            principal: {
              principal_type: 'orchestrator',
              principal_id: 'orch-mcp-planner',
              workspace_id: 'local',
            },
            execution: {
              run_id: `draft_${generateUlid()}`,
              attempt_id: `att_${generateUlid()}`,
              execution_id: `exec_${generateUlid()}`,
              role: 'planner',
              provider: 'claude-code',
            },
            work_item: {
              work_item_id: input.work_item_id ?? generateUlid(),
              workspace_id: 'local',
              repo_id: deriveOrchestratorRepoId(input.repo_path),
              epoch: null,
              title: firstTask?.title ?? input.plan_id ?? 'plan-draft',
              touches_paths: allTouches,
            },
            objective: firstTask?.objective ?? 'Draft orchestrator plan',
            acceptance_criteria: ['Validate PlanSpec against closed gate catalog'],
            repository: {
              base_sha: resolvedBaseSha,
              touches_paths: allTouches,
            },
            token_budget: 1500,
            deadline_ms: 300,
            processing_policy: {
              allowed_providers: [],
              local_only: false,
              external_transmission_allowed: true,
            },
          },
          {
            role: 'planner',
            plan: initialPlan,
            task: initialPlan.tasks[0]!,
          },
        );
        if (ctxResp.degradation_reasons.some(isBlockingAutonomousDegradation)) {
          warnings.push('Context blocked by authorization or mandatory policy');
        } else if (!ctxResp.degradation_reasons.includes('MEMORY_UNAVAILABLE')) {
          memoryContextUsed = true;
          for (const factId of ctxResp.fact_ids) {
            if (!mergedConstraints.some((c) => c.id === factId)) {
              mergedConstraints.push({
                id: factId,
                authority: 'observation',
                text: `Active Memory Box constraint referenced by fact ${factId}`,
                source_ref: `memorybox:snapshot:${ctxResp.snapshot_id}`,
              });
            }
          }
        } else {
          warnings.push('Memory Box daemon offline; drafted plan without live memory constraints');
        }
      } catch (err) {
        warnings.push(
          `Memory Box context enrichment skipped: ${redactText(err instanceof Error ? err.message : String(err)).redacted}`,
        );
      }
    }

    const built = !memoryContextUsed
      ? initial
      : buildPlanDraft(
          {
            ...input,
            plan_id: initialPlan?.plan_id,
            base_ref: baseRef,
            base_sha: resolvedBaseSha,
            constraints: mergedConstraints,
          },
          { catalog: options?.catalog },
        );

    return {
      ...built,
      resolved_base_sha: resolvedBaseSha,
      memory_context_used: memoryContextUsed,
      warnings,
    };
  }

  validate(rawInput: unknown, options?: LintPlanSpecOptions): ValidatePlanResponse {
    return validatePlan(rawInput, options);
  }

  requestApproval(
    rawInput: unknown,
    options?: {
      readonly requiredChannel?: ApprovalChannel;
      readonly ttlMs?: number;
      readonly lintOptions?: LintPlanSpecOptions;
      readonly nowIso?: string;
    },
  ): RequestPlanApprovalResult {
    const validation = this.validate(rawInput, options?.lintOptions);
    if (!validation.valid || validation.plan === undefined || validation.spec_hash === undefined) {
      throw new PlanValidationError(validation);
    }

    const nowMs = options?.nowIso !== undefined ? Date.parse(options.nowIso) : Date.now();
    const effectiveNowMs = Number.isNaN(nowMs) ? Date.now() : nowMs;
    const nowIso = options?.nowIso ?? new Date(effectiveNowMs).toISOString();
    const expiresAt = new Date(
      effectiveNowMs + (options?.ttlMs ?? this.defaultTtlMs),
    ).toISOString();

    const approval = this.repo.createPlanApprovalChallenge({
      planId: validation.plan.plan_id,
      specHash: validation.spec_hash,
      requiredChannel: options?.requiredChannel ?? 'telegram',
      specJson: JSON.stringify(validation.plan),
      taskRisksJson: JSON.stringify(validation.task_risks),
      expiresAt,
      nowIso,
    });

    const challenge = toApprovalChallenge(approval);

    return {
      challenge,
      approval,
      spec_hash: validation.spec_hash,
      plan_id: validation.plan.plan_id,
    };
  }

  approveChallenge(input: {
    readonly challengeId: string;
    readonly approvedBy: string;
    readonly humanMessageId: string;
    readonly nowIso?: string;
  }): ApprovePlanChallengeCasResult {
    return this.repo.approvePlanApprovalChallengeCas(input);
  }

  submit(
    rawInput: unknown,
    options: {
      readonly challengeId: string;
      readonly lintOptions?: LintPlanSpecOptions;
      readonly nowIso?: string;
    },
  ): ImportPlanResult {
    const validation = this.validate(rawInput, options.lintOptions);
    if (!validation.valid || validation.plan === undefined || validation.spec_hash === undefined) {
      throw new PlanValidationError(validation);
    }

    return this.repo.importApprovedPlan({
      plan: validation.plan,
      specHash: validation.spec_hash,
      taskRisks: validation.task_risks,
      challengeId: options.challengeId,
      nowIso: options.nowIso,
    });
  }

  /**
   * MCP-facing submission entry point (`plan_submit`, `SEC-001`/`SEC-002`/`SEC-007`):
   * - Explicitly rejects forged self-approval fields (`auto_approve`, `approved`, `origin`, etc.).
   * - Never creates `plans` or `task_runs` until an out-of-band `ApprovalChallenge` on Telegram
   *   has been APPROVED for the exact canonical `spec_hash`.
   */
  async submitFromMcp(
    rawPlan: unknown,
    options?: {
      readonly challengeId?: string;
      readonly rawEnvelope?: Readonly<Record<string, unknown>>;
      readonly ttlMs?: number;
      readonly lintOptions?: LintPlanSpecOptions;
      readonly nowIso?: string;
    },
  ): Promise<McpSubmitPlanResult> {
    for (const envelope of [options?.rawEnvelope, rawPlan]) {
      if (!envelope || typeof envelope !== 'object') continue;
      for (const forbiddenKey of FORBIDDEN_SELF_APPROVAL_KEYS) {
        if (Object.prototype.hasOwnProperty.call(envelope, forbiddenKey)) {
          return {
            status: 'REJECTED',
            auto_approved: false,
            code: 'FORBIDDEN_SELF_APPROVAL_FIELD',
            message: `SEC-002/SEC-003 violation: field "${forbiddenKey}" cannot be supplied via MCP; plans require out-of-band Telegram approval.`,
          };
        }
      }
    }

    const validation = this.validate(rawPlan, options?.lintOptions);
    if (!validation.valid || validation.plan === undefined || validation.spec_hash === undefined) {
      return {
        status: 'REJECTED',
        auto_approved: false,
        code: 'VALIDATION_FAILED',
        message: validation.errors.map((e) => `[${e.code}] ${e.path}: ${e.message}`).join('; '),
        validation,
      };
    }

    const nowMs = options?.nowIso !== undefined ? Date.parse(options.nowIso) : Date.now();
    const effectiveNowMs = Number.isNaN(nowMs) ? Date.now() : nowMs;
    const nowIso = options?.nowIso ?? new Date(effectiveNowMs).toISOString();

    // Sweep expired open plan approvals first so stale challenges are explicitly marked EXPIRED
    this.repo.expireOpenPlanApprovals(nowIso);

    if (options?.challengeId !== undefined) {
      const existing = this.repo.getPlanApprovalChallenge(options.challengeId);
      if (existing === null || existing.required_channel !== 'telegram') {
        return {
          status: 'REJECTED',
          auto_approved: false,
          code: 'CHALLENGE_NOT_FOUND',
          message: `Approval challenge "${options.challengeId}" not found (SEC-002).`,
        };
      }
      if (existing.spec_hash !== validation.spec_hash) {
        return {
          status: 'REJECTED',
          auto_approved: false,
          code: 'SPEC_HASH_MISMATCH',
          message: `SEC-002 spec_hash mismatch: challenge "${existing.challenge_id}" is bound to "${existing.spec_hash}", but submitted plan hashed to "${validation.spec_hash}".`,
        };
      }
      if (existing.status === 'OPEN') {
        if (existing.expires_at <= nowIso) {
          this.repo.expireOpenPlanApprovals(nowIso);
          return {
            status: 'REJECTED',
            auto_approved: false,
            code: 'APPROVAL_DENIED_OR_EXPIRED',
            message: `Approval challenge "${existing.challenge_id}" expired (silence = DENY, SEC-007).`,
          };
        }
        return {
          status: 'AWAITING_OUT_OF_BAND_APPROVAL',
          auto_approved: false,
          plan_id: validation.plan.plan_id,
          spec_hash: validation.spec_hash,
          challenge: toApprovalChallenge(existing),
          reused_existing_challenge: true,
          telegram_card_dispatched: existing.card_sent_at !== null,
          message:
            'Plan is still awaiting out-of-band human approval in Telegram (SEC-002). Silence or expiration equals DENY.',
        };
      }
      if (
        existing.status !== 'APPROVED' ||
        existing.expires_at <= nowIso ||
        existing.telegram_message_id === null ||
        existing.human_message_id !== String(existing.telegram_message_id)
      ) {
        return {
          status: 'REJECTED',
          auto_approved: false,
          code: 'APPROVAL_DENIED_OR_EXPIRED',
          message: `Approval challenge "${existing.challenge_id}" is "${existing.status}" (${existing.last_deny_cause ?? 'denied'}); cannot activate plan (SEC-002/SEC-007).`,
        };
      }

      // Challenge is APPROVED and bound to exact spec_hash -> idempotently ensure plan is imported
      const imported = this.repo.importApprovedPlan({
        plan: validation.plan,
        specHash: validation.spec_hash,
        taskRisks: validation.task_risks,
        challengeId: existing.challenge_id,
        nowIso,
      });

      return {
        status: 'APPROVED',
        auto_approved: false,
        plan_id: imported.plan.plan_id,
        spec_hash: validation.spec_hash,
        challenge_id: existing.challenge_id,
        already_imported: imported.alreadyImported,
        runs: imported.runs.map((r) => ({
          run_id: r.run_id,
          task_id: r.task_id,
          state: r.state,
          target_ref: r.target_ref,
        })),
      };
    }

    const plan = validation.plan;
    const specHash = validation.spec_hash;
    const expiresAt = new Date(
      effectiveNowMs + (options?.ttlMs ?? this.defaultTtlMs),
    ).toISOString();
    const { approval, reused } = this.repo.getOrCreateTelegramPlanApproval({
      planId: plan.plan_id,
      specHash,
      specJson: JSON.stringify(plan),
      taskRisksJson: JSON.stringify(validation.task_risks),
      expiresAt,
      nowIso,
    });
    const dispatched =
      approval.card_sent_at !== null || Boolean(await this.onPlanApprovalRequested?.(approval));
    return {
      status: 'AWAITING_OUT_OF_BAND_APPROVAL',
      auto_approved: false,
      plan_id: plan.plan_id,
      spec_hash: specHash,
      challenge: toApprovalChallenge(approval),
      reused_existing_challenge: reused,
      telegram_card_dispatched: dispatched,
      message:
        'Waiting for human approval of this exact plan in Telegram. Silence or expiration equals DENY.',
    };
  }

  /**
   * Read-only status query (`plan_status`) sanitized via `@memorybox/redaction` (`SEC-008`).
   */
  getStatus(query: PlanStatusQuery = {}): PlanStatusReport {
    const now = new Date().toISOString();
    const selected = query.challengeId
      ? this.repo.getPlanApprovalChallenge(query.challengeId)
      : null;
    const challenges = (
      query.challengeId
        ? selected
          ? [selected]
          : []
        : this.repo.listPlanApprovalChallenges({ planId: query.planId, specHash: query.specHash })
    )
      .filter(
        (c) =>
          (!query.planId || query.planId === c.plan_id) &&
          (!query.specHash || query.specHash === c.spec_hash),
      )
      .map((c) =>
        c.status === 'OPEN' && c.expires_at <= now
          ? { ...c, status: 'EXPIRED', last_deny_cause: 'timeout_expired_deny' }
          : c,
      );
    const byApproval = query.challengeId !== undefined || query.specHash !== undefined;
    const resolvedPlanId = query.planId ?? (byApproval ? challenges[0]?.plan_id : undefined);
    const found = resolvedPlanId ? this.repo.getPlan(resolvedPlanId) : null;
    const missing =
      byApproval && (!challenges.length || found?.spec_hash !== challenges[0]?.spec_hash);
    const planRecord = missing ? null : found;
    const runs = missing ? [] : this.repo.listTaskRuns(resolvedPlanId);
    const runIds = new Set(runs.map((r) => r.run_id));
    const openDecisionsCount = this.repo
      .listDecisions({ status: 'OPEN' })
      .filter((d) => runIds.has(d.run_id)).length;

    const outcomes = missing
      ? []
      : this.repo.listVerifiedOutcomes(
          resolvedPlanId !== undefined ? { planId: resolvedPlanId } : undefined,
        );
    const integratedCount = outcomes.filter((o) => o.integrated === 1).length;
    const firstPassCount = outcomes.filter((o) => o.first_pass_provisional === 1).length;

    const level2Gate = evaluateLevel2ActivationGate(this.repo.listShadowResolutions());

    return {
      plan:
        planRecord !== null
          ? {
              plan_id: planRecord.plan_id,
              repo_path: planRecord.repo_path,
              version: planRecord.version,
              status: planRecord.status,
              spec_hash: planRecord.spec_hash,
              base_ref: planRecord.base_ref,
              base_sha: planRecord.base_sha,
              work_item_id: planRecord.work_item_id,
              created_at: planRecord.created_at,
              updated_at: planRecord.updated_at,
            }
          : null,
      approval_challenges: challenges.map((c) => ({
        challenge_id: c.challenge_id,
        plan_id: c.plan_id,
        spec_hash: c.spec_hash,
        required_channel: c.required_channel,
        status: c.status,
        approved_by: c.approved_by,
        last_deny_cause: c.last_deny_cause,
        expires_at: c.expires_at,
        created_at: c.created_at,
        resolved_at: c.resolved_at,
      })),
      runs: runs.map((r) => ({
        run_id: r.run_id,
        plan_id: r.plan_id,
        task_id: r.task_id,
        state: r.state,
        target_ref: r.target_ref,
        integrated_commit: r.integrated_commit,
        repair_attempts_used: r.repair_attempts_used,
        model_calls_used: r.model_calls_used,
        blocked_reason: r.blocked_reason !== null ? redactText(r.blocked_reason).redacted : null,
        last_deny_cause: r.last_deny_cause,
        updated_at: r.updated_at,
      })),
      open_decisions_count: openDecisionsCount,
      outcomes_summary: {
        total: outcomes.length,
        integrated: integratedCount,
        first_pass_provisional: firstPassCount,
      },
      level2_resolver_gate: level2Gate,
    };
  }
}
