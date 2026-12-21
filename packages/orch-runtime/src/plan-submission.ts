import {
  ApprovalChallengeSchema,
  type ApprovalChannel,
  type ApprovalChallenge,
  type ContentHash,
} from '@memorybox/contracts';
import {
  validatePlan,
  type LintPlanSpecOptions,
  type ValidatePlanResponse,
} from '@memorybox/orch-core';
import type {
  ApprovePlanChallengeCasResult,
  ImportPlanResult,
  OrchestratorRepository,
  PlanApprovalRecord,
} from '@memorybox/orch-persistence';
import { DEFAULT_DECISION_TTL_MS } from './runner.js';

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

/**
 * Programmatic `plan.validate` / `plan.submit` service (P1C; ready for MCP exposure in P3B).
 * Enforces `SEC-002`: a plan can only be submitted/activated with an out-of-band APPROVED
 * `ApprovalChallenge` bound to its exact canonical `spec_hash`.
 */
export class PlanSubmissionService {
  private readonly repo: OrchestratorRepository;
  private readonly defaultTtlMs: number;

  constructor(options: { readonly repo: OrchestratorRepository; readonly defaultTtlMs?: number }) {
    this.repo = options.repo;
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_DECISION_TTL_MS;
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
      requiredChannel: options?.requiredChannel ?? 'interactive_verified',
      expiresAt,
      nowIso,
    });

    const challenge = ApprovalChallengeSchema.parse({
      challenge_id: approval.challenge_id,
      target_type: 'plan',
      content_hash: approval.spec_hash,
      nonce: approval.nonce,
      required_channel: approval.required_channel,
      expires_at: approval.expires_at,
      status: approval.status,
    });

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
}
