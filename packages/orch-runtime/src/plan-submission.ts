import {
  ApprovalChallengeSchema,
  isBlockingAutonomousDegradation,
  type ApprovalChannel,
  type ApprovalChallenge,
  type ContentHash,
  type PlanConstraint,
  type PlanSpec,
} from '@memorybox/contracts';
import {
  buildAnticipatedQuestionConstraints,
  buildPlanDraft,
  convertCardsToPlanDraftTasks,
  evaluateLevel2ActivationGate,
  generateUlid,
  renderCardsBoardMarkdown,
  validateAnticipatedQuestions,
  validateCardDefinitions,
  validatePlan,
  type AnticipatedQuestionInput,
  type CardDefinitionInput,
  type CardStatus,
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
import type { DoctorReport } from './doctor.js';
import { isAccessibleGitRepo, runGit } from './git-worktree.js';
import {
  createSafeInitialCommit,
  inspectRepoPreflight,
  runBaselineGatePreflight,
  type BaselineGatePreflightResult,
  type RepoPreflightReport,
} from './repo-preflight.js';
import { resolveGateCatalogAtCommit, resolveGateCatalogForRepo } from './repo-stack.js';
import { DEFAULT_DECISION_TTL_MS } from './runner.js';
import { deriveOrchestratorRepoId } from './uds-transport.js';
import {
  checkWorkerEligibilityPreflight,
  type WorkerEligibilityPreflightResult,
} from './worker-eligibility.js';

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

export type DraftPlanServiceInput = Omit<PlanDraftInput, 'base_sha' | 'tasks'> & {
  readonly tasks?: PlanDraftInput['tasks'];
  readonly cards?: readonly CardDefinitionInput[];
  readonly anticipated_questions?: readonly AnticipatedQuestionInput[];
  readonly base_sha?: string;
  readonly fetch_memory_constraints?: boolean;
  /**
   * When `true` on a repository without `HEAD`, creates a safe initial commit (checking
   * `.gitignore` and scanning with `@memorybox/redaction`, fail-closed on secrets) so planning
   * can anchor to a real `base_sha`.
   */
  readonly create_initial_commit?: boolean;
};

export interface DraftPlanServiceResult extends PlanDraftResult {
  readonly resolved_base_sha: string;
  readonly memory_context_used: boolean;
  readonly warnings: readonly string[];
  readonly preflight?: RepoPreflightReport;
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
        | 'FORBIDDEN_SELF_APPROVAL_FIELD'
        | 'PREFLIGHT_FAILED'
        | 'PREFLIGHT_NO_ELIGIBLE_WORKERS'
        | 'PREFLIGHT_MISSING_HEAD'
        | 'PREFLIGHT_UNCOMMITTED_CHANGES'
        | 'PREFLIGHT_BASELINE_FAILED';
      readonly message: string;
      readonly validation?: ValidatePlanResponse;
      readonly preflight?: {
        readonly doctor?: DoctorReport;
        readonly workers?: WorkerEligibilityPreflightResult;
        readonly repo?: RepoPreflightReport;
        readonly baseline?: BaselineGatePreflightResult;
      };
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
  readonly cards?: readonly {
    readonly card_number: number;
    readonly task_id: string;
    readonly title: string;
    readonly goal: string;
    readonly status: CardStatus;
    readonly depends_on: readonly string[];
    readonly touches_paths: readonly string[];
    readonly out_of_scope: string;
    readonly max_minutes: number;
    readonly max_attempts: number;
    readonly handoff_note: string | null;
    readonly commit_sha: string | null;
    readonly branch_name: string | null;
  }[];
  readonly anticipated_questions?: readonly {
    readonly question_index: number;
    readonly question: string;
    readonly suggested_default: string;
    readonly chosen_answer: string;
  }[];
  readonly publications?: readonly {
    readonly publication_id: string;
    readonly branch_name: string;
    readonly head_sha: string | null;
    readonly consolidated_review_status: string;
    readonly push_status: string;
    readonly pr_status: string;
    readonly pr_number: number | null;
    readonly pr_url: string | null;
  }[];
  readonly board_markdown?: string | null;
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
  private readonly orchestratorHome?: string;
  private readonly preflightChecker?: () => Promise<DoctorReport> | DoctorReport;
  private readonly workerEligibilityChecker?: (
    plan: PlanSpec,
  ) => Promise<WorkerEligibilityPreflightResult> | WorkerEligibilityPreflightResult;
  private readonly runBaselineGate: boolean;
  private readonly onPlanApprovalRequested?: (
    approval: PlanApprovalRecord,
  ) => Promise<boolean> | boolean;

  constructor(options: {
    readonly repo: OrchestratorRepository;
    readonly defaultTtlMs?: number;
    readonly contextClient?: ContextCompilerPort;
    readonly orchestratorHome?: string;
    readonly preflightChecker?: () => Promise<DoctorReport> | DoctorReport;
    readonly workerEligibilityChecker?: (
      plan: PlanSpec,
    ) => Promise<WorkerEligibilityPreflightResult> | WorkerEligibilityPreflightResult;
    readonly runBaselineGate?: boolean;
    readonly onPlanApprovalRequested?: (approval: PlanApprovalRecord) => Promise<boolean> | boolean;
  }) {
    this.repo = options.repo;
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_DECISION_TTL_MS;
    this.contextClient = options.contextClient;
    this.orchestratorHome = options.orchestratorHome;
    this.preflightChecker = options.preflightChecker;
    this.workerEligibilityChecker = options.workerEligibilityChecker;
    this.runBaselineGate = options.runBaselineGate ?? true;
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
    let preflight: RepoPreflightReport | undefined;

    const rawTouches = Array.from(
      new Set([
        ...(input.tasks ?? []).flatMap((t) => t.touches_paths),
        ...(input.cards ?? []).flatMap((c) => c.touches_paths),
      ]),
    );

    const anticipatedCheck = validateAnticipatedQuestions(input.anticipated_questions);
    if (!anticipatedCheck.valid) {
      return {
        draft: {
          schema_version: 1,
          plan_id: input.plan_id ?? 'plan-invalid-questions',
          version: input.version ?? 1,
          repo_path: input.repo_path,
          base_ref: baseRef,
          tasks: input.tasks ?? [],
        },
        validation: {
          valid: false,
          task_risks: [],
          errors: anticipatedCheck.errors,
          warnings: [],
        },
        available_gates: [],
        resolved_base_sha: resolvedBaseSha ?? '',
        memory_context_used: false,
        warnings,
      };
    }

    if (await isAccessibleGitRepo(input.repo_path)) {
      preflight = await inspectRepoPreflight(input.repo_path);
      if (
        !preflight.hasHead &&
        (resolvedBaseSha === undefined || resolvedBaseSha.trim().length === 0)
      ) {
        if (input.create_initial_commit === true) {
          const initialCommit = await createSafeInitialCommit(input.repo_path);
          resolvedBaseSha = initialCommit.commitSha;
          preflight = await inspectRepoPreflight(input.repo_path);
          warnings.push(
            `Created safe initial commit ${resolvedBaseSha.slice(0, 10)} (${initialCommit.filesCommitted} file(s), gitignore=${initialCommit.createdGitignore ? 'created' : 'existing'})`,
          );
        } else {
          const proposal = preflight.initialCommitProposal;
          const availableGates = Object.keys(
            options?.catalog ??
              resolveGateCatalogForRepo(input.repo_path, {
                mode: 'planning',
                touchesPathsHint: rawTouches,
              }).catalog,
          ).sort();
          const proposalHint =
            proposal !== null && !proposal.safeToCommit
              ? `Secret scan blocked initial commit (${proposal.secretsFoundCount} finding(s): ${proposal.secretSummary ?? 'secrets detected'}). Remove secrets before committing.`
              : `Repository has no HEAD commit yet (${proposal?.candidateFilesCount ?? 0} file(s), .gitignore=${proposal?.hasGitignore ? 'present' : 'missing'}, secrets=0). Pass create_initial_commit: true or create an initial commit before approval.`;
          warnings.push(proposalHint);
          return {
            draft: {
              schema_version: 1,
              plan_id: input.plan_id ?? 'plan-awaiting-initial-commit',
              version: input.version ?? 1,
              repo_path: input.repo_path,
              base_ref: baseRef,
              tasks: input.tasks ?? [],
            },
            validation: {
              valid: false,
              task_risks: [],
              errors: [
                {
                  code: 'REPO_MISSING_HEAD',
                  path: 'base_sha',
                  message: proposalHint,
                },
              ],
              warnings: [],
            },
            available_gates: availableGates,
            resolved_base_sha: '',
            memory_context_used: false,
            warnings,
            preflight,
          };
        }
      }

      if (preflight.isDirty) {
        warnings.push(
          `Repository has ${preflight.uncommittedChanges.length} uncommitted change(s): ${redactText(preflight.uncommittedChanges.slice(0, 10).join(', ')).redacted}. Commit or explicitly acknowledge them before approval.`,
        );
      }
    }

    if (resolvedBaseSha === undefined || resolvedBaseSha.trim().length === 0) {
      const rev = await runGit(input.repo_path, [
        'rev-parse',
        '--verify',
        '--end-of-options',
        `${baseRef}^{commit}`,
      ]);
      resolvedBaseSha = rev.stdout.trim();
    }

    const effectiveCatalog =
      options?.catalog ??
      resolveGateCatalogAtCommit(input.repo_path, resolvedBaseSha, {
        mode: 'planning',
        touchesPathsHint: rawTouches,
      }).catalog;

    let draftTasks = input.tasks ?? [];
    if (input.cards !== undefined) {
      const cardValidation = validateCardDefinitions(input.cards, { catalog: effectiveCatalog });
      if (!cardValidation.valid) {
        return {
          draft: {
            schema_version: 1,
            plan_id: input.plan_id ?? 'plan-invalid-cards',
            version: input.version ?? 1,
            repo_path: input.repo_path,
            base_ref: baseRef,
            base_sha: resolvedBaseSha,
            cards: input.cards,
          },
          validation: {
            valid: false,
            task_risks: [],
            errors: cardValidation.errors,
            warnings: [],
          },
          available_gates: Object.keys(effectiveCatalog).sort(),
          resolved_base_sha: resolvedBaseSha,
          memory_context_used: false,
          warnings,
          ...(preflight !== undefined ? { preflight } : {}),
        };
      }
      draftTasks = convertCardsToPlanDraftTasks(cardValidation.cards);
    }

    const mergedConstraints: PlanConstraint[] = [
      ...(input.constraints ?? []),
      ...buildAnticipatedQuestionConstraints(anticipatedCheck.questions),
    ];
    let memoryContextUsed = false;

    const allTouches = Array.from(new Set(draftTasks.flatMap((t) => t.touches_paths)));

    const initial = buildPlanDraft(
      {
        ...input,
        tasks: draftTasks,
        constraints: mergedConstraints,
        base_ref: baseRef,
        base_sha: resolvedBaseSha,
      },
      { catalog: effectiveCatalog },
    );
    const initialPlan = initial.validation.plan;
    if (
      initialPlan &&
      initial.validation.valid &&
      input.fetch_memory_constraints !== false &&
      this.contextClient !== undefined
    ) {
      try {
        const firstTask = draftTasks[0];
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
            tasks: draftTasks,
            plan_id: initialPlan?.plan_id,
            base_ref: baseRef,
            base_sha: resolvedBaseSha,
            constraints: mergedConstraints,
          },
          { catalog: effectiveCatalog },
        );

    return {
      ...built,
      resolved_base_sha: resolvedBaseSha,
      memory_context_used: memoryContextUsed,
      warnings,
      ...(preflight !== undefined ? { preflight } : {}),
    };
  }

  validate(rawInput: unknown, options?: LintPlanSpecOptions): ValidatePlanResponse {
    if (options?.catalog !== undefined) {
      return validatePlan(rawInput, options);
    }
    if (rawInput !== null && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
      const candidate = rawInput as {
        readonly repo_path?: unknown;
        readonly base_sha?: unknown;
        readonly tasks?: unknown;
      };
      if (typeof candidate.repo_path === 'string' && candidate.repo_path.trim().length > 0) {
        const touchesHint = Array.isArray(candidate.tasks)
          ? candidate.tasks.flatMap((t) =>
              t !== null &&
              typeof t === 'object' &&
              Array.isArray((t as { readonly touches_paths?: unknown }).touches_paths)
                ? ((t as { readonly touches_paths: unknown[] }).touches_paths.filter(
                    (p): p is string => typeof p === 'string',
                  ) as string[])
                : [],
            )
          : [];
        try {
          const resolved =
            typeof candidate.base_sha === 'string' && /^[0-9a-f]{40}$/i.test(candidate.base_sha)
              ? resolveGateCatalogAtCommit(candidate.repo_path, candidate.base_sha, {
                  mode: 'planning',
                  touchesPathsHint: touchesHint,
                })
              : resolveGateCatalogForRepo(candidate.repo_path, {
                  mode: 'planning',
                  touchesPathsHint: touchesHint,
                });
          return validatePlan(rawInput, { ...options, catalog: resolved.catalog });
        } catch (err) {
          return {
            valid: false,
            task_risks: [],
            errors: [
              {
                code: 'INVALID_GATE_CONFIG',
                path: '.orch/gate.yml',
                message: redactText(err instanceof Error ? err.message : String(err)).redacted,
              },
            ],
            warnings: [],
          };
        }
      }
    }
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
      readonly acknowledgeUncommitted?: boolean;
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

    // Pre-approval mandatory preflight (Fase 2.2-A): surface environment, worker eligibility,
    // HEAD, uncommitted changes, and baseline Gate failures BEFORE sending a Telegram card.
    if (this.preflightChecker !== undefined) {
      const doctor = await this.preflightChecker();
      if (!doctor.ok) {
        return {
          status: 'REJECTED',
          auto_approved: false,
          code: 'PREFLIGHT_FAILED',
          message: redactText(`Preflight (orch doctor) failed before approval: ${doctor.summary}`)
            .redacted,
          preflight: { doctor },
        };
      }
    }

    if (this.workerEligibilityChecker !== undefined || this.orchestratorHome !== undefined) {
      const workers =
        this.workerEligibilityChecker !== undefined
          ? await this.workerEligibilityChecker(plan)
          : await checkWorkerEligibilityPreflight({
              repo: this.repo,
              orchestratorHome: this.orchestratorHome,
              checkerMode: plan.checker_mode ?? 'exogenous',
            });
      if (!workers.ok) {
        return {
          status: 'REJECTED',
          auto_approved: false,
          code: 'PREFLIGHT_NO_ELIGIBLE_WORKERS',
          message: redactText(
            `Preflight worker eligibility failed before approval: ${workers.summary}`,
          ).redacted,
          preflight: { workers },
        };
      }
    }

    if (await isAccessibleGitRepo(plan.repo_path)) {
      const repoPreflight = await inspectRepoPreflight(plan.repo_path);
      if (!repoPreflight.hasHead) {
        return {
          status: 'REJECTED',
          auto_approved: false,
          code: 'PREFLIGHT_MISSING_HEAD',
          message:
            'Repository has no HEAD commit yet. Run plan_draft with create_initial_commit: true (or commit a clean baseline) before requesting approval.',
          preflight: { repo: repoPreflight },
        };
      }
      if (repoPreflight.isDirty && options?.acknowledgeUncommitted !== true) {
        return {
          status: 'REJECTED',
          auto_approved: false,
          code: 'PREFLIGHT_UNCOMMITTED_CHANGES',
          message: redactText(
            `Repository has ${repoPreflight.uncommittedChanges.length} uncommitted change(s) (${repoPreflight.uncommittedChanges.slice(0, 10).join(', ')}). Commit them or explicitly confirm acknowledge_uncommitted: true before approval.`,
          ).redacted,
          preflight: { repo: repoPreflight },
        };
      }
      if (this.runBaselineGate) {
        const baseline = await runBaselineGatePreflight({
          repoPath: plan.repo_path,
          baseSha: plan.base_sha,
          plan,
          catalog: options?.lintOptions?.catalog,
        });
        if (!baseline.ok) {
          return {
            status: 'REJECTED',
            auto_approved: false,
            code: 'PREFLIGHT_BASELINE_FAILED',
            message: baseline.summaryRedacted,
            preflight: { repo: repoPreflight, baseline },
          };
        }
      }
    }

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

    const cards = planRecord !== null ? this.repo.listPlanCards(planRecord.plan_id) : [];
    const anticipatedQuestions =
      planRecord !== null ? this.repo.listPlanAnticipatedQuestions(planRecord.plan_id) : [];
    const publications =
      planRecord !== null ? this.repo.listPlanPublications(planRecord.plan_id) : [];
    const runByTaskId = new Map(runs.map((r) => [r.task_id, r]));
    const boardMarkdown =
      planRecord !== null && cards.length > 0
        ? renderCardsBoardMarkdown({
            planId: planRecord.plan_id,
            planStatus: planRecord.status,
            branchName: publications[0]?.branch_name ?? cards[0]?.branch_name ?? null,
            prUrl: publications.find((p) => p.pr_url !== null)?.pr_url ?? null,
            cards: cards.map((card) => ({
              card_number: card.card_number,
              task_id: card.task_id,
              title: card.title,
              status: card.status,
              depends_on: JSON.parse(card.depends_on_json) as string[],
              commit_sha: card.commit_sha,
              branch_name: card.branch_name,
              blocked_reason: runByTaskId.get(card.task_id)?.blocked_reason ?? null,
            })),
          })
        : null;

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
      ...(cards.length > 0
        ? {
            cards: cards.map((card) => ({
              card_number: card.card_number,
              task_id: card.task_id,
              title: redactText(card.title).redacted,
              goal: redactText(card.goal).redacted,
              status: card.status,
              depends_on: JSON.parse(card.depends_on_json) as string[],
              touches_paths: JSON.parse(card.touches_paths_json) as string[],
              out_of_scope: redactText(card.out_of_scope).redacted,
              max_minutes: card.max_minutes,
              max_attempts: card.max_attempts,
              handoff_note:
                card.handoff_note !== null ? redactText(card.handoff_note).redacted : null,
              commit_sha: card.commit_sha,
              branch_name: card.branch_name,
            })),
          }
        : {}),
      ...(anticipatedQuestions.length > 0
        ? {
            anticipated_questions: anticipatedQuestions.map((q) => ({
              question_index: q.question_index,
              question: redactText(q.question).redacted,
              suggested_default: redactText(q.suggested_default).redacted,
              chosen_answer: redactText(q.chosen_answer).redacted,
            })),
          }
        : {}),
      ...(publications.length > 0
        ? {
            publications: publications.map((p) => ({
              publication_id: p.publication_id,
              branch_name: p.branch_name,
              head_sha: p.head_sha,
              consolidated_review_status: p.consolidated_review_status,
              push_status: p.push_status,
              pr_status: p.pr_status,
              pr_number: p.pr_number,
              pr_url: p.pr_url !== null ? redactText(p.pr_url).redacted : null,
            })),
          }
        : {}),
      ...(boardMarkdown !== null ? { board_markdown: boardMarkdown } : {}),
      level2_resolver_gate: level2Gate,
    };
  }
}
