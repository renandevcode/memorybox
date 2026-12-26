import { createHash, randomBytes } from 'node:crypto';
import type BetterSqlite3 from 'better-sqlite3';
import {
  ApprovalChallengeSchema,
  CheckerResultSchema,
  ContentHashSchema,
  MemoryExposureSchema,
  OutboxEventEnvelopeSchema,
  PlanSpecSchema,
  VerifiedOutcomeSchema,
  type ApprovalChannel,
  type ApprovalStatus,
  type ApprovalTargetType,
  type CheckerResult,
  type CheckerVerdict,
  type ContentHash,
  type EventReceiptStatus,
  type GateStatus,
  type MemoryExposure,
  type MemoryExposureMode,
  type OutboxEventEnvelope,
  type PlanSpec,
  type PlanTask,
  type RiskLevel,
  type VerifiedOutcome,
  type WorkerQuestion,
} from '@memorybox/contracts';
import {
  CANCELLABLE_TASK_RUN_STATES,
  assertValidTaskRunTransition,
  computeCanonicalSpecHash,
  evaluateLevel2ActivationGate,
  MAX_ACTIVE_L2_RESOLUTIONS_PER_WORK_ITEM,
  MAX_MEMORY_CANDIDATES_PER_PLAN,
  normalizeHandoffNote,
  parseAnticipatedQuestionConstraints,
  partitionIndependentCardGroups,
  taskRunStateToCardStatus,
  validatePlan,
  generateEntityId,
  generateUlid,
  type CardStatus,
  type HandoffMemoryCandidate,
  type PrGroupingMode,
  type ResolutionMode,
  type StateTransitionOptions,
  type TaskRiskAssessment,
  type TaskRunState,
  type ModelIdentity,
} from '@memorybox/orch-core';

export class StaleFencingTokenError extends Error {
  readonly runId: string;
  readonly expectedToken: number;
  readonly actualToken: number;

  constructor(runId: string, expectedToken: number, actualToken: number) {
    super(
      `Stale fencing_token for run "${runId}": expected ${expectedToken}, current is ${actualToken} (SEC-010)`,
    );
    this.name = 'StaleFencingTokenError';
    this.runId = runId;
    this.expectedToken = expectedToken;
    this.actualToken = actualToken;
  }
}

export class EntityNotFoundError extends Error {
  constructor(entity: string, id: string) {
    super(`${entity} not found: "${id}"`);
    this.name = 'EntityNotFoundError';
  }
}

export interface PlanRecord {
  readonly plan_id: string;
  readonly version: number;
  readonly work_item_id: string | null;
  readonly repo_path: string;
  readonly base_ref: string;
  readonly base_sha: string;
  readonly spec_hash: string;
  readonly spec_json: string;
  readonly status: 'IMPORTED' | 'APPROVED' | 'RUNNING' | 'COMPLETED' | 'CANCELLED';
  readonly created_at: string;
  readonly updated_at: string;
}

export interface TaskRecord {
  readonly plan_id: string;
  readonly task_id: string;
  readonly title: string;
  readonly objective: string;
  readonly depends_on_json: string;
  readonly touches_paths_json: string;
  readonly forbidden_paths_json: string;
  readonly acceptance_json: string;
  readonly authorized_effects_json: string;
  readonly derived_risk_level: number;
  readonly effective_risk_level: number;
  readonly max_repair_attempts: number;
  readonly max_wall_minutes: number;
  readonly max_idle_minutes: number;
  readonly max_model_calls: number;
  readonly task_json: string;
  readonly created_at: string;
}

export interface TaskRunRecord {
  readonly run_id: string;
  readonly plan_id: string;
  readonly task_id: string;
  readonly work_item_id: string | null;
  readonly base_sha: string;
  readonly target_ref: string;
  readonly state: TaskRunState;
  readonly fencing_token: number;
  readonly repair_attempts_used: number;
  readonly model_calls_used: number;
  readonly estimated_cost_usd: number;
  readonly last_diff_hash: string | null;
  readonly last_failure_fingerprint: string | null;
  readonly last_gate_feedback: string | null;
  readonly last_decision_feedback: string | null;
  readonly last_deny_cause: string | null;
  readonly snapshot_id: string | null;
  readonly briefing_hash: string | null;
  readonly worktree_path: string | null;
  readonly blocked_reason: string | null;
  readonly integrated_commit: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly capacity_resume_state: 'QUEUED' | 'RETRY_QUEUED' | null;
  readonly capacity_wait_ms: number;
  readonly pending_review_hash: string | null;
  readonly completed_at: string | null;
}

export interface LeaseRecord {
  readonly run_id: string;
  readonly holder_id: string;
  readonly fencing_token: number;
  readonly acquired_at: string;
  readonly heartbeat_at: string;
  readonly expires_at: string;
}

export type AttemptRole = 'maker' | 'checker' | 'architect';
export type AttemptStatus =
  'RUNNING' | 'COMPLETED' | 'FAILED' | 'NEEDS_DECISION' | 'RECOVERED' | 'CANCELLED';

export interface AttemptRecord {
  readonly attempt_id: string;
  readonly run_id: string;
  readonly attempt_number: number;
  readonly role: AttemptRole;
  readonly status: AttemptStatus;
  readonly diff_hash: string | null;
  readonly failure_fingerprint: string | null;
  readonly counted_against_repair: number;
  readonly started_at: string;
  readonly finished_at: string | null;
}

export type ExecutionStatus =
  'SPAWNED' | 'EXITED' | 'TIMED_OUT' | 'KILLED' | 'INFRA_FAILURE' | 'RECOVERED';

export interface ExecutionRecord {
  readonly execution_id: string;
  readonly skill_pack_digests: string;
  readonly attempt_id: string;
  readonly run_id: string;
  readonly provider: string;
  readonly adapter: ModelIdentity['adapter'] | null;
  readonly model_provider: string | null;
  readonly model_id: string | null;
  readonly quota_pool_id: string | null;
  readonly identity_verified: 0 | 1;
  readonly contributed_diff: 0 | 1 | null;
  readonly model: string | null;
  readonly cli_version: string | null;
  readonly billing_mode: string;
  readonly status: ExecutionStatus;
  readonly pid: number | null;
  readonly pgid: number | null;
  readonly proc_start_time: string | null;
  readonly exit_code: number | null;
  readonly signal: string | null;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cost_usd: number;
  readonly duration_ms: number;
  readonly stdout_path: string | null;
  readonly stderr_path: string | null;
  readonly summary: string | null;
  readonly invocation_outcome?: string | null;
  readonly started_at: string;
  readonly finished_at: string | null;
}

export interface GateRunRecord {
  readonly gate_run_id: string;
  readonly run_id: string;
  readonly attempt_id: string;
  readonly execution_id: string | null;
  readonly gate_id: string;
  readonly status: GateStatus;
  readonly exit_code: number;
  readonly duration_ms: number;
  readonly config_sha: string | null;
  readonly failure_fingerprint: string | null;
  readonly output_redacted: string;
  readonly created_at: string;
}

export interface ReviewRecord {
  readonly review_id: string;
  readonly run_id: string;
  readonly attempt_id: string;
  readonly execution_id: string | null;
  readonly checker_provider: string;
  readonly checker_model: string | null;
  readonly verdict: CheckerVerdict;
  readonly scope_compliant: number;
  readonly summary: string;
  readonly evidence_json: string;
  readonly concerns_json: string;
  readonly created_at: string;
}

export interface DecisionRecord {
  readonly decision_id: string;
  readonly run_id: string;
  readonly execution_id: string | null;
  readonly challenge_id: string;
  readonly agent_instruction_diff_hash: string | null;
  readonly target_type: ApprovalTargetType;
  readonly content_hash: string;
  readonly nonce: string;
  readonly required_channel: ApprovalChannel;
  readonly risk_level: RiskLevel;
  readonly is_security_critical: number;
  readonly status: ApprovalStatus;
  readonly question_json: string;
  readonly chosen_option_id: string | null;
  readonly answered_by: string | null;
  readonly human_message_id: string | null;
  readonly scope: 'work_item' | 'project' | 'org';
  readonly reusable: number;
  readonly last_deny_cause: string | null;
  readonly telegram_chat_id: string | null;
  readonly telegram_message_id: number | null;
  readonly card_sent_at: string | null;
  readonly card_send_count: number;
  readonly rule_proposed: number;
  readonly expires_at: string;
  readonly created_at: string;
  readonly resolved_at: string | null;
}

export interface TelegramUpdateRecord {
  readonly update_id: number;
  readonly from_id: number | null;
  readonly chat_id: number | null;
  readonly chat_type: string | null;
  readonly kind: 'callback_query' | 'message' | 'ignored';
  readonly authorized: number;
  readonly payload_redacted: string;
  readonly processed_at: string;
}

export type NotifiableRunState = 'APPROVED' | 'BLOCKED_ON_HUMAN' | 'FAILED_TERMINAL';

export interface TelegramRunNotificationRecord {
  readonly dedupe_key: string;
  readonly run_id: string;
  readonly state: NotifiableRunState;
  readonly event_seq: number | null;
  readonly telegram_message_id: number | null;
  readonly sent_at: string;
}

export type TelegramMemoryReviewCardStatus = 'SENT' | 'APPROVED' | 'REJECTED' | 'ALREADY_RESOLVED';

export interface TelegramMemoryReviewCardRecord {
  readonly item_id: string;
  readonly lifecycle: 'proposed' | 'contested';
  readonly scope: string;
  readonly epistemic_type: string;
  readonly title: string;
  readonly summary: string;
  readonly origin: string;
  readonly telegram_chat_id: string;
  readonly telegram_message_id: number | null;
  readonly utc_day: string;
  readonly status: TelegramMemoryReviewCardStatus;
  readonly sent_at: string;
  readonly resolved_at: string | null;
}

export interface PlanCardRecord {
  readonly plan_id: string;
  readonly card_number: number;
  readonly task_id: string;
  readonly title: string;
  readonly goal: string;
  readonly done_when_json: string;
  readonly depends_on_json: string;
  readonly touches_paths_json: string;
  readonly out_of_scope: string;
  readonly max_minutes: number;
  readonly max_attempts: number;
  readonly status: CardStatus;
  readonly handoff_note: string | null;
  readonly commit_sha: string | null;
  readonly branch_name: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface PlanAnticipatedQuestionRecord {
  readonly plan_id: string;
  readonly question_index: number;
  readonly question: string;
  readonly suggested_default: string;
  readonly chosen_answer: string;
  readonly approved_with_plan: number;
  readonly created_at: string;
}

export type ConsolidatedReviewStatus = 'PENDING' | 'PASSED' | 'FAILED' | 'SKIPPED';
export type PublicationPushStatus = 'PENDING' | 'PUSHED' | 'FAILED' | 'SKIPPED';
export type PublicationPrStatus = 'PENDING' | 'CREATED' | 'RECONCILED' | 'FAILED' | 'SKIPPED';

export interface PlanPublicationRecord {
  readonly publication_id: string;
  readonly plan_id: string;
  readonly branch_name: string;
  readonly base_ref: string;
  readonly base_sha: string;
  readonly head_sha: string | null;
  readonly card_numbers_json: string;
  readonly consolidated_review_status: ConsolidatedReviewStatus;
  readonly consolidated_review_summary: string | null;
  readonly push_status: PublicationPushStatus;
  readonly pr_status: PublicationPrStatus;
  readonly pr_number: number | null;
  readonly pr_url: string | null;
  readonly handoff_proposals_emitted: number;
  readonly last_error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export type HumanDecisionCasResult =
  | {
      readonly applied: true;
      readonly decision: DecisionRecord;
      readonly run: TaskRunRecord;
    }
  | {
      readonly applied: false;
      readonly reason: 'not_found' | 'already_resolved' | 'expired';
      readonly decision: DecisionRecord | null;
    };

export type RunActionCasResult =
  | {
      readonly applied: true;
      readonly action: 'retry' | 'skip' | 'abort';
      readonly run: TaskRunRecord;
      readonly affectedRunIds: readonly string[];
    }
  | {
      readonly applied: false;
      readonly reason: 'not_found' | 'not_actionable';
      readonly run: TaskRunRecord | null;
    };

export type RuleProposalCasResult =
  | { readonly applied: true; readonly proposalId: string; readonly decision: DecisionRecord }
  | { readonly applied: false; readonly reason: 'not_found' | 'not_approved' | 'already_proposed' };

export type IntegrationIntentStatus = 'PENDING' | 'COMMITTED' | 'ABORTED' | 'CONFLICT';

export interface IntegrationIntentRecord {
  readonly integration_id: string;
  readonly run_id: string;
  readonly attempt_id: string;
  readonly fencing_token: number;
  readonly target_ref: string;
  readonly expected_head: string;
  readonly ref_existed: number;
  readonly candidate_commit: string;
  readonly status: IntegrationIntentStatus;
  readonly error_detail: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface ProviderHealthRecord {
  readonly provider: string;
  readonly status: 'HEALTHY' | 'COOLDOWN' | 'DISABLED';
  readonly consecutive_failures: number;
  readonly last_error_kind: string | null;
  readonly last_error_at: string | null;
  readonly resume_at: string | null;
  readonly updated_at: string;
}

export interface EventRecord {
  readonly seq: number;
  readonly event_id: string;
  readonly stream: string;
  readonly stream_seq: number;
  readonly run_id: string | null;
  readonly event_type: string;
  readonly fencing_token: number | null;
  readonly payload_json: string;
  readonly created_at: string;
}

export type OutboxStatus = 'PENDING' | 'SENT' | 'FAILED_RETRYABLE' | 'FAILED_PERMANENT';

export interface OutboxRecord {
  readonly outbox_id: number;
  readonly event_id: string;
  readonly stream: string;
  readonly stream_seq: number;
  readonly event_type: string;
  readonly envelope_json: string;
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly next_attempt_at: string | null;
  readonly last_error: string | null;
  readonly receipt_status: EventReceiptStatus | null;
  readonly persisted_sequence: number | null;
  readonly projected_sequence: number | null;
  readonly created_at: string;
  readonly sent_at: string | null;
}

export type LearningFindingKind = 'lint_test' | 'anchored_fact' | 'skill_candidate' | 'review_flag';
export type LearningFindingStatus = 'shadow' | 'proposed_emitted' | 'dismissed';

export interface LearningFindingRecord {
  readonly finding_id: string;
  readonly content_hash: string;
  readonly kind: LearningFindingKind;
  readonly status: LearningFindingStatus;
  readonly fingerprint: string;
  readonly anchor: string;
  readonly distinct_work_items: number;
  readonly occurrences: number;
  readonly evidence_json: string;
  readonly proposal_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface LearningRunRow {
  readonly run_id: string;
  readonly plan_id: string;
  readonly task_id: string;
  readonly work_item_id: string | null;
  readonly repo_path: string;
  readonly target_ref: string;
  readonly integrated_commit: string | null;
  readonly created_at: string;
  readonly touches_paths_json: string;
  readonly execution_id: string | null;
  readonly gate_status: GateStatus | null;
  readonly checker_verdict: CheckerVerdict | null;
  readonly repair_count: number | null;
  readonly integrated: number | null;
  readonly first_pass_provisional: number | null;
  readonly failure_fingerprints_json: string | null;
}

export interface LearningGateFailureRow {
  readonly gate_run_id: string;
  readonly run_id: string;
  readonly execution_id: string | null;
  readonly gate_id: string;
  readonly status: GateStatus;
  readonly failure_fingerprint: string;
  readonly output_redacted: string;
  readonly created_at: string;
}

export interface LearningRunRecord {
  readonly learning_run_id: string;
  readonly mode: 'shadow';
  readonly window_json: string;
  readonly thresholds_json: string;
  readonly report_hash: string;
  readonly findings_count: number;
  readonly started_at: string;
}

export type LearningProposalCasResult =
  | { readonly applied: true; readonly proposalId: string; readonly finding: LearningFindingRecord }
  | {
      readonly applied: false;
      readonly reason: 'not_found' | 'not_anchored_fact' | 'not_shadow';
    };

export interface MemoryExposureRecord {
  readonly exposure_id: string;
  readonly run_id: string;
  readonly execution_id: string;
  readonly snapshot_id: string;
  readonly fact_id: string;
  readonly fact_version: number;
  readonly reason: string;
  readonly estimated_tokens: number;
  readonly model: string;
  readonly exposure: MemoryExposureMode;
  readonly created_at: string;
}

export interface VerifiedOutcomeRecord {
  readonly outcome_id: string;
  readonly run_id: string;
  readonly plan_id: string;
  readonly task_id: string;
  readonly execution_id: string;
  readonly gate_status: GateStatus;
  readonly failure_fingerprints_json: string;
  readonly checker_verdict: CheckerVerdict;
  readonly repair_count: number;
  readonly integrated: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cost_usd: number;
  readonly duration_ms: number;
  readonly first_pass_provisional: number;
  readonly first_pass_confirmed_7d: number | null;
  readonly created_at: string;
}

export interface ShadowResolutionRecord {
  readonly shadow_id: string;
  readonly decision_id: string;
  readonly run_id: string;
  readonly question_id: string;
  readonly provider: string;
  readonly model: string;
  readonly resolution_mode: ResolutionMode;
  readonly recommended_option_id: string | null;
  readonly recommended_risk_level: RiskLevel | null;
  readonly abstained: number;
  readonly rationale_redacted: string;
  readonly citations_json: string;
  readonly citations_valid: number;
  readonly citation_errors_json: string;
  readonly latency_ms: number;
  readonly human_chosen_option_id: string | null;
  readonly agreed_with_human: number | null;
  readonly severe_error: number;
  readonly severe_error_reason: string | null;
  readonly work_item_id: string | null;
  readonly plan_id: string | null;
  readonly created_at: string;
  readonly audited_at: string | null;
}

export interface PlanApprovalRecord {
  readonly challenge_id: string;
  readonly plan_id: string;
  readonly spec_hash: string;
  readonly nonce: string;
  readonly required_channel: ApprovalChannel;
  readonly status: ApprovalStatus;
  readonly approved_by: string | null;
  readonly human_message_id: string | null;
  readonly spec_json: string | null;
  readonly task_risks_json: string | null;
  readonly last_deny_cause: string | null;
  readonly telegram_chat_id: string | null;
  readonly telegram_message_id: number | null;
  readonly card_sent_at: string | null;
  readonly card_send_count: number;
  readonly expires_at: string;
  readonly created_at: string;
  readonly resolved_at: string | null;
}

export interface ProviderPolicyRecord {
  readonly allowed_providers: readonly string[];
  readonly excluded_providers: readonly string[];
  readonly preferred_order: readonly string[];
  readonly updated_at: string | null;
}

export interface ApprovedPlanSnapshotRecord {
  readonly challenge_id: string;
  readonly plan_id: string;
  readonly spec_id: string;
  readonly plan_digest: string;
  readonly spec_digest: string;
  readonly base_commit: string;
  readonly facts_digest: string;
  readonly policy_digest: string;
  readonly created_at: string;
}

export interface AcceptanceEvidenceRecord {
  readonly plan_id: string;
  readonly criterion_id: string;
  readonly task_id: string;
  readonly evidence_type: 'test' | 'lint' | 'contract' | 'review' | 'human';
  readonly verified: boolean;
  readonly source_ref: string;
  readonly details: string;
  readonly updated_at: string;
}

export interface CouncilSessionRecord {
  readonly session_id: string;
  readonly state: string;
  readonly brief_json: string;
  readonly brief_digest: string;
  readonly context_snapshot_json: string;
  readonly policy_version: number;
  readonly requested_at: string;
  readonly deadline_at: string;
  readonly warning: string | null;
  readonly synthesis_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface CouncilReviewRecord {
  readonly session_id: string;
  readonly round: 1 | 2;
  readonly reviewer_label: 'A' | 'B';
  readonly provider: string;
  readonly model_id: string;
  readonly response_json: string;
  readonly created_at: string;
}

export interface CouncilResolutionRecord {
  readonly session_id: string;
  readonly choice: string;
  readonly justification: string;
  readonly memorybox_proposal_id: string | null;
  readonly resolved_at: string;
}

export type ApprovePlanChallengeCasResult =
  | {
      readonly applied: true;
      readonly approval: PlanApprovalRecord;
      readonly imported?: ImportPlanResult;
    }
  | {
      readonly applied: false;
      readonly reason:
        'not_found' | 'already_resolved' | 'expired' | 'wrong_channel' | 'spec_hash_mismatch';
      readonly approval: PlanApprovalRecord | null;
    };

export type DenyPlanChallengeCasResult =
  | { readonly applied: true; readonly approval: PlanApprovalRecord }
  | {
      readonly applied: false;
      readonly reason: 'not_found' | 'already_resolved' | 'expired';
      readonly approval: PlanApprovalRecord | null;
    };

export interface DigestSnapshot {
  readonly runs: readonly TaskRunRecord[];
  readonly reviews: readonly ReviewRecord[];
  readonly decisions: readonly DecisionRecord[];
  readonly outcomes: readonly VerifiedOutcomeRecord[];
  readonly shadowResolutions: readonly ShadowResolutionRecord[];
  readonly outboxCounts: Readonly<Record<OutboxStatus, number>>;
}

export interface ImportPlanResult {
  readonly plan: PlanRecord;
  readonly runs: readonly TaskRunRecord[];
  readonly alreadyImported: boolean;
}

export interface TransitionTaskRunInput {
  readonly runId: string;
  readonly toState: TaskRunState;
  readonly expectedFencingToken?: number;
  readonly transitionOptions?: StateTransitionOptions;
  readonly eventType: string;
  readonly eventPayload?: Readonly<Record<string, unknown>>;
  readonly outboxEnvelope?: OutboxEventEnvelope;
  readonly updates?: {
    readonly base_sha?: string;
    readonly capacity_resume_state?: TaskRunRecord['capacity_resume_state'];
    readonly capacity_wait_ms?: number;
    readonly pending_review_hash?: string | null;
    readonly repair_attempts_used?: number;
    readonly model_calls_used?: number;
    readonly estimated_cost_usd?: number;
    readonly last_diff_hash?: string | null;
    readonly last_failure_fingerprint?: string | null;
    readonly last_gate_feedback?: string | null;
    readonly last_decision_feedback?: string | null;
    readonly last_deny_cause?: string | null;
    readonly snapshot_id?: string | null;
    readonly briefing_hash?: string | null;
    readonly worktree_path?: string | null;
    readonly blocked_reason?: string | null;
    readonly integrated_commit?: string | null;
    readonly completed_at?: string | null;
  };
}

export function buildTargetRef(planId: string, taskId: string): string {
  const safePlan = planId.replace(/[^A-Za-z0-9._-]/g, '_');
  const safeTask = taskId.replace(/[^A-Za-z0-9._-]/g, '_');
  return `refs/orchestrator/plans/${safePlan}/${safeTask}`;
}

export class OrchestratorRepository {
  readonly db: BetterSqlite3.Database;

  constructor(db: BetterSqlite3.Database) {
    this.db = db;
  }

  createCouncilSession(input: {
    readonly sessionId: string;
    readonly briefJson: string;
    readonly briefDigest: string;
    readonly contextSnapshotJson: string;
    readonly policyVersion: number;
    readonly deadlineAt: string;
  }): CouncilSessionRecord {
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO council_sessions
        (session_id,state,brief_json,brief_digest,context_snapshot_json,policy_version,requested_at,deadline_at,created_at,updated_at)
        VALUES (?,'DRAFT',?,?,?,?,?,?,?,?)`,
        )
        .run(
          input.sessionId,
          input.briefJson,
          input.briefDigest,
          input.contextSnapshotJson,
          input.policyVersion,
          now,
          input.deadlineAt,
          now,
          now,
        );
      this.db
        .prepare(
          `INSERT INTO council_events(session_id,from_state,to_state,payload_json,created_at)
        VALUES (?,NULL,'DRAFT','{}',?)`,
        )
        .run(input.sessionId, now);
      return this.getCouncilSession(input.sessionId)!;
    });
    return tx();
  }

  getCouncilSession(sessionId: string): CouncilSessionRecord | null {
    return (
      (this.db.prepare('SELECT * FROM council_sessions WHERE session_id=?').get(sessionId) as
        CouncilSessionRecord | undefined) ?? null
    );
  }

  hasCheckerCapacityReserved(): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS active FROM task_runs
      WHERE state IN ('QUEUED','CLAIMED','PREPARING','EXECUTING','GATE_RUNNING','REVIEWING','INTEGRATING','RETRY_QUEUED','WAITING_QUOTA','RECOVERING')
      LIMIT 1`,
      )
      .get() as { readonly active: number } | undefined;
    return row !== undefined;
  }

  listCouncilReviews(sessionId: string): readonly CouncilReviewRecord[] {
    return this.db
      .prepare('SELECT * FROM council_reviews WHERE session_id=? ORDER BY round, reviewer_label')
      .all(sessionId) as CouncilReviewRecord[];
  }

  getCouncilResolution(sessionId: string): CouncilResolutionRecord | null {
    return (
      (this.db.prepare('SELECT * FROM council_resolutions WHERE session_id=?').get(sessionId) as
        CouncilResolutionRecord | undefined) ?? null
    );
  }

  resolveCouncil(input: {
    readonly sessionId: string;
    readonly choice: string;
    readonly justification: string;
    readonly memoryBoxRule?: {
      readonly title: string;
      readonly bodyMd: string;
      readonly relatedPaths: readonly string[];
    };
  }): CouncilResolutionRecord {
    if (!input.choice.trim() || !input.justification.trim())
      throw new Error('A Council choice and justification are required');
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      const session = this.getCouncilSession(input.sessionId);
      if (!session) throw new Error('Council session not found');
      if (session.state !== 'SYNTHESIZED')
        throw new Error('Only a synthesized Council session can be resolved');
      const proposalId = input.memoryBoxRule ? generateUlid() : null;
      const record: CouncilResolutionRecord = {
        session_id: input.sessionId,
        choice: input.choice,
        justification: input.justification,
        memorybox_proposal_id: proposalId,
        resolved_at: now,
      };
      this.db
        .prepare(
          `INSERT INTO council_resolutions(session_id,choice,justification,memorybox_proposal_id,resolved_at) VALUES (?,?,?,?,?)`,
        )
        .run(
          record.session_id,
          record.choice,
          record.justification,
          record.memorybox_proposal_id,
          record.resolved_at,
        );
      this.transitionCouncil({
        sessionId: input.sessionId,
        toState: 'RESOLVED',
        payload: {
          choice: input.choice,
          justification: input.justification,
          resolved_by: 'council_resolve',
        },
      });
      if (input.memoryBoxRule && proposalId) {
        const stream = `council:${input.sessionId}`;
        const event = this.appendEventInternal({
          stream,
          runId: null,
          eventType: 'rule.proposed',
          fencingToken: null,
          payload: {
            proposal_id: proposalId,
            source_decision_id: input.sessionId,
            title: input.memoryBoxRule.title,
            target_state: 'proposed',
          },
          createdAt: now,
        });
        this.appendOutboxInternal(
          {
            schema_version: 1,
            event_id: event.eventId,
            source_id: 'orchestrator',
            stream,
            seq: event.streamSeq,
            epoch: null,
            occurred_at: now,
            provenance: {
              origin: 'agent',
              integrity: 'unverified',
              taint: 'unknown',
              review: 'unreviewed',
              channel: 'agent_runtime',
            },
            event_type: 'rule.proposed',
            payload: {
              proposal_id: proposalId,
              source_decision_id: input.sessionId,
              title: input.memoryBoxRule.title,
              body_md: input.memoryBoxRule.bodyMd,
              scope: 'project',
              authority: 'convention',
              related_paths: [...input.memoryBoxRule.relatedPaths],
              target_state: 'proposed',
            },
          },
          now,
        );
      }
      return record;
    });
    return tx();
  }

  transitionCouncil(input: {
    readonly sessionId: string;
    readonly toState: string;
    readonly warning?: string | null;
    readonly synthesisJson?: string | null;
    readonly payload?: unknown;
  }): CouncilSessionRecord {
    const allowed: Readonly<Record<string, readonly string[]>> = {
      DRAFT: ['BRIEF_FROZEN', 'CANCELLED'],
      BRIEF_FROZEN: ['INDEPENDENT_REVIEWS', 'WAITING_CAPACITY', 'CANCELLED'],
      INDEPENDENT_REVIEWS: [
        'CROSS_REVIEW_OPTIONAL',
        'SYNTHESIZED',
        'WAITING_CAPACITY',
        'TIMED_OUT',
        'CANCELLED',
      ],
      CROSS_REVIEW_OPTIONAL: ['SYNTHESIZED', 'WAITING_CAPACITY', 'TIMED_OUT', 'CANCELLED'],
      SYNTHESIZED: ['RESOLVED', 'CANCELLED'],
      WAITING_CAPACITY: ['INDEPENDENT_REVIEWS', 'TIMED_OUT', 'CANCELLED'],
      RESOLVED: [],
      CANCELLED: [],
      TIMED_OUT: [],
    };
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      const current = this.getCouncilSession(input.sessionId);
      if (!current) throw new Error('Council session not found');
      if (!(allowed[current.state] ?? []).includes(input.toState))
        throw new Error(`Invalid Council transition ${current.state} -> ${input.toState}`);
      this.db
        .prepare(
          `UPDATE council_sessions SET state=?, warning=COALESCE(?,warning), synthesis_json=COALESCE(?,synthesis_json), updated_at=? WHERE session_id=?`,
        )
        .run(
          input.toState,
          input.warning ?? null,
          input.synthesisJson ?? null,
          now,
          input.sessionId,
        );
      this.db
        .prepare(
          `INSERT INTO council_events(session_id,from_state,to_state,payload_json,created_at) VALUES (?,?,?,?,?)`,
        )
        .run(
          input.sessionId,
          current.state,
          input.toState,
          JSON.stringify(input.payload ?? {}),
          now,
        );
      return this.getCouncilSession(input.sessionId)!;
    });
    return tx();
  }

  saveCouncilReview(input: Omit<CouncilReviewRecord, 'created_at'>): CouncilReviewRecord {
    const record = { ...input, created_at: new Date().toISOString() };
    this.db
      .prepare(
        `INSERT INTO council_reviews(session_id,round,reviewer_label,provider,model_id,response_json,created_at)
      VALUES (?,?,?,?,?,?,?)`,
      )
      .run(
        record.session_id,
        record.round,
        record.reviewer_label,
        record.provider,
        record.model_id,
        record.response_json,
        record.created_at,
      );
    return record;
  }

  listAffinityReceipts(repoPath: string): Array<{
    readonly role: 'maker' | 'checker';
    readonly model_provider: string;
    readonly model_id: string;
    readonly quota_pool_id: string;
    readonly plan_id: string;
    readonly task_id: string;
    readonly finished_at: string;
    readonly cost_usd: number;
    readonly first_pass: 0 | 1;
  }> {
    return this.db
      .prepare(
        `
      SELECT a.role, a.model_provider, a.model_id, a.quota_pool_id,
             r.plan_id, r.task_id, e.finished_at, e.cost_usd,
             CASE WHEN a.role = 'maker' THEN
                    CASE WHEN r.state = 'APPROVED' AND r.repair_attempts_used = 0 AND a.gate_first_pass = 1
                    THEN 1 ELSE 0 END
                  WHEN a.outcome = 'APPROVED' THEN 1 ELSE 0 END AS first_pass
      FROM attempt_receipts a
      JOIN executions e ON e.execution_id = a.execution_id
      JOIN task_runs r ON r.run_id = a.run_id
      JOIN plans p ON p.plan_id = r.plan_id
      WHERE p.repo_path = ? AND e.identity_verified = 1 AND e.finished_at IS NOT NULL
        AND e.repair_count = 0 AND e.failover_count = 0
        AND ((a.role = 'maker' AND a.gate_first_pass IS NOT NULL AND r.state IN ('APPROVED', 'FAILED_TERMINAL'))
          OR (a.role = 'checker' AND a.outcome IN ('APPROVED', 'REJECTED_WITH_EVIDENCE', 'CONCERNS')))
        AND a.attempt_id = (
          SELECT first.attempt_id FROM attempts first
          WHERE first.run_id = r.run_id AND first.role = a.role
          ORDER BY first.attempt_number LIMIT 1
        )
      ORDER BY e.finished_at DESC, e.execution_id DESC LIMIT 5000
    `,
      )
      .all(repoPath) as ReturnType<OrchestratorRepository['listAffinityReceipts']>;
  }

  getProviderPolicy(): ProviderPolicyRecord {
    const row = this.db.prepare('SELECT * FROM provider_policy WHERE singleton = 1').get() as
      | {
          allowed_providers_json: string;
          excluded_providers_json: string;
          preferred_order_json: string;
          updated_at: string;
        }
      | undefined;
    if (!row)
      return {
        allowed_providers: [],
        excluded_providers: [],
        preferred_order: [],
        updated_at: null,
      };
    return {
      allowed_providers: JSON.parse(row.allowed_providers_json) as string[],
      excluded_providers: JSON.parse(row.excluded_providers_json) as string[],
      preferred_order: JSON.parse(row.preferred_order_json) as string[],
      updated_at: row.updated_at,
    };
  }

  setProviderPolicy(input: {
    readonly allowedProviders: readonly string[];
    readonly excludedProviders: readonly string[];
    readonly preferredOrder: readonly string[];
  }): ProviderPolicyRecord {
    const normalize = (values: readonly string[]) => [
      ...new Set(values.map((value) => value.trim()).filter(Boolean)),
    ];
    const allowed = normalize(input.allowedProviders);
    const excluded = normalize(input.excludedProviders);
    const preferred = normalize(input.preferredOrder);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO provider_policy
      (singleton, allowed_providers_json, excluded_providers_json, preferred_order_json, updated_at)
      VALUES (1, ?, ?, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET allowed_providers_json=excluded.allowed_providers_json,
      excluded_providers_json=excluded.excluded_providers_json,
      preferred_order_json=excluded.preferred_order_json, updated_at=excluded.updated_at`,
      )
      .run(JSON.stringify(allowed), JSON.stringify(excluded), JSON.stringify(preferred), now);
    return {
      allowed_providers: allowed,
      excluded_providers: excluded,
      preferred_order: preferred,
      updated_at: now,
    };
  }

  saveApprovedPlanSnapshot(
    input: Omit<ApprovedPlanSnapshotRecord, 'created_at'>,
  ): ApprovedPlanSnapshotRecord {
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO approved_plan_snapshots
      (challenge_id, plan_id, spec_id, plan_digest, spec_digest, base_commit, facts_digest, policy_digest, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(challenge_id) DO UPDATE SET plan_id=excluded.plan_id, spec_id=excluded.spec_id,
      plan_digest=excluded.plan_digest, spec_digest=excluded.spec_digest, base_commit=excluded.base_commit,
      facts_digest=excluded.facts_digest, policy_digest=excluded.policy_digest, created_at=excluded.created_at`,
      )
      .run(
        input.challenge_id,
        input.plan_id,
        input.spec_id,
        input.plan_digest,
        input.spec_digest,
        input.base_commit,
        input.facts_digest,
        input.policy_digest,
        createdAt,
      );
    return { ...input, created_at: createdAt };
  }

  getApprovedPlanSnapshot(challengeId: string): ApprovedPlanSnapshotRecord | null {
    return (
      (this.db
        .prepare('SELECT * FROM approved_plan_snapshots WHERE challenge_id = ?')
        .get(challengeId) as ApprovedPlanSnapshotRecord | undefined) ?? null
    );
  }

  getApprovedPlanSnapshotByPlan(
    planId: string,
    specId?: string,
  ): ApprovedPlanSnapshotRecord | null {
    const row = specId
      ? this.db
          .prepare(
            'SELECT * FROM approved_plan_snapshots WHERE plan_id = ? AND spec_id = ? ORDER BY created_at DESC LIMIT 1',
          )
          .get(planId, specId)
      : this.db
          .prepare(
            'SELECT * FROM approved_plan_snapshots WHERE plan_id = ? ORDER BY created_at DESC LIMIT 1',
          )
          .get(planId);
    return (row as ApprovedPlanSnapshotRecord | undefined) ?? null;
  }

  upsertAcceptanceEvidence(
    input: Omit<AcceptanceEvidenceRecord, 'updated_at'>,
  ): AcceptanceEvidenceRecord {
    const updatedAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO acceptance_evidence
      (plan_id, criterion_id, task_id, evidence_type, verified, source_ref, details, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(plan_id, criterion_id, evidence_type) DO UPDATE SET task_id=excluded.task_id,
      verified=excluded.verified, source_ref=excluded.source_ref, details=excluded.details,
      updated_at=excluded.updated_at`,
      )
      .run(
        input.plan_id,
        input.criterion_id,
        input.task_id,
        input.evidence_type,
        input.verified ? 1 : 0,
        input.source_ref,
        input.details,
        updatedAt,
      );
    return { ...input, updated_at: updatedAt };
  }

  listAcceptanceEvidence(planId: string): AcceptanceEvidenceRecord[] {
    return (
      this.db
        .prepare(
          'SELECT * FROM acceptance_evidence WHERE plan_id = ? ORDER BY criterion_id, evidence_type',
        )
        .all(planId) as Array<Omit<AcceptanceEvidenceRecord, 'verified'> & { verified: number }>
    ).map((row) => ({ ...row, verified: row.verified === 1 }));
  }

  private nextStreamSeq(stream: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(stream_seq), 0) AS max_seq FROM events WHERE stream = ?')
      .get(stream) as { readonly max_seq: number };
    return row.max_seq + 1;
  }

  private allocateFencingToken(): number {
    this.db
      .prepare(
        `UPDATE fencing_sequences
         SET current_value = current_value + 1
         WHERE seq_name = 'global_fencing_token'`,
      )
      .run();
    const row = this.db
      .prepare(
        `SELECT current_value FROM fencing_sequences WHERE seq_name = 'global_fencing_token'`,
      )
      .get() as { readonly current_value: number };
    return row.current_value;
  }

  private appendEventInternal(input: {
    readonly eventId?: string;
    readonly stream: string;
    readonly runId: string | null;
    readonly eventType: string;
    readonly fencingToken: number | null;
    readonly payload: Readonly<Record<string, unknown>>;
    readonly createdAt: string;
  }): { readonly eventId: string; readonly streamSeq: number } {
    const eventId = input.eventId ?? generateUlid();
    const streamSeq = this.nextStreamSeq(input.stream);
    this.db
      .prepare(
        `INSERT INTO events (
          event_id, stream, stream_seq, run_id, event_type, fencing_token, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        eventId,
        input.stream,
        streamSeq,
        input.runId,
        input.eventType,
        input.fencingToken,
        JSON.stringify(input.payload),
        input.createdAt,
      );
    return { eventId, streamSeq };
  }

  private appendOutboxInternal(envelope: OutboxEventEnvelope, createdAt: string): void {
    const validated = OutboxEventEnvelopeSchema.parse(envelope);
    this.db
      .prepare(
        `INSERT INTO outbox (
          event_id, stream, stream_seq, event_type, envelope_json, status, attempts, created_at
        ) VALUES (?, ?, ?, ?, ?, 'PENDING', 0, ?)`,
      )
      .run(
        validated.event_id,
        validated.stream,
        validated.seq,
        validated.event_type,
        JSON.stringify(validated),
        createdAt,
      );
  }

  /**
   * Computes the next valid `seq` for a stream so callers constructing an `OutboxEventEnvelope`
   * can align it with the stream's monotonic sequence.
   */
  peekNextStreamSeq(stream: string): number {
    return this.nextStreamSeq(stream);
  }

  importPlan(
    plan: PlanSpec,
    specHash: ContentHash,
    taskRisks: readonly TaskRiskAssessment[],
    options?: { readonly prGroupingMode?: PrGroupingMode },
  ): ImportPlanResult {
    const tx = this.db.transaction((): ImportPlanResult => {
      const existingByHash = this.db
        .prepare('SELECT * FROM plans WHERE spec_hash = ?')
        .get(specHash) as PlanRecord | undefined;

      if (existingByHash !== undefined) {
        const existingRuns = this.listTaskRuns(existingByHash.plan_id);
        return {
          plan: existingByHash,
          runs: existingRuns,
          alreadyImported: true,
        };
      }

      const now = new Date().toISOString();
      const riskMap = new Map(taskRisks.map((r) => [r.task_id, r]));

      this.db
        .prepare(
          `INSERT INTO plans (
            plan_id, version, work_item_id, repo_path, base_ref, base_sha,
            spec_hash, spec_json, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'IMPORTED', ?, ?)`,
        )
        .run(
          plan.plan_id,
          plan.version,
          plan.work_item_id ?? null,
          plan.repo_path,
          plan.base_ref,
          plan.base_sha,
          specHash,
          JSON.stringify(plan),
          now,
          now,
        );

      const insertTask = this.db.prepare(
        `INSERT INTO tasks (
          plan_id, task_id, title, objective, depends_on_json, touches_paths_json,
          forbidden_paths_json, acceptance_json, authorized_effects_json,
          derived_risk_level, effective_risk_level, max_repair_attempts,
          max_wall_minutes, max_idle_minutes, max_model_calls, task_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      const hasPlanCardsTable = this.hasTableInternal('plan_cards');
      const insertCard = hasPlanCardsTable
        ? this.db.prepare(
            `INSERT INTO plan_cards (
              plan_id, card_number, task_id, title, goal, done_when_json, depends_on_json,
              touches_paths_json, out_of_scope, max_minutes, max_attempts, status,
              branch_name, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'todo', ?, ?, ?)`,
          )
        : null;

      const insertRun = this.db.prepare(
        `INSERT INTO task_runs (
          run_id, plan_id, task_id, work_item_id, base_sha, target_ref, state,
          fencing_token, repair_attempts_used, model_calls_used, estimated_cost_usd,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'QUEUED', 0, 0, 0, 0, ?, ?)`,
      );

      const groups = partitionIndependentCardGroups(
        plan.plan_id,
        plan.tasks.map((task, idx) => ({
          card_number: idx + 1,
          task_id: task.id,
          depends_on: task.depends_on,
          touches_paths: task.touches_paths,
        })),
        options?.prGroupingMode ?? 'single',
      );
      const branchByTaskId = new Map<string, string>();
      for (const group of groups) {
        for (const tid of group.task_ids) {
          branchByTaskId.set(tid, group.branch_name);
        }
      }

      const createdRunIds: string[] = [];
      for (let i = 0; i < plan.tasks.length; i += 1) {
        const task = plan.tasks[i]!;
        const cardNumber = i + 1;
        const risk = riskMap.get(task.id);
        insertTask.run(
          plan.plan_id,
          task.id,
          task.title,
          task.objective,
          JSON.stringify(task.depends_on),
          JSON.stringify(task.touches_paths),
          JSON.stringify(task.forbidden_paths),
          JSON.stringify(task.acceptance),
          JSON.stringify(task.authorized_effects),
          risk?.derived_risk_level ?? 1,
          risk?.effective_risk_level ?? 1,
          task.max_repair_attempts,
          task.max_wall_minutes,
          task.max_idle_minutes,
          task.max_model_calls,
          JSON.stringify(task),
          now,
        );

        insertCard?.run(
          plan.plan_id,
          cardNumber,
          task.id,
          task.title,
          task.objective,
          JSON.stringify(task.acceptance),
          JSON.stringify(task.depends_on),
          JSON.stringify(task.touches_paths),
          task.non_goals.join('; '),
          task.max_wall_minutes,
          task.max_repair_attempts,
          branchByTaskId.get(task.id) ?? null,
          now,
          now,
        );

        const runId = generateEntityId('run');
        const targetRef = buildTargetRef(plan.plan_id, task.id);
        insertRun.run(
          runId,
          plan.plan_id,
          task.id,
          plan.work_item_id ?? null,
          plan.base_sha,
          targetRef,
          now,
          now,
        );
        createdRunIds.push(runId);

        this.appendEventInternal({
          stream: `run:${runId}`,
          runId,
          eventType: 'run.queued',
          fencingToken: 0,
          payload: {
            plan_id: plan.plan_id,
            task_id: task.id,
            card_number: cardNumber,
            base_sha: plan.base_sha,
            target_ref: targetRef,
            branch_name: branchByTaskId.get(task.id) ?? null,
          },
          createdAt: now,
        });
      }

      const anticipated = parseAnticipatedQuestionConstraints(plan.constraints);
      if (anticipated.length > 0 && this.hasTableInternal('plan_anticipated_questions')) {
        const insertQuestion = this.db.prepare(
          `INSERT OR REPLACE INTO plan_anticipated_questions (
            plan_id, question_index, question, suggested_default, chosen_answer,
            approved_with_plan, created_at
          ) VALUES (?, ?, ?, ?, ?, 1, ?)`,
        );
        for (const q of anticipated) {
          insertQuestion.run(
            plan.plan_id,
            q.question_index,
            q.question,
            q.suggested_default,
            q.chosen_answer,
            now,
          );
        }
      }

      const planRow = this.getPlan(plan.plan_id);
      if (planRow === null) {
        throw new EntityNotFoundError('Plan', plan.plan_id);
      }
      const runs = createdRunIds.map((id) => {
        const run = this.getTaskRun(id);
        if (run === null) throw new EntityNotFoundError('TaskRun', id);
        return run;
      });

      return {
        plan: planRow,
        runs,
        alreadyImported: false,
      };
    });

    return tx();
  }

  getPlan(planId: string): PlanRecord | null {
    const row = this.db.prepare('SELECT * FROM plans WHERE plan_id = ?').get(planId) as
      PlanRecord | undefined;
    return row ?? null;
  }

  listPlans(): PlanRecord[] {
    return this.db.prepare('SELECT * FROM plans ORDER BY created_at DESC').all() as PlanRecord[];
  }

  getPlanSpec(planId: string): PlanSpec {
    const row = this.getPlan(planId);
    if (row === null) {
      throw new EntityNotFoundError('Plan', planId);
    }
    return JSON.parse(row.spec_json) as PlanSpec;
  }

  getTask(planId: string, taskId: string): TaskRecord | null {
    const row = this.db
      .prepare('SELECT * FROM tasks WHERE plan_id = ? AND task_id = ?')
      .get(planId, taskId) as TaskRecord | undefined;
    return row ?? null;
  }

  getPlanTask(planId: string, taskId: string): PlanTask {
    const row = this.getTask(planId, taskId);
    if (row === null) {
      throw new EntityNotFoundError('Task', `${planId}:${taskId}`);
    }
    return JSON.parse(row.task_json) as PlanTask;
  }

  getTaskRun(runId: string): TaskRunRecord | null {
    const row = this.db.prepare('SELECT * FROM task_runs WHERE run_id = ?').get(runId) as
      TaskRunRecord | undefined;
    return row ?? null;
  }

  listTaskRuns(planId?: string): TaskRunRecord[] {
    if (planId !== undefined) {
      return this.db
        .prepare('SELECT * FROM task_runs WHERE plan_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(planId) as TaskRunRecord[];
    }
    return this.db
      .prepare('SELECT * FROM task_runs ORDER BY created_at ASC, rowid ASC')
      .all() as TaskRunRecord[];
  }

  listActiveTaskRuns(planId?: string, runId?: string): TaskRunRecord[] {
    const statesSql = `'CLAIMED', 'PREPARING', 'EXECUTING', 'GATE_RUNNING', 'REVIEWING', 'INTEGRATING', 'RECOVERING'`;
    if (runId !== undefined) {
      if (planId !== undefined) {
        return this.db
          .prepare(
            `SELECT * FROM task_runs WHERE run_id = ? AND plan_id = ? AND state IN (${statesSql}) ORDER BY rowid ASC`,
          )
          .all(runId, planId) as TaskRunRecord[];
      }
      return this.db
        .prepare(
          `SELECT * FROM task_runs WHERE run_id = ? AND state IN (${statesSql}) ORDER BY rowid ASC`,
        )
        .all(runId) as TaskRunRecord[];
    }
    if (planId !== undefined) {
      return this.db
        .prepare(
          `SELECT * FROM task_runs WHERE plan_id = ? AND state IN (${statesSql}) ORDER BY rowid ASC`,
        )
        .all(planId) as TaskRunRecord[];
    }
    return this.db
      .prepare(`SELECT * FROM task_runs WHERE state IN (${statesSql}) ORDER BY rowid ASC`)
      .all() as TaskRunRecord[];
  }

  /**
   * Acquires an exclusive execution lease on a `QUEUED` or `RETRY_QUEUED` TaskRun, allocating
   * a strictly monotonic `fencing_token` and transitioning the run to `CLAIMED` atomically.
   */
  acquireLease(input: {
    readonly runId: string;
    readonly holderId: string;
    readonly ttlMs?: number;
    readonly outboxEnvelope?: OutboxEventEnvelope;
  }): { readonly run: TaskRunRecord; readonly lease: LeaseRecord } {
    const ttlMs = input.ttlMs ?? 60_000;
    const tx = this.db.transaction(() => {
      const current = this.getTaskRun(input.runId);
      if (current === null) {
        throw new EntityNotFoundError('TaskRun', input.runId);
      }
      assertValidTaskRunTransition(current.state, 'CLAIMED');

      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + ttlMs).toISOString();
      const token = this.allocateFencingToken();

      this.db
        .prepare(
          `INSERT INTO leases (run_id, holder_id, fencing_token, acquired_at, heartbeat_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(run_id) DO UPDATE SET
             holder_id = excluded.holder_id,
             fencing_token = excluded.fencing_token,
             acquired_at = excluded.acquired_at,
             heartbeat_at = excluded.heartbeat_at,
             expires_at = excluded.expires_at`,
        )
        .run(input.runId, input.holderId, token, now, now, expiresAt);

      this.db
        .prepare(
          `UPDATE task_runs
           SET state = 'CLAIMED', fencing_token = ?, updated_at = ?
           WHERE run_id = ?`,
        )
        .run(token, now, input.runId);
      this.syncPlanCardStatusInternal(current.plan_id, current.task_id, 'CLAIMED', now);

      this.appendEventInternal({
        stream: `run:${input.runId}`,
        runId: input.runId,
        eventType: 'run.claimed',
        fencingToken: token,
        payload: {
          from_state: current.state,
          to_state: 'CLAIMED',
          holder_id: input.holderId,
          fencing_token: token,
        },
        createdAt: now,
      });

      if (input.outboxEnvelope !== undefined) {
        this.appendOutboxInternal(input.outboxEnvelope, now);
      }

      const run = this.getTaskRun(input.runId);
      const lease = this.getLease(input.runId);
      if (run === null || lease === null) {
        throw new Error(`Failed to read back claimed TaskRun "${input.runId}"`);
      }
      return { run, lease };
    });

    return tx();
  }

  getLease(runId: string): LeaseRecord | null {
    const row = this.db.prepare('SELECT * FROM leases WHERE run_id = ?').get(runId) as
      LeaseRecord | undefined;
    return row ?? null;
  }

  renewLease(runId: string, fencingToken: number, ttlMs: number = 60_000): void {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    const result = this.db
      .prepare(
        `UPDATE leases
         SET heartbeat_at = ?, expires_at = ?
         WHERE run_id = ? AND fencing_token = ?`,
      )
      .run(now, expiresAt, runId, fencingToken);
    if (result.changes === 0) {
      const current = this.getTaskRun(runId);
      throw new StaleFencingTokenError(runId, fencingToken, current?.fencing_token ?? -1);
    }
  }

  releaseLease(runId: string, fencingToken?: number): void {
    if (fencingToken !== undefined) {
      this.db
        .prepare('DELETE FROM leases WHERE run_id = ? AND fencing_token = ?')
        .run(runId, fencingToken);
    } else {
      this.db.prepare('DELETE FROM leases WHERE run_id = ?').run(runId);
    }
  }

  verifyFencingToken(runId: string, expectedFencingToken: number): void {
    const current = this.getTaskRun(runId);
    if (current === null) {
      throw new EntityNotFoundError('TaskRun', runId);
    }
    if (current.fencing_token !== expectedFencingToken) {
      throw new StaleFencingTokenError(runId, expectedFencingToken, current.fencing_token);
    }
  }

  /**
   * Atomically transitions a TaskRun state, persists an append-only event in `events`, and
   * optionally enqueues a validated `OutboxEventEnvelope` in `outbox` in ONE SQLite transaction
   * (AGENTS.md §3 / SEC-010).
   */
  transitionTaskRun(input: TransitionTaskRunInput): TaskRunRecord {
    const tx = this.db.transaction((): TaskRunRecord => {
      const current = this.getTaskRun(input.runId);
      if (current === null) {
        throw new EntityNotFoundError('TaskRun', input.runId);
      }

      if (
        input.expectedFencingToken !== undefined &&
        current.fencing_token !== input.expectedFencingToken
      ) {
        throw new StaleFencingTokenError(
          input.runId,
          input.expectedFencingToken,
          current.fencing_token,
        );
      }

      assertValidTaskRunTransition(current.state, input.toState, input.transitionOptions);

      const now = new Date().toISOString();
      const u = input.updates ?? {};

      this.db
        .prepare(
          `UPDATE task_runs
           SET state = ?,
               base_sha = ?,
               capacity_resume_state = ?,
               capacity_wait_ms = ?,
               pending_review_hash = ?,
               repair_attempts_used = ?,
               model_calls_used = ?,
               estimated_cost_usd = ?,
               last_diff_hash = ?,
               last_failure_fingerprint = ?,
               last_gate_feedback = ?,
               last_decision_feedback = ?,
               last_deny_cause = ?,
               snapshot_id = ?,
               briefing_hash = ?,
               worktree_path = ?,
               blocked_reason = ?,
               integrated_commit = ?,
               updated_at = ?,
               completed_at = ?
           WHERE run_id = ?`,
        )
        .run(
          input.toState,
          u.base_sha !== undefined ? u.base_sha : current.base_sha,
          u.capacity_resume_state !== undefined
            ? u.capacity_resume_state
            : current.capacity_resume_state,
          u.capacity_wait_ms ?? current.capacity_wait_ms,
          u.pending_review_hash !== undefined ? u.pending_review_hash : current.pending_review_hash,
          u.repair_attempts_used !== undefined
            ? u.repair_attempts_used
            : current.repair_attempts_used,
          u.model_calls_used !== undefined ? u.model_calls_used : current.model_calls_used,
          u.estimated_cost_usd !== undefined ? u.estimated_cost_usd : current.estimated_cost_usd,
          u.last_diff_hash !== undefined ? u.last_diff_hash : current.last_diff_hash,
          u.last_failure_fingerprint !== undefined
            ? u.last_failure_fingerprint
            : current.last_failure_fingerprint,
          u.last_gate_feedback !== undefined ? u.last_gate_feedback : current.last_gate_feedback,
          u.last_decision_feedback !== undefined
            ? u.last_decision_feedback
            : current.last_decision_feedback,
          u.last_deny_cause !== undefined ? u.last_deny_cause : current.last_deny_cause,
          u.snapshot_id !== undefined ? u.snapshot_id : current.snapshot_id,
          u.briefing_hash !== undefined ? u.briefing_hash : current.briefing_hash,
          u.worktree_path !== undefined ? u.worktree_path : current.worktree_path,
          u.blocked_reason !== undefined ? u.blocked_reason : current.blocked_reason,
          u.integrated_commit !== undefined ? u.integrated_commit : current.integrated_commit,
          now,
          u.completed_at !== undefined ? u.completed_at : current.completed_at,
          input.runId,
        );

      this.syncPlanCardStatusInternal(
        current.plan_id,
        current.task_id,
        input.toState,
        now,
        u.integrated_commit !== undefined ? u.integrated_commit : undefined,
      );

      this.appendEventInternal({
        stream: `run:${input.runId}`,
        runId: input.runId,
        eventType: input.eventType,
        fencingToken: current.fencing_token,
        payload: {
          from_state: current.state,
          to_state: input.toState,
          ...(input.eventPayload ?? {}),
        },
        createdAt: now,
      });

      if (input.outboxEnvelope !== undefined) {
        this.appendOutboxInternal(input.outboxEnvelope, now);
      }

      const updated = this.getTaskRun(input.runId);
      if (updated === null) {
        throw new EntityNotFoundError('TaskRun', input.runId);
      }
      return updated;
    });

    return tx();
  }

  /**
   * Transitions an active TaskRun into `RECOVERING` and releases any stale lease atomically.
   * Idempotent if the run is already in `RECOVERING`.
   */
  markRunRecovering(runId: string, reason: string): TaskRunRecord {
    const tx = this.db.transaction((): TaskRunRecord => {
      const current = this.getTaskRun(runId);
      if (current === null) {
        throw new EntityNotFoundError('TaskRun', runId);
      }
      this.releaseLease(runId);
      if (current.state === 'RECOVERING') {
        return current;
      }
      assertValidTaskRunTransition(current.state, 'RECOVERING');
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE task_runs
           SET state = 'RECOVERING', updated_at = ?
           WHERE run_id = ?`,
        )
        .run(now, runId);
      this.syncPlanCardStatusInternal(current.plan_id, current.task_id, 'RECOVERING', now);

      this.appendEventInternal({
        stream: `run:${runId}`,
        runId,
        eventType: 'run.recovering',
        fencingToken: current.fencing_token,
        payload: {
          from_state: current.state,
          to_state: 'RECOVERING',
          reason,
        },
        createdAt: now,
      });

      const updated = this.getTaskRun(runId);
      if (updated === null) {
        throw new EntityNotFoundError('TaskRun', runId);
      }
      return updated;
    });

    return tx();
  }

  updateTaskRunBudgetCounters(input: {
    readonly runId: string;
    readonly expectedFencingToken: number;
    readonly modelCallsDelta?: number;
    readonly costUsdDelta?: number;
    readonly worktreePath?: string;
  }): TaskRunRecord {
    const tx = this.db.transaction((): TaskRunRecord => {
      const current = this.getTaskRun(input.runId);
      if (current === null) {
        throw new EntityNotFoundError('TaskRun', input.runId);
      }
      if (current.fencing_token !== input.expectedFencingToken) {
        throw new StaleFencingTokenError(
          input.runId,
          input.expectedFencingToken,
          current.fencing_token,
        );
      }
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE task_runs
           SET model_calls_used = model_calls_used + ?,
               estimated_cost_usd = estimated_cost_usd + ?,
               worktree_path = COALESCE(?, worktree_path),
               updated_at = ?
           WHERE run_id = ?`,
        )
        .run(
          input.modelCallsDelta ?? 0,
          input.costUsdDelta ?? 0,
          input.worktreePath ?? null,
          now,
          input.runId,
        );
      const updated = this.getTaskRun(input.runId);
      if (updated === null) throw new EntityNotFoundError('TaskRun', input.runId);
      return updated;
    });
    return tx();
  }

  createAttempt(input: {
    readonly runId: string;
    readonly role: AttemptRole;
    readonly expectedFencingToken: number;
  }): AttemptRecord {
    const tx = this.db.transaction((): AttemptRecord => {
      this.verifyFencingToken(input.runId, input.expectedFencingToken);
      const maxRow = this.db
        .prepare(
          'SELECT COALESCE(MAX(attempt_number), 0) AS max_num FROM attempts WHERE run_id = ?',
        )
        .get(input.runId) as { readonly max_num: number };
      const attemptId = generateEntityId('att');
      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO attempts (
            attempt_id, run_id, attempt_number, role, status, counted_against_repair, started_at
          ) VALUES (?, ?, ?, ?, 'RUNNING', 0, ?)`,
        )
        .run(attemptId, input.runId, maxRow.max_num + 1, input.role, now);

      return this.db
        .prepare('SELECT * FROM attempts WHERE attempt_id = ?')
        .get(attemptId) as AttemptRecord;
    });
    return tx();
  }

  finishAttempt(input: {
    readonly attemptId: string;
    readonly status: AttemptStatus;
    readonly diffHash?: string | null;
    readonly failureFingerprint?: string | null;
    readonly countedAgainstRepair?: boolean;
  }): AttemptRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE attempts
         SET status = ?,
             diff_hash = COALESCE(?, diff_hash),
             failure_fingerprint = COALESCE(?, failure_fingerprint),
             counted_against_repair = CASE WHEN ? THEN 1 ELSE counted_against_repair END,
             finished_at = ?
         WHERE attempt_id = ?`,
      )
      .run(
        input.status,
        input.diffHash ?? null,
        input.failureFingerprint ?? null,
        input.countedAgainstRepair === true ? 1 : 0,
        now,
        input.attemptId,
      );
    const row = this.db
      .prepare('SELECT * FROM attempts WHERE attempt_id = ?')
      .get(input.attemptId) as AttemptRecord | undefined;
    if (row === undefined) {
      throw new EntityNotFoundError('Attempt', input.attemptId);
    }
    return row;
  }

  listAttempts(runId: string): AttemptRecord[] {
    return this.db
      .prepare('SELECT * FROM attempts WHERE run_id = ? ORDER BY attempt_number ASC')
      .all(runId) as AttemptRecord[];
  }

  recordExecutionSpawned(input: {
    readonly executionId?: string;
    readonly skillPackDigests?: readonly string[];
    readonly attemptId: string;
    readonly runId: string;
    readonly provider: string;
    readonly modelIdentity?: ModelIdentity;
    readonly contributedDiff?: false;
    readonly model?: string | null;
    readonly cliVersion?: string | null;
    readonly billingMode?: string;
    readonly pid: number | null;
    readonly pgid: number | null;
    readonly procStartTime: string | null;
    readonly stdoutPath?: string | null;
    readonly stderrPath?: string | null;
  }): ExecutionRecord {
    const executionId = input.executionId ?? generateEntityId('exec');
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO executions (
          execution_id, attempt_id, run_id, provider, model, cli_version, billing_mode,
          adapter, model_provider, model_id, quota_pool_id, identity_verified, contributed_diff,
          status, pid, pgid, proc_start_time, stdout_path, stderr_path, started_at, skill_pack_digests
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SPAWNED', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        executionId,
        input.attemptId,
        input.runId,
        input.provider,
        input.model ?? null,
        input.cliVersion ?? null,
        input.billingMode ?? 'subscription',
        input.modelIdentity?.adapter ?? null,
        input.modelIdentity?.model_provider ?? null,
        input.modelIdentity?.model_id ?? null,
        input.modelIdentity?.quota_pool_id ?? null,
        input.modelIdentity?.identity_verified === true ? 1 : 0,
        input.contributedDiff === false ? 0 : null,
        input.pid,
        input.pgid,
        input.procStartTime,
        input.stdoutPath ?? null,
        input.stderrPath ?? null,
        now,
        JSON.stringify(
          (input.skillPackDigests ?? []).map((digest) => ContentHashSchema.parse(digest)),
        ),
      );
    return this.db
      .prepare('SELECT * FROM executions WHERE execution_id = ?')
      .get(executionId) as ExecutionRecord;
  }

  recordExecutionFinished(input: {
    readonly executionId: string;
    readonly status: Exclude<ExecutionStatus, 'SPAWNED'>;
    readonly exitCode?: number | null;
    readonly signal?: string | null;
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly costUsd?: number;
    readonly durationMs?: number;
    readonly stdoutPath?: string | null;
    readonly stderrPath?: string | null;
    readonly summary?: string | null;
    readonly outcome?: string;
    readonly repairCount?: number;
    readonly capacityWaitMs?: number;
    readonly failoverCount?: number;
    readonly gateFirstPass?: boolean;
  }): ExecutionRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE executions
         SET status = ?,
             exit_code = COALESCE(?, exit_code),
             signal = COALESCE(?, signal),
             input_tokens = COALESCE(?, input_tokens),
             output_tokens = COALESCE(?, output_tokens),
             cost_usd = COALESCE(?, cost_usd),
             duration_ms = COALESCE(?, duration_ms),
             stdout_path = COALESCE(?, stdout_path),
             stderr_path = COALESCE(?, stderr_path),
             summary = COALESCE(?, summary),
             invocation_outcome = COALESCE(?, invocation_outcome),
             repair_count = COALESCE(?, repair_count),
             capacity_wait_ms = COALESCE(?, capacity_wait_ms),
             failover_count = COALESCE(?, failover_count),
             gate_first_pass = COALESCE(?, gate_first_pass),
             finished_at = ?
         WHERE execution_id = ?`,
      )
      .run(
        input.status,
        input.exitCode ?? null,
        input.signal ?? null,
        input.inputTokens ?? null,
        input.outputTokens ?? null,
        input.costUsd ?? null,
        input.durationMs ?? null,
        input.stdoutPath ?? null,
        input.stderrPath ?? null,
        input.summary ?? null,
        input.outcome ?? null,
        input.repairCount ?? null,
        input.capacityWaitMs ?? null,
        input.failoverCount ?? null,
        input.gateFirstPass === undefined ? null : Number(input.gateFirstPass),
        now,
        input.executionId,
      );
    const row = this.db
      .prepare('SELECT * FROM executions WHERE execution_id = ?')
      .get(input.executionId) as ExecutionRecord | undefined;
    if (row === undefined) {
      throw new EntityNotFoundError('Execution', input.executionId);
    }
    return row;
  }

  countCheckerFailovers(runId: string, makerAttemptNumber: number): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS failures
      FROM executions e JOIN attempts a ON e.attempt_id = a.attempt_id
      WHERE a.run_id = ? AND a.role = 'checker' AND a.attempt_number > ?
        AND e.invocation_outcome IN (
          'QUOTA_EXHAUSTED', 'RATE_LIMIT', 'PROVIDER_UNAVAILABLE',
          'INFRA_TIMEOUT', 'TIMEOUT_WALL', 'TIMEOUT_IDLE'
        )`,
      )
      .get(runId, makerAttemptNumber) as { readonly failures: number };
    return row.failures;
  }

  recordGateFirstPass(executionId: string, passed: boolean): void {
    this.db
      .prepare(
        'UPDATE executions SET gate_first_pass = COALESCE(gate_first_pass, ?) WHERE execution_id = ?',
      )
      .run(Number(passed), executionId);
  }

  listSpawnedExecutions(runId?: string): ExecutionRecord[] {
    if (runId !== undefined) {
      return this.db
        .prepare(
          `SELECT * FROM executions WHERE run_id = ? AND status = 'SPAWNED' ORDER BY started_at ASC`,
        )
        .all(runId) as ExecutionRecord[];
    }
    return this.db
      .prepare(`SELECT * FROM executions WHERE status = 'SPAWNED' ORDER BY started_at ASC`)
      .all() as ExecutionRecord[];
  }

  listExecutions(runId: string): ExecutionRecord[] {
    return this.db
      .prepare('SELECT * FROM executions WHERE run_id = ? ORDER BY started_at ASC')
      .all(runId) as ExecutionRecord[];
  }

  recordGateRun(input: {
    readonly runId: string;
    readonly attemptId: string;
    readonly executionId?: string | null;
    readonly gateId: string;
    readonly status: GateStatus;
    readonly exitCode: number;
    readonly durationMs: number;
    readonly configSha?: string | null;
    readonly failureFingerprint?: string | null;
    readonly outputRedacted: string;
    readonly outboxEnvelope?: OutboxEventEnvelope;
  }): GateRunRecord {
    const tx = this.db.transaction((): GateRunRecord => {
      const gateRunId = generateEntityId('gate');
      const now = new Date().toISOString();
      const run = this.getTaskRun(input.runId);

      this.db
        .prepare(
          `INSERT INTO gate_runs (
            gate_run_id, run_id, attempt_id, execution_id, gate_id, status,
            exit_code, duration_ms, config_sha, failure_fingerprint, output_redacted, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          gateRunId,
          input.runId,
          input.attemptId,
          input.executionId ?? null,
          input.gateId,
          input.status,
          input.exitCode,
          input.durationMs,
          input.configSha ?? null,
          input.failureFingerprint ?? null,
          input.outputRedacted,
          now,
        );

      this.appendEventInternal({
        stream: `run:${input.runId}`,
        runId: input.runId,
        eventType: 'gate.finished',
        fencingToken: run?.fencing_token ?? null,
        payload: {
          gate_run_id: gateRunId,
          gate_id: input.gateId,
          status: input.status,
          exit_code: input.exitCode,
          duration_ms: input.durationMs,
          failure_fingerprint: input.failureFingerprint ?? null,
        },
        createdAt: now,
      });

      if (input.outboxEnvelope !== undefined) {
        this.appendOutboxInternal(input.outboxEnvelope, now);
      }

      return this.db
        .prepare('SELECT * FROM gate_runs WHERE gate_run_id = ?')
        .get(gateRunId) as GateRunRecord;
    });

    return tx();
  }

  listGateRuns(runId: string): GateRunRecord[] {
    return this.db
      .prepare('SELECT * FROM gate_runs WHERE run_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(runId) as GateRunRecord[];
  }

  /**
   * Persists a durable `integration_intent` BEFORE calling `git update-ref`, verifying
   * `fencing_token` in the same transaction (SEC-010).
   */
  createIntegrationIntent(input: {
    readonly runId: string;
    readonly attemptId: string;
    readonly fencingToken: number;
    readonly targetRef: string;
    readonly expectedHead: string;
    readonly refExisted: boolean;
    readonly candidateCommit: string;
  }): IntegrationIntentRecord {
    const tx = this.db.transaction((): IntegrationIntentRecord => {
      this.verifyFencingToken(input.runId, input.fencingToken);
      const integrationId = generateEntityId('int');
      const now = new Date().toISOString();

      this.db
        .prepare(
          `INSERT INTO integration_intents (
            integration_id, run_id, attempt_id, fencing_token, target_ref,
            expected_head, ref_existed, candidate_commit, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
        )
        .run(
          integrationId,
          input.runId,
          input.attemptId,
          input.fencingToken,
          input.targetRef,
          input.expectedHead,
          input.refExisted ? 1 : 0,
          input.candidateCommit,
          now,
          now,
        );

      this.appendEventInternal({
        stream: `run:${input.runId}`,
        runId: input.runId,
        eventType: 'integration.intent_created',
        fencingToken: input.fencingToken,
        payload: {
          integration_id: integrationId,
          target_ref: input.targetRef,
          expected_head: input.expectedHead,
          candidate_commit: input.candidateCommit,
        },
        createdAt: now,
      });

      return this.db
        .prepare('SELECT * FROM integration_intents WHERE integration_id = ?')
        .get(integrationId) as IntegrationIntentRecord;
    });
    return tx();
  }

  updateIntegrationIntentStatus(input: {
    readonly integrationId: string;
    readonly status: Exclude<IntegrationIntentStatus, 'PENDING'>;
    readonly errorDetail?: string | null;
  }): IntegrationIntentRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE integration_intents
         SET status = ?, error_detail = COALESCE(?, error_detail), updated_at = ?
         WHERE integration_id = ?`,
      )
      .run(input.status, input.errorDetail ?? null, now, input.integrationId);
    const row = this.db
      .prepare('SELECT * FROM integration_intents WHERE integration_id = ?')
      .get(input.integrationId) as IntegrationIntentRecord | undefined;
    if (row === undefined) {
      throw new EntityNotFoundError('IntegrationIntent', input.integrationId);
    }
    return row;
  }

  /**
   * Atomically marks an integration_intent COMMITTED, transitions the TaskRun to `APPROVED`,
   * releases the lease, appends `integration.finished` to `events`, and enqueues the
   * `OutboxEventEnvelope` in `outbox`.
   */
  commitIntegrationAndApprove(input: {
    readonly integrationId: string;
    readonly runId: string;
    readonly expectedFencingToken?: number;
    readonly candidateCommit: string;
    readonly outboxEnvelope: OutboxEventEnvelope;
  }): TaskRunRecord {
    const tx = this.db.transaction((): TaskRunRecord => {
      const current = this.getTaskRun(input.runId);
      if (current === null) {
        throw new EntityNotFoundError('TaskRun', input.runId);
      }
      if (
        input.expectedFencingToken !== undefined &&
        current.fencing_token !== input.expectedFencingToken
      ) {
        throw new StaleFencingTokenError(
          input.runId,
          input.expectedFencingToken,
          current.fencing_token,
        );
      }

      assertValidTaskRunTransition(current.state, 'APPROVED');

      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE integration_intents
           SET status = 'COMMITTED', updated_at = ?
           WHERE integration_id = ?`,
        )
        .run(now, input.integrationId);

      this.db
        .prepare(
          `UPDATE task_runs
           SET state = 'APPROVED',
               integrated_commit = ?,
               blocked_reason = NULL,
               updated_at = ?,
               completed_at = ?
           WHERE run_id = ?`,
        )
        .run(input.candidateCommit, now, now, input.runId);
      this.syncPlanCardStatusInternal(
        current.plan_id,
        current.task_id,
        'APPROVED',
        now,
        input.candidateCommit,
      );

      this.releaseLease(input.runId);

      this.appendEventInternal({
        stream: `run:${input.runId}`,
        runId: input.runId,
        eventType: 'integration.finished',
        fencingToken: current.fencing_token,
        payload: {
          integration_id: input.integrationId,
          candidate_commit: input.candidateCommit,
          from_state: current.state,
          to_state: 'APPROVED',
        },
        createdAt: now,
      });

      this.appendOutboxInternal(input.outboxEnvelope, now);

      const updated = this.getTaskRun(input.runId);
      if (updated === null) throw new EntityNotFoundError('TaskRun', input.runId);
      return updated;
    });
    return tx();
  }

  listOpenIntegrationIntents(runId?: string): IntegrationIntentRecord[] {
    if (runId !== undefined) {
      return this.db
        .prepare(
          `SELECT * FROM integration_intents WHERE run_id = ? AND status = 'PENDING' ORDER BY created_at ASC`,
        )
        .all(runId) as IntegrationIntentRecord[];
    }
    return this.db
      .prepare(`SELECT * FROM integration_intents WHERE status = 'PENDING' ORDER BY created_at ASC`)
      .all() as IntegrationIntentRecord[];
  }

  listIntegrationIntents(runId: string): IntegrationIntentRecord[] {
    return this.db
      .prepare('SELECT * FROM integration_intents WHERE run_id = ? ORDER BY created_at ASC')
      .all(runId) as IntegrationIntentRecord[];
  }

  recordProviderSuccess(provider: string): ProviderHealthRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO provider_health (
          provider, status, consecutive_failures, last_error_kind, last_error_at, resume_at, updated_at
        ) VALUES (?, 'HEALTHY', 0, NULL, NULL, NULL, ?)
        ON CONFLICT(provider) DO UPDATE SET
          status = 'HEALTHY',
          consecutive_failures = 0,
          last_error_kind = NULL,
          last_error_at = NULL,
          resume_at = NULL,
          updated_at = excluded.updated_at`,
      )
      .run(provider, now);
    return this.db
      .prepare('SELECT * FROM provider_health WHERE provider = ?')
      .get(provider) as ProviderHealthRecord;
  }

  recordProviderFailure(input: {
    readonly provider: string;
    readonly errorKind: string;
    readonly cooldownMs?: number;
  }): ProviderHealthRecord {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const existing = this.getProviderHealth(input.provider);
    const failures = (existing?.consecutive_failures ?? 0) + 1;
    const status = input.cooldownMs !== undefined && input.cooldownMs > 0 ? 'COOLDOWN' : 'HEALTHY';
    const resumeAt =
      input.cooldownMs !== undefined && input.cooldownMs > 0
        ? new Date(nowMs + input.cooldownMs).toISOString()
        : null;

    this.db
      .prepare(
        `INSERT INTO provider_health (
          provider, status, consecutive_failures, last_error_kind, last_error_at, resume_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider) DO UPDATE SET
          status = excluded.status,
          consecutive_failures = excluded.consecutive_failures,
          last_error_kind = excluded.last_error_kind,
          last_error_at = excluded.last_error_at,
          resume_at = excluded.resume_at,
          updated_at = excluded.updated_at`,
      )
      .run(input.provider, status, failures, input.errorKind, now, resumeAt, now);

    return this.db
      .prepare('SELECT * FROM provider_health WHERE provider = ?')
      .get(input.provider) as ProviderHealthRecord;
  }

  getProviderHealth(provider: string): ProviderHealthRecord | null {
    const row = this.db
      .prepare('SELECT * FROM provider_health WHERE provider = ?')
      .get(provider) as ProviderHealthRecord | undefined;
    return row ?? null;
  }

  listProviderHealth(): ProviderHealthRecord[] {
    return this.db
      .prepare('SELECT * FROM provider_health ORDER BY provider ASC')
      .all() as ProviderHealthRecord[];
  }

  listEvents(runId?: string): EventRecord[] {
    if (runId !== undefined) {
      return this.db
        .prepare('SELECT * FROM events WHERE run_id = ? ORDER BY seq ASC')
        .all(runId) as EventRecord[];
    }
    return this.db.prepare('SELECT * FROM events ORDER BY seq ASC').all() as EventRecord[];
  }

  listOutbox(status?: OutboxStatus): OutboxRecord[] {
    if (status !== undefined) {
      return this.db
        .prepare('SELECT * FROM outbox WHERE status = ? ORDER BY outbox_id ASC')
        .all(status) as OutboxRecord[];
    }
    return this.db.prepare('SELECT * FROM outbox ORDER BY outbox_id ASC').all() as OutboxRecord[];
  }

  listDueOutbox(options?: { readonly nowIso?: string; readonly limit?: number }): OutboxRecord[] {
    const nowIso = options?.nowIso ?? new Date().toISOString();
    const limit = Math.max(1, Math.floor(options?.limit ?? 100));
    return this.db
      .prepare(
        `SELECT * FROM outbox
         WHERE status IN ('PENDING', 'FAILED_RETRYABLE')
           AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         ORDER BY outbox_id ASC
         LIMIT ?`,
      )
      .all(nowIso, limit) as OutboxRecord[];
  }

  markOutboxSent(input: {
    readonly outboxId: number;
    readonly receiptStatus: 'accepted' | 'duplicate';
    readonly persistedSequence: number;
    readonly projectedSequence: number;
    readonly sentAt?: string;
  }): OutboxRecord {
    const sentAt = input.sentAt ?? new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE outbox
         SET status = 'SENT',
             attempts = attempts + 1,
             next_attempt_at = NULL,
             last_error = NULL,
             receipt_status = ?,
             persisted_sequence = ?,
             projected_sequence = ?,
             sent_at = ?
         WHERE outbox_id = ?`,
      )
      .run(
        input.receiptStatus,
        input.persistedSequence,
        input.projectedSequence,
        sentAt,
        input.outboxId,
      );
    if (res.changes === 0) {
      throw new EntityNotFoundError('Outbox', String(input.outboxId));
    }
    return this.db
      .prepare('SELECT * FROM outbox WHERE outbox_id = ?')
      .get(input.outboxId) as OutboxRecord;
  }

  markOutboxFailedRetryable(input: {
    readonly outboxId: number;
    readonly error: string;
    readonly nextAttemptAt: string;
  }): OutboxRecord {
    const res = this.db
      .prepare(
        `UPDATE outbox
         SET status = 'FAILED_RETRYABLE',
             attempts = attempts + 1,
             next_attempt_at = ?,
             last_error = ?
         WHERE outbox_id = ?`,
      )
      .run(input.nextAttemptAt, input.error, input.outboxId);
    if (res.changes === 0) {
      throw new EntityNotFoundError('Outbox', String(input.outboxId));
    }
    return this.db
      .prepare('SELECT * FROM outbox WHERE outbox_id = ?')
      .get(input.outboxId) as OutboxRecord;
  }

  markOutboxFailedPermanent(input: {
    readonly outboxId: number;
    readonly error: string;
    readonly receiptStatus?: 'rejected';
    readonly persistedSequence?: number;
    readonly projectedSequence?: number;
  }): OutboxRecord {
    const res = this.db
      .prepare(
        `UPDATE outbox
         SET status = 'FAILED_PERMANENT',
             attempts = attempts + 1,
             next_attempt_at = NULL,
             last_error = ?,
             receipt_status = ?,
             persisted_sequence = ?,
             projected_sequence = ?
         WHERE outbox_id = ?`,
      )
      .run(
        input.error,
        input.receiptStatus ?? null,
        input.persistedSequence ?? null,
        input.projectedSequence ?? null,
        input.outboxId,
      );
    if (res.changes === 0) {
      throw new EntityNotFoundError('Outbox', String(input.outboxId));
    }
    return this.db
      .prepare('SELECT * FROM outbox WHERE outbox_id = ?')
      .get(input.outboxId) as OutboxRecord;
  }

  recordMakerDiffContribution(executionId: string, contributed: boolean): void {
    this.db
      .prepare('UPDATE executions SET contributed_diff = ? WHERE execution_id = ?')
      .run(contributed ? 1 : 0, executionId);
  }

  /** Retain authors across repairs, including legacy or interrupted runs of unknown provenance. */
  listDiffAuthors(runId: string): (string | null)[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT CASE WHEN e.identity_verified = 1 THEN e.model_provider END AS model_provider
       FROM executions e JOIN attempts a ON e.attempt_id = a.attempt_id
       WHERE e.run_id = ? AND a.role = 'maker' AND e.contributed_diff IS NOT 0
       ORDER BY model_provider`,
      )
      .all(runId) as Array<{ readonly model_provider: string | null }>;
    return rows.map((row) => row.model_provider);
  }

  hasApprovedAgentInstructionDiff(runId: string, diffHash: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM decisions
       WHERE run_id = ? AND agent_instruction_diff_hash = ? AND status = 'APPROVED'
         AND is_security_critical = 1 AND chosen_option_id = 'approve_diff'
         AND answered_by IS NOT NULL AND human_message_id IS NOT NULL
       LIMIT 1`,
        )
        .get(runId, diffHash) !== undefined
    );
  }

  /**
   * Atomically persists a Checker review in `reviews`, appends `checker.finished` to `events`,
   * and optionally enqueues the validated `OutboxEventEnvelope` in `outbox`.
   */
  recordReview(input: {
    readonly runId: string;
    readonly attemptId: string;
    readonly executionId?: string | null;
    readonly checkerProvider: string;
    readonly checkerModel?: string | null;
    readonly result: CheckerResult;
    readonly evidenceMetadata?: unknown;
    readonly outboxEnvelope?: OutboxEventEnvelope;
  }): ReviewRecord {
    const validated = CheckerResultSchema.parse(input.result);
    const tx = this.db.transaction((): ReviewRecord => {
      const reviewId = generateEntityId('rev');
      const now = new Date().toISOString();
      const run = this.getTaskRun(input.runId);
      const evidencePayload =
        input.evidenceMetadata !== undefined ? input.evidenceMetadata : validated.evidence;

      this.db
        .prepare(
          `INSERT INTO reviews (
            review_id, run_id, attempt_id, execution_id, checker_provider, checker_model,
            verdict, scope_compliant, summary, evidence_json, concerns_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          reviewId,
          input.runId,
          input.attemptId,
          input.executionId ?? null,
          input.checkerProvider,
          input.checkerModel ?? null,
          validated.verdict,
          validated.scope_compliant ? 1 : 0,
          validated.summary,
          JSON.stringify(evidencePayload),
          JSON.stringify(validated.concerns),
          now,
        );

      this.appendEventInternal({
        stream: `run:${input.runId}`,
        runId: input.runId,
        eventType: 'checker.finished',
        fencingToken: run?.fencing_token ?? null,
        payload: {
          review_id: reviewId,
          checker_provider: input.checkerProvider,
          checker_model: input.checkerModel ?? null,
          verdict: validated.verdict,
          scope_compliant: validated.scope_compliant,
          concerns_count: validated.concerns.length,
        },
        createdAt: now,
      });

      if (input.outboxEnvelope !== undefined) {
        this.appendOutboxInternal(input.outboxEnvelope, now);
      }

      return this.db
        .prepare('SELECT * FROM reviews WHERE review_id = ?')
        .get(reviewId) as ReviewRecord;
    });
    return tx();
  }

  listReviews(runId: string): ReviewRecord[] {
    return this.db
      .prepare('SELECT * FROM reviews WHERE run_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(runId) as ReviewRecord[];
  }

  /**
   * Records a Stage A deterministic resolution (Level 0–2) and atomically transitions the
   * TaskRun `BLOCKED_ON_DECISION -> RETRY_QUEUED` with the resolution attached to
   * `last_decision_feedback` (zero `repair_budget` consumed; never `origin: 'human'`).
   */
  recordDeterministicDecision(input: {
    readonly runId: string;
    readonly executionId: string | null;
    readonly expectedFencingToken: number;
    readonly question: WorkerQuestion;
    readonly riskLevel: RiskLevel;
    readonly chosenOptionId: string;
    readonly chosenOptionLabel: string;
    readonly rationale: string;
    readonly evidenceRefs: readonly string[];
    readonly source: string;
  }): { readonly decision: DecisionRecord; readonly run: TaskRunRecord } {
    const tx = this.db.transaction(() => {
      const current = this.getTaskRun(input.runId);
      if (current === null) {
        throw new EntityNotFoundError('TaskRun', input.runId);
      }
      if (current.fencing_token !== input.expectedFencingToken) {
        throw new StaleFencingTokenError(
          input.runId,
          input.expectedFencingToken,
          current.fencing_token,
        );
      }
      assertValidTaskRunTransition(current.state, 'RETRY_QUEUED');

      const now = new Date().toISOString();
      const decisionId = generateEntityId('dec');
      const challengeId = generateEntityId('chl');
      const contentHash = `sha256:${createHash('sha256')
        .update(JSON.stringify({ run_id: input.runId, question: input.question }), 'utf8')
        .digest('hex')}`;
      const nonce = randomBytes(16).toString('hex');

      this.db
        .prepare(
          `INSERT INTO decisions (
            decision_id, run_id, execution_id, challenge_id, target_type, content_hash,
            nonce, required_channel, risk_level, is_security_critical, status, question_json,
            chosen_option_id, answered_by, human_message_id, scope, reusable,
            expires_at, created_at, resolved_at
          ) VALUES (?, ?, ?, ?, 'decision', ?, ?, 'interactive_verified', ?, 0, 'APPROVED', ?, ?, 'deterministic_resolver', NULL, 'work_item', 0, ?, ?, ?)`,
        )
        .run(
          decisionId,
          input.runId,
          input.executionId,
          challengeId,
          contentHash,
          nonce,
          input.riskLevel,
          JSON.stringify(input.question),
          input.chosenOptionId,
          now,
          now,
          now,
        );

      const feedback = [
        `Decision ${decisionId} resolved deterministically (${input.source}):`,
        `Question: ${input.question.question}`,
        `Chosen option: ${input.chosenOptionId} — ${input.chosenOptionLabel}`,
        `Rationale: ${input.rationale}`,
        `Evidence: ${input.evidenceRefs.join(', ')}`,
      ].join('\n');

      this.db
        .prepare(
          `UPDATE task_runs
           SET state = 'RETRY_QUEUED',
               last_decision_feedback = ?,
               blocked_reason = NULL,
               last_deny_cause = NULL,
               updated_at = ?
           WHERE run_id = ?`,
        )
        .run(feedback, now, input.runId);
      this.syncPlanCardStatusInternal(current.plan_id, current.task_id, 'RETRY_QUEUED', now);

      this.releaseLease(input.runId, input.expectedFencingToken);

      this.appendEventInternal({
        stream: `run:${input.runId}`,
        runId: input.runId,
        eventType: 'decision.resolved_deterministic',
        fencingToken: current.fencing_token,
        payload: {
          from_state: current.state,
          to_state: 'RETRY_QUEUED',
          decision_id: decisionId,
          chosen_option_id: input.chosenOptionId,
          source: input.source,
          evidence_refs: input.evidenceRefs,
        },
        createdAt: now,
      });

      const decision = this.getDecision(decisionId)!;
      const run = this.getTaskRun(input.runId)!;
      return { decision, run };
    });
    return tx();
  }

  /**
   * Creates an OPEN `ApprovalChallenge` decision record (SEC-002), transitions the TaskRun
   * to `BLOCKED_ON_HUMAN`, releases the execution lease, and appends `decision.requested` to
   * `events` and `outbox` in ONE SQLite transaction.
   */
  createDecisionChallenge(input: {
    readonly runId: string;
    readonly executionId: string | null;
    readonly expectedFencingToken?: number;
    readonly question: WorkerQuestion;
    readonly riskLevel: RiskLevel;
    readonly isSecurityCritical?: boolean;
    readonly agentInstructionDiffHash?: string;
    readonly requiredChannel?: ApprovalChannel;
    readonly expiresAt: string;
    readonly blockedReason: string;
    readonly activeFallbackAudit?: Omit<
      Parameters<OrchestratorRepository['recordShadowResolution']>[0],
      'decisionId' | 'runId' | 'questionId' | 'resolutionMode'
    >;
    readonly sourceId?: string;
  }): { readonly decision: DecisionRecord; readonly run: TaskRunRecord } {
    const tx = this.db.transaction(() => {
      const current = this.getTaskRun(input.runId);
      if (current === null) {
        throw new EntityNotFoundError('TaskRun', input.runId);
      }
      if (
        input.expectedFencingToken !== undefined &&
        current.fencing_token !== input.expectedFencingToken
      ) {
        throw new StaleFencingTokenError(
          input.runId,
          input.expectedFencingToken,
          current.fencing_token,
        );
      }
      assertValidTaskRunTransition(current.state, 'BLOCKED_ON_HUMAN');

      const now = new Date().toISOString();
      const decisionId = generateEntityId('dec');
      const challengeId = generateEntityId('chl');
      const contentHash = `sha256:${createHash('sha256')
        .update(JSON.stringify({ run_id: input.runId, question: input.question }), 'utf8')
        .digest('hex')}`;
      const nonce = randomBytes(16).toString('hex');
      const requiredChannel = input.requiredChannel ?? 'telegram';

      // Validate ApprovalChallenge shape against @memorybox/contracts before persisting
      ApprovalChallengeSchema.parse({
        challenge_id: challengeId,
        target_type: 'decision',
        content_hash: contentHash,
        nonce,
        required_channel: requiredChannel,
        expires_at: input.expiresAt,
        status: 'OPEN',
      });

      this.db
        .prepare(
          `INSERT INTO decisions (
            decision_id, run_id, execution_id, challenge_id, target_type, content_hash,
            nonce, required_channel, risk_level, is_security_critical, status, question_json,
            scope, reusable, expires_at, created_at, agent_instruction_diff_hash
          ) VALUES (?, ?, ?, ?, 'decision', ?, ?, ?, ?, ?, 'OPEN', ?, 'work_item', 0, ?, ?, ?)`,
        )
        .run(
          decisionId,
          input.runId,
          input.executionId,
          challengeId,
          contentHash,
          nonce,
          requiredChannel,
          input.riskLevel,
          input.isSecurityCritical === true ? 1 : 0,
          JSON.stringify(input.question),
          input.expiresAt,
          now,
          input.agentInstructionDiffHash ?? null,
        );

      this.db
        .prepare(
          `UPDATE task_runs
           SET state = 'BLOCKED_ON_HUMAN',
               blocked_reason = ?,
               last_diff_hash = COALESCE(?, last_diff_hash),
               updated_at = ?
           WHERE run_id = ?`,
        )
        .run(input.blockedReason, input.agentInstructionDiffHash ?? null, now, input.runId);
      this.syncPlanCardStatusInternal(current.plan_id, current.task_id, 'BLOCKED_ON_HUMAN', now);

      this.releaseLease(input.runId);

      const stream = `run:${input.runId}`;
      const eventInfo = this.appendEventInternal({
        stream,
        runId: input.runId,
        eventType: 'decision.requested',
        fencingToken: current.fencing_token,
        payload: {
          from_state: current.state,
          to_state: 'BLOCKED_ON_HUMAN',
          decision_id: decisionId,
          challenge_id: challengeId,
          risk_level: input.riskLevel,
          expires_at: input.expiresAt,
        },
        createdAt: now,
      });

      const outboxEnvelope: OutboxEventEnvelope = {
        schema_version: 1,
        event_id: eventInfo.eventId,
        source_id: input.sourceId ?? 'orchestrator',
        stream,
        seq: eventInfo.streamSeq,
        epoch: null,
        occurred_at: now,
        fencing_token: current.fencing_token,
        provenance: {
          origin: 'system',
          integrity: 'verified',
          taint: 'clean',
          review: 'unreviewed',
          channel: 'uds_orchestrator',
        },
        event_type: 'decision.requested',
        payload: {
          decision_id: decisionId,
          question: input.question,
          risk_level: input.riskLevel,
          expires_at: input.expiresAt,
        },
      };
      this.appendOutboxInternal(outboxEnvelope, now);
      if (input.activeFallbackAudit) {
        this.recordShadowResolution({
          ...input.activeFallbackAudit,
          decisionId,
          runId: input.runId,
          questionId: input.question.question_id,
          resolutionMode: 'active',
        });
      }

      return {
        decision: this.getDecision(decisionId)!,
        run: this.getTaskRun(input.runId)!,
      };
    });
    return tx();
  }

  getDecision(decisionId: string): DecisionRecord | null {
    const row = this.db.prepare('SELECT * FROM decisions WHERE decision_id = ?').get(decisionId) as
      DecisionRecord | undefined;
    return row ?? null;
  }

  listDecisions(filter?: {
    readonly runId?: string;
    readonly status?: ApprovalStatus;
  }): DecisionRecord[] {
    if (filter?.runId !== undefined && filter.status !== undefined) {
      return this.db
        .prepare(
          'SELECT * FROM decisions WHERE run_id = ? AND status = ? ORDER BY created_at ASC, rowid ASC',
        )
        .all(filter.runId, filter.status) as DecisionRecord[];
    }
    if (filter?.runId !== undefined) {
      return this.db
        .prepare('SELECT * FROM decisions WHERE run_id = ? ORDER BY created_at ASC, rowid ASC')
        .all(filter.runId) as DecisionRecord[];
    }
    if (filter?.status !== undefined) {
      return this.db
        .prepare('SELECT * FROM decisions WHERE status = ? ORDER BY created_at ASC, rowid ASC')
        .all(filter.status) as DecisionRecord[];
    }
    return this.db
      .prepare('SELECT * FROM decisions ORDER BY created_at ASC, rowid ASC')
      .all() as DecisionRecord[];
  }

  listApprovedDecisionsForContext(input: {
    readonly planId: string;
    readonly workItemId?: string | null;
  }): DecisionRecord[] {
    if (input.workItemId !== undefined && input.workItemId !== null) {
      return this.db
        .prepare(
          `SELECT d.*
           FROM decisions d
           INNER JOIN task_runs r ON r.run_id = d.run_id
           WHERE d.status = 'APPROVED'
             AND (r.plan_id = ? OR r.work_item_id = ?)
           ORDER BY d.resolved_at ASC, d.rowid ASC`,
        )
        .all(input.planId, input.workItemId) as DecisionRecord[];
    }
    return this.db
      .prepare(
        `SELECT d.*
         FROM decisions d
         INNER JOIN task_runs r ON r.run_id = d.run_id
         WHERE d.status = 'APPROVED' AND r.plan_id = ?
         ORDER BY d.resolved_at ASC, d.rowid ASC`,
      )
      .all(input.planId) as DecisionRecord[];
  }

  /**
   * Atomic CAS resolving an OPEN decision from an authenticated human Telegram callback:
   * `UPDATE decisions ... WHERE decision_id = ? AND status = 'OPEN' AND expires_at > ?`.
   * Commits `decisions` + `task_runs` (`BLOCKED_ON_HUMAN -> RETRY_QUEUED`) + `events` +
   * `outbox` (`decision.answered`, `scope: 'work_item'`, `reusable: false`) in ONE transaction.
   * Duplicate callbacks are strictly idempotent no-ops.
   */
  resolveDecisionByHumanCas(input: {
    readonly decisionId: string;
    readonly chosenOptionId: string;
    readonly chosenOptionLabel: string;
    readonly answeredBy: string;
    readonly humanMessageId: string;
    readonly rawText?: string;
    readonly sourceId?: string;
    readonly nowIso?: string;
  }): HumanDecisionCasResult {
    const now = input.nowIso ?? new Date().toISOString();
    const tx = this.db.transaction((): HumanDecisionCasResult => {
      const existing = this.getDecision(input.decisionId);
      if (existing === null) {
        return { applied: false, reason: 'not_found', decision: null };
      }

      if (
        existing.agent_instruction_diff_hash !== null &&
        input.chosenOptionId !== 'approve_diff'
      ) {
        return this.deferOrDenyDecisionByHumanCas({
          decisionId: input.decisionId,
          cause: 'human_denied',
          answeredBy: input.answeredBy,
          humanMessageId: input.humanMessageId,
          nowIso: now,
        });
      }

      const updateRes = this.db
        .prepare(
          `UPDATE decisions
           SET status = 'APPROVED',
               chosen_option_id = ?,
               answered_by = ?,
               human_message_id = ?,
               scope = 'work_item',
               reusable = 0,
               last_deny_cause = NULL,
               resolved_at = ?
           WHERE decision_id = ?
             AND status = 'OPEN'
             AND expires_at > ?`,
        )
        .run(
          input.chosenOptionId,
          input.answeredBy,
          input.humanMessageId,
          now,
          input.decisionId,
          now,
        );

      if (updateRes.changes === 0) {
        const refreshed = this.getDecision(input.decisionId);
        const reason =
          refreshed === null
            ? 'not_found'
            : refreshed.status === 'OPEN' && refreshed.expires_at <= now
              ? 'expired'
              : 'already_resolved';
        return { applied: false, reason, decision: refreshed };
      }

      const run = this.getTaskRun(existing.run_id);
      if (run === null) {
        throw new EntityNotFoundError('TaskRun', existing.run_id);
      }

      const question = JSON.parse(existing.question_json) as WorkerQuestion;
      const feedback = [
        `Human decision ${existing.decision_id} approved via Telegram:`,
        `Question: ${question.question}`,
        `Chosen option: ${input.chosenOptionId} — ${input.chosenOptionLabel}`,
      ].join('\n');

      if (run.state === 'BLOCKED_ON_HUMAN') {
        assertValidTaskRunTransition(run.state, 'RETRY_QUEUED');
        this.db
          .prepare(
            `UPDATE task_runs
             SET state = 'RETRY_QUEUED',
                 last_decision_feedback = ?,
                 blocked_reason = NULL,
                 last_deny_cause = NULL,
                 updated_at = ?
             WHERE run_id = ?`,
          )
          .run(feedback, now, run.run_id);
        this.syncPlanCardStatusInternal(run.plan_id, run.task_id, 'RETRY_QUEUED', now);
      }

      const stream = `run:${run.run_id}`;
      const eventInfo = this.appendEventInternal({
        stream,
        runId: run.run_id,
        eventType: 'decision.answered',
        fencingToken: run.fencing_token,
        payload: {
          from_state: run.state,
          to_state: run.state === 'BLOCKED_ON_HUMAN' ? 'RETRY_QUEUED' : run.state,
          decision_id: existing.decision_id,
          chosen_option_id: input.chosenOptionId,
          answered_by: input.answeredBy,
          human_message_id: input.humanMessageId,
          scope: 'work_item',
          reusable: false,
        },
        createdAt: now,
      });

      const outboxEnvelope: OutboxEventEnvelope = {
        schema_version: 1,
        event_id: eventInfo.eventId,
        source_id: input.sourceId ?? 'orchestrator',
        stream,
        seq: eventInfo.streamSeq,
        epoch: null,
        occurred_at: now,
        fencing_token: run.fencing_token,
        provenance: {
          origin: 'human',
          integrity: 'verified',
          taint: 'clean',
          review: 'approved',
          channel: 'telegram',
          human_message_id: input.humanMessageId,
          raw_text: input.rawText ?? `${input.chosenOptionId}: ${input.chosenOptionLabel}`,
        },
        event_type: 'decision.answered',
        payload: {
          decision_id: existing.decision_id,
          chosen_option_id: input.chosenOptionId,
          answered_by: input.answeredBy,
          human_message_id: input.humanMessageId,
          scope: 'work_item',
          reusable: false,
          raw_text: input.rawText,
        },
      };
      this.appendOutboxInternal(outboxEnvelope, now);

      // Automatically backfill shadow resolution agreement against the authoritative human answer.
      this.db
        .prepare(
          `UPDATE shadow_resolutions
           SET human_chosen_option_id = ?,
               agreed_with_human = CASE
                 WHEN abstained = 0 AND citations_valid = 1 AND recommended_option_id = ? THEN 1
                 ELSE 0
               END,
               audited_at = ?
           WHERE decision_id = ?`,
        )
        .run(input.chosenOptionId, input.chosenOptionId, now, existing.decision_id);

      return {
        applied: true,
        decision: this.getDecision(existing.decision_id)!,
        run: this.getTaskRun(run.run_id)!,
      };
    });
    return tx();
  }

  /**
   * Atomic CAS when human explicitly defers ("Adiar") or denies a decision:
   * persists `last_deny_cause` and keeps the TaskRun paused in `BLOCKED_ON_HUMAN`
   * (never auto-approves).
   */
  deferOrDenyDecisionByHumanCas(input: {
    readonly decisionId: string;
    readonly cause: 'human_deferred' | 'human_denied';
    readonly answeredBy: string;
    readonly humanMessageId: string;
    readonly nowIso?: string;
  }): HumanDecisionCasResult {
    const now = input.nowIso ?? new Date().toISOString();
    const tx = this.db.transaction((): HumanDecisionCasResult => {
      const existing = this.getDecision(input.decisionId);
      if (existing === null) {
        return { applied: false, reason: 'not_found', decision: null };
      }

      const updateRes = this.db
        .prepare(
          `UPDATE decisions
           SET status = 'DENIED',
               answered_by = ?,
               human_message_id = ?,
               last_deny_cause = ?,
               resolved_at = ?
           WHERE decision_id = ?
             AND status = 'OPEN'
             AND expires_at > ?`,
        )
        .run(input.answeredBy, input.humanMessageId, input.cause, now, input.decisionId, now);

      if (updateRes.changes === 0) {
        const refreshed = this.getDecision(input.decisionId);
        const reason =
          refreshed === null
            ? 'not_found'
            : refreshed.status === 'OPEN' && refreshed.expires_at <= now
              ? 'expired'
              : 'already_resolved';
        return { applied: false, reason, decision: refreshed };
      }

      const run = this.getTaskRun(existing.run_id);
      if (run === null) {
        throw new EntityNotFoundError('TaskRun', existing.run_id);
      }

      this.db
        .prepare(
          `UPDATE task_runs
           SET last_deny_cause = ?,
               blocked_reason = ?,
               updated_at = ?
           WHERE run_id = ?`,
        )
        .run(input.cause, `Decision denied/deferred (${input.cause})`, now, run.run_id);

      this.appendEventInternal({
        stream: `run:${run.run_id}`,
        runId: run.run_id,
        eventType: 'decision.denied',
        fencingToken: run.fencing_token,
        payload: {
          decision_id: existing.decision_id,
          cause: input.cause,
          answered_by: input.answeredBy,
          human_message_id: input.humanMessageId,
        },
        createdAt: now,
      });

      return {
        applied: true,
        decision: this.getDecision(existing.decision_id)!,
        run: this.getTaskRun(run.run_id)!,
      };
    });
    return tx();
  }

  /**
   * Explicit timeout = DENY sweep (SEC-002 / ORCHESTRATOR_SPEC §6):
   * Atomically expires all `OPEN` decisions where `expires_at <= nowIso`, persisting
   * `last_deny_cause = 'timeout_expired_deny'` on both `decisions` and `task_runs` while
   * keeping each task paused in `BLOCKED_ON_HUMAN` (silence NEVER approves).
   */
  expireOpenDecisions(nowIso: string = new Date().toISOString()): readonly DecisionRecord[] {
    const tx = this.db.transaction((): readonly DecisionRecord[] => {
      const candidates = this.db
        .prepare(
          `SELECT * FROM decisions
           WHERE status = 'OPEN' AND expires_at <= ?
           ORDER BY expires_at ASC, rowid ASC`,
        )
        .all(nowIso) as DecisionRecord[];

      const expired: DecisionRecord[] = [];
      for (const dec of candidates) {
        const res = this.db
          .prepare(
            `UPDATE decisions
             SET status = 'EXPIRED',
                 last_deny_cause = 'timeout_expired_deny',
                 resolved_at = ?
             WHERE decision_id = ?
               AND status = 'OPEN'
               AND expires_at <= ?`,
          )
          .run(nowIso, dec.decision_id, nowIso);
        if (res.changes === 0) {
          continue;
        }

        const run = this.getTaskRun(dec.run_id);
        this.db
          .prepare(
            `UPDATE task_runs
             SET last_deny_cause = 'timeout_expired_deny',
                 blocked_reason = 'Decision expired (silence = DENY)',
                 updated_at = ?
             WHERE run_id = ?`,
          )
          .run(nowIso, dec.run_id);

        this.appendEventInternal({
          stream: `run:${dec.run_id}`,
          runId: dec.run_id,
          eventType: 'decision.expired_denied',
          fencingToken: run?.fencing_token ?? null,
          payload: {
            decision_id: dec.decision_id,
            challenge_id: dec.challenge_id,
            last_deny_cause: 'timeout_expired_deny',
          },
          createdAt: nowIso,
        });

        expired.push(this.getDecision(dec.decision_id)!);
      }

      return expired;
    });
    return tx();
  }

  /**
   * Atomic CAS for the optional Telegram "Vale sempre?" button:
   * emits at most ONE `rule.proposed` (`target_state: 'proposed'`, never `'active'`) event
   * into `outbox` and `events` in the same SQLite transaction.
   */
  proposeRuleFromDecisionCas(input: {
    readonly decisionId: string;
    readonly title: string;
    readonly bodyMd: string;
    readonly relatedPaths?: readonly string[];
    readonly humanMessageId?: string;
    readonly sourceId?: string;
    readonly nowIso?: string;
  }): RuleProposalCasResult {
    const now = input.nowIso ?? new Date().toISOString();
    const tx = this.db.transaction((): RuleProposalCasResult => {
      const existing = this.getDecision(input.decisionId);
      if (existing === null) {
        return { applied: false, reason: 'not_found' };
      }
      if (existing.status !== 'APPROVED') {
        return { applied: false, reason: 'not_approved' };
      }

      const updateRes = this.db
        .prepare(
          `UPDATE decisions
           SET rule_proposed = 1
           WHERE decision_id = ? AND status = 'APPROVED' AND rule_proposed = 0`,
        )
        .run(input.decisionId);
      if (updateRes.changes === 0) {
        return { applied: false, reason: 'already_proposed' };
      }

      const run = this.getTaskRun(existing.run_id);
      const proposalId = generateUlid();
      const stream = `run:${existing.run_id}`;
      const humanMsgId = input.humanMessageId ?? existing.human_message_id ?? undefined;

      const eventInfo = this.appendEventInternal({
        stream,
        runId: existing.run_id,
        eventType: 'rule.proposed',
        fencingToken: run?.fencing_token ?? null,
        payload: {
          proposal_id: proposalId,
          source_decision_id: existing.decision_id,
          title: input.title,
          target_state: 'proposed',
        },
        createdAt: now,
      });

      const outboxEnvelope: OutboxEventEnvelope = {
        schema_version: 1,
        event_id: eventInfo.eventId,
        source_id: input.sourceId ?? 'orchestrator',
        stream,
        seq: eventInfo.streamSeq,
        epoch: null,
        occurred_at: now,
        fencing_token: run?.fencing_token ?? undefined,
        provenance: {
          origin: 'human',
          integrity: 'verified',
          taint: 'clean',
          review: 'unreviewed',
          channel: 'telegram',
          human_message_id: humanMsgId ?? `decision:${existing.decision_id}`,
          raw_text: input.bodyMd,
        },
        event_type: 'rule.proposed',
        payload: {
          proposal_id: proposalId,
          source_decision_id: existing.decision_id,
          title: input.title,
          body_md: input.bodyMd,
          scope: 'project',
          authority: 'convention',
          related_paths: [...(input.relatedPaths ?? [])],
          target_state: 'proposed',
          human_message_id: humanMsgId,
        },
      };
      this.appendOutboxInternal(outboxEnvelope, now);

      return {
        applied: true,
        proposalId,
        decision: this.getDecision(existing.decision_id)!,
      };
    });
    return tx();
  }

  getDaemonDigestSentAt(): string | null {
    const row = this.db
      .prepare("SELECT text_value FROM telegram_bot_state WHERE state_key = 'last_digest_at'")
      .get() as { readonly text_value: string | null } | undefined;
    return row?.text_value ?? null;
  }

  setDaemonDigestSentAt(iso: string): void {
    this.db
      .prepare(
        `INSERT INTO telegram_bot_state (state_key, text_value, updated_at)
      VALUES ('last_digest_at', ?, ?)
      ON CONFLICT(state_key) DO UPDATE SET text_value = excluded.text_value, updated_at = excluded.updated_at`,
      )
      .run(iso, iso);
  }

  hasProcessedTelegramUpdate(updateId: number): boolean {
    return (
      this.db.prepare('SELECT 1 FROM telegram_updates WHERE update_id = ?').get(updateId) !==
      undefined
    );
  }

  getTelegramPollOffset(): number {
    const row = this.db
      .prepare(`SELECT int_value FROM telegram_bot_state WHERE state_key = 'poll_offset'`)
      .get() as { readonly int_value: number | null } | undefined;
    return row?.int_value ?? 0;
  }

  /**
   * Persists a received Telegram update BEFORE advancing `poll_offset` atomically in SQLite
   * (ORCHESTRATOR_SPEC §6). Returns `alreadyProcessed: true` if `update_id` was already seen.
   */
  recordTelegramUpdateAndAdvanceOffset(input: {
    readonly updateId: number;
    readonly fromId: number | null;
    readonly chatId: number | null;
    readonly chatType: string | null;
    readonly kind: 'callback_query' | 'message' | 'ignored';
    readonly authorized: boolean;
    readonly payloadRedacted: string;
    readonly nowIso?: string;
  }): { readonly alreadyProcessed: boolean; readonly nextOffset: number } {
    const now = input.nowIso ?? new Date().toISOString();
    const tx = this.db.transaction(() => {
      const insertRes = this.db
        .prepare(
          `INSERT OR IGNORE INTO telegram_updates (
            update_id, from_id, chat_id, chat_type, kind, authorized, payload_redacted, processed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.updateId,
          input.fromId,
          input.chatId,
          input.chatType,
          input.kind,
          input.authorized ? 1 : 0,
          input.payloadRedacted,
          now,
        );

      const currentOffset = this.getTelegramPollOffset();
      const nextOffset = Math.max(currentOffset, input.updateId + 1);

      this.db
        .prepare(
          `INSERT INTO telegram_bot_state (state_key, int_value, text_value, updated_at)
           VALUES ('poll_offset', ?, NULL, ?)
           ON CONFLICT(state_key) DO UPDATE SET
             int_value = MAX(COALESCE(telegram_bot_state.int_value, 0), excluded.int_value),
             updated_at = excluded.updated_at`,
        )
        .run(nextOffset, now);

      return {
        alreadyProcessed: insertRes.changes === 0,
        nextOffset,
      };
    });
    return tx();
  }

  listTelegramUpdates(): TelegramUpdateRecord[] {
    return this.db
      .prepare('SELECT * FROM telegram_updates ORDER BY update_id ASC')
      .all() as TelegramUpdateRecord[];
  }

  recordTelegramCardSent(input: {
    readonly decisionId: string;
    readonly chatId: string;
    readonly messageId: number;
    readonly isSecurityBypass: boolean;
    readonly sentAt?: string;
  }): DecisionRecord {
    const sentAt = input.sentAt ?? new Date().toISOString();
    const utcDay = sentAt.slice(0, 10);
    const tx = this.db.transaction((): DecisionRecord => {
      this.db
        .prepare(
          `UPDATE decisions
           SET telegram_chat_id = ?,
               telegram_message_id = ?,
               card_sent_at = ?,
               card_send_count = card_send_count + 1
           WHERE decision_id = ?`,
        )
        .run(input.chatId, input.messageId, sentAt, input.decisionId);

      this.db
        .prepare(
          `INSERT INTO telegram_daily_cards (
            card_log_id, utc_day, decision_id, is_security_bypass, telegram_message_id, sent_at
          ) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          generateEntityId('dec'),
          utcDay,
          input.decisionId,
          input.isSecurityBypass ? 1 : 0,
          input.messageId,
          sentAt,
        );

      const updated = this.getDecision(input.decisionId);
      if (updated === null) {
        throw new EntityNotFoundError('Decision', input.decisionId);
      }
      return updated;
    });
    return tx();
  }

  countTelegramCardsSentOnDay(utcDay: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM telegram_daily_cards WHERE utc_day = ?')
      .get(utcDay) as { readonly cnt: number };
    return row.cnt;
  }

  countMemoryReviewCardsSentOnDay(utcDay: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM telegram_memory_review_cards WHERE utc_day = ?')
      .get(utcDay) as { readonly cnt: number };
    return row.cnt;
  }

  hasSentMemoryReviewCard(itemId: string): boolean {
    return (
      this.db
        .prepare('SELECT 1 FROM telegram_memory_review_cards WHERE item_id = ?')
        .get(itemId) !== undefined
    );
  }

  getMemoryReviewCard(itemId: string): TelegramMemoryReviewCardRecord | null {
    const row = this.db
      .prepare('SELECT * FROM telegram_memory_review_cards WHERE item_id = ?')
      .get(itemId) as TelegramMemoryReviewCardRecord | undefined;
    return row ?? null;
  }

  recordMemoryReviewCardSent(input: {
    readonly itemId: string;
    readonly lifecycle: 'proposed' | 'contested';
    readonly scope: string;
    readonly epistemicType: string;
    readonly title: string;
    readonly summary: string;
    readonly origin: string;
    readonly chatId: string;
    readonly messageId: number | null;
    readonly utcDay: string;
    readonly sentAt?: string;
  }): boolean {
    const sentAt = input.sentAt ?? new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO telegram_memory_review_cards (
          item_id, lifecycle, scope, epistemic_type, title, summary, origin,
          telegram_chat_id, telegram_message_id, utc_day, status, sent_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SENT', ?)`,
      )
      .run(
        input.itemId,
        input.lifecycle,
        input.scope,
        input.epistemicType,
        input.title,
        input.summary,
        input.origin,
        input.chatId,
        input.messageId,
        input.utcDay,
        sentAt,
      );
    return res.changes > 0;
  }

  markMemoryReviewCardResolved(input: {
    readonly itemId: string;
    readonly status: Exclude<TelegramMemoryReviewCardStatus, 'SENT'>;
    readonly resolvedAt?: string;
  }): void {
    const resolvedAt = input.resolvedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `UPDATE telegram_memory_review_cards
         SET status = ?, resolved_at = ?
         WHERE item_id = ?`,
      )
      .run(input.status, resolvedAt, input.itemId);
  }

  listMemoryReviewCards(): TelegramMemoryReviewCardRecord[] {
    return this.db
      .prepare('SELECT * FROM telegram_memory_review_cards ORDER BY sent_at ASC')
      .all() as TelegramMemoryReviewCardRecord[];
  }

  getLatestEventSeq(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events').get() as {
      readonly max_seq: number;
    };
    return row.max_seq;
  }

  getLatestRunStateEventSeq(runId: string, state: NotifiableRunState): number | null {
    const row = this.db
      .prepare(
        `SELECT seq FROM events
         WHERE run_id = ? AND json_extract(payload_json, '$.to_state') = ?
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(runId, state) as { readonly seq: number } | undefined;
    return row?.seq ?? null;
  }

  hasSentTelegramRunNotification(dedupeKey: string): boolean {
    return (
      this.db
        .prepare('SELECT 1 FROM telegram_run_notifications WHERE dedupe_key = ?')
        .get(dedupeKey) !== undefined
    );
  }

  recordTelegramRunNotification(input: {
    readonly dedupeKey: string;
    readonly runId: string;
    readonly state: NotifiableRunState;
    readonly eventSeq: number | null;
    readonly messageId: number | null;
    readonly sentAt?: string;
  }): boolean {
    const sentAt = input.sentAt ?? new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO telegram_run_notifications (
          dedupe_key, run_id, state, event_seq, telegram_message_id, sent_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(input.dedupeKey, input.runId, input.state, input.eventSeq, input.messageId, sentAt);
    return res.changes > 0;
  }

  listTelegramRunNotifications(runId?: string): TelegramRunNotificationRecord[] {
    if (runId !== undefined) {
      return this.db
        .prepare('SELECT * FROM telegram_run_notifications WHERE run_id = ? ORDER BY sent_at ASC')
        .all(runId) as TelegramRunNotificationRecord[];
    }
    return this.db
      .prepare('SELECT * FROM telegram_run_notifications ORDER BY sent_at ASC')
      .all() as TelegramRunNotificationRecord[];
  }

  listUnnotifiedRunStatusTransitions(sinceEventSeq?: number): Array<{
    readonly run: TaskRunRecord;
    readonly eventSeq: number | null;
    readonly dedupeKey: string;
  }> {
    const runs = this.db
      .prepare(
        `SELECT * FROM task_runs
         WHERE state IN ('APPROVED', 'BLOCKED_ON_HUMAN', 'FAILED_TERMINAL')
         ORDER BY updated_at ASC, rowid ASC`,
      )
      .all() as TaskRunRecord[];
    const pending: Array<{
      readonly run: TaskRunRecord;
      readonly eventSeq: number | null;
      readonly dedupeKey: string;
    }> = [];
    for (const run of runs) {
      const state = run.state as NotifiableRunState;
      const eventSeq = this.getLatestRunStateEventSeq(run.run_id, state);
      if (sinceEventSeq !== undefined && (eventSeq === null || eventSeq <= sinceEventSeq)) {
        continue;
      }
      const dedupeKey = `${run.run_id}:${state}:${eventSeq !== null ? String(eventSeq) : run.updated_at}`;
      if (this.hasSentTelegramRunNotification(dedupeKey)) {
        continue;
      }
      pending.push({ run, eventSeq, dedupeKey });
    }
    return pending;
  }

  // ---------------------------------------------------------------------------
  // P4: Outcome-Grounded learning (shadow mode). Read-only joins + finding ledger.
  // ---------------------------------------------------------------------------

  listLearningRuns(sinceIso?: string): LearningRunRow[] {
    return this.db
      .prepare(
        `SELECT r.run_id, r.plan_id, r.task_id, r.work_item_id, p.repo_path, r.target_ref,
                r.integrated_commit, r.created_at, t.touches_paths_json,
                o.execution_id, o.gate_status, o.checker_verdict, o.repair_count, o.integrated,
                o.first_pass_provisional, o.failure_fingerprints_json
         FROM task_runs r
         JOIN tasks t ON t.plan_id = r.plan_id AND t.task_id = r.task_id
         JOIN plans p ON p.plan_id = r.plan_id
         LEFT JOIN verified_outcomes o ON o.run_id = r.run_id
         WHERE (? IS NULL OR r.created_at >= ?)
         ORDER BY r.created_at ASC, r.rowid ASC`,
      )
      .all(sinceIso ?? null, sinceIso ?? null) as LearningRunRow[];
  }

  listLearningGateFailures(sinceIso?: string): LearningGateFailureRow[] {
    return this.db
      .prepare(
        `SELECT gate_run_id, run_id, execution_id, gate_id, status, failure_fingerprint,
                output_redacted, created_at
         FROM gate_runs
         WHERE failure_fingerprint IS NOT NULL AND (? IS NULL OR created_at >= ?)
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(sinceIso ?? null, sinceIso ?? null) as LearningGateFailureRow[];
  }

  listIntegrationIntentsAll(): IntegrationIntentRecord[] {
    return this.db
      .prepare('SELECT * FROM integration_intents ORDER BY created_at ASC, rowid ASC')
      .all() as IntegrationIntentRecord[];
  }

  getLearningFinding(findingId: string): LearningFindingRecord | null {
    const row = this.db
      .prepare('SELECT * FROM learning_findings WHERE finding_id = ?')
      .get(findingId) as LearningFindingRecord | undefined;
    return row ?? null;
  }

  listLearningFindings(filter?: {
    readonly kind?: LearningFindingKind;
    readonly status?: LearningFindingStatus;
  }): LearningFindingRecord[] {
    return this.db
      .prepare(
        `SELECT * FROM learning_findings
         WHERE (? IS NULL OR kind = ?) AND (? IS NULL OR status = ?)
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(
        filter?.kind ?? null,
        filter?.kind ?? null,
        filter?.status ?? null,
        filter?.status ?? null,
      ) as LearningFindingRecord[];
  }

  /**
   * Idempotent by `content_hash`: re-running refreshes counters/evidence of an existing finding
   * but NEVER changes its `status` (a dismissed or already-emitted finding is never reopened).
   * Callers MUST pass already-redacted `evidenceJson` (SEC-008).
   */
  upsertLearningFinding(input: {
    readonly contentHash: string;
    readonly kind: LearningFindingKind;
    readonly fingerprint: string;
    readonly anchor: string;
    readonly distinctWorkItems: number;
    readonly occurrences: number;
    readonly evidenceJson: string;
    readonly nowIso?: string;
  }): LearningFindingRecord {
    const now = input.nowIso ?? new Date().toISOString();
    const tx = this.db.transaction((): LearningFindingRecord => {
      const existing = this.db
        .prepare('SELECT * FROM learning_findings WHERE content_hash = ?')
        .get(input.contentHash) as LearningFindingRecord | undefined;
      if (existing === undefined) {
        const id = generateUlid();
        this.db
          .prepare(
            `INSERT INTO learning_findings (
              finding_id, content_hash, kind, status, fingerprint, anchor,
              distinct_work_items, occurrences, evidence_json, proposal_id, created_at, updated_at
            ) VALUES (?, ?, ?, 'shadow', ?, ?, ?, ?, ?, NULL, ?, ?)`,
          )
          .run(
            id,
            input.contentHash,
            input.kind,
            input.fingerprint,
            input.anchor,
            input.distinctWorkItems,
            input.occurrences,
            input.evidenceJson,
            now,
            now,
          );
        return this.getLearningFinding(id)!;
      }
      if (existing.status === 'shadow') {
        this.db
          .prepare(
            `UPDATE learning_findings
             SET distinct_work_items = ?, occurrences = ?, evidence_json = ?, updated_at = ?
             WHERE finding_id = ?`,
          )
          .run(
            input.distinctWorkItems,
            input.occurrences,
            input.evidenceJson,
            now,
            existing.finding_id,
          );
      }
      return this.getLearningFinding(existing.finding_id)!;
    });
    return tx();
  }

  recordLearningRun(input: {
    readonly windowJson: string;
    readonly thresholdsJson: string;
    readonly reportHash: string;
    readonly findingsCount: number;
    readonly nowIso?: string;
  }): LearningRunRecord {
    const id = generateUlid();
    const now = input.nowIso ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO learning_runs (
          learning_run_id, mode, window_json, thresholds_json, report_hash, findings_count, started_at
        ) VALUES (?, 'shadow', ?, ?, ?, ?, ?)`,
      )
      .run(id, input.windowJson, input.thresholdsJson, input.reportHash, input.findingsCount, now);
    return this.db
      .prepare('SELECT * FROM learning_runs WHERE learning_run_id = ?')
      .get(id) as LearningRunRecord;
  }

  /**
   * Atomic CAS (SEC-002 / SEC-010): marks a shadow `anchored_fact` finding as emitted and enqueues
   * exactly ONE `rule.proposed` (`target_state: 'proposed'`, never `'active'`) in `events` + `outbox`
   * in the same SQLite transaction. `bodyMd` MUST already be redacted by the caller.
   */
  emitAnchoredFactProposalCas(input: {
    readonly findingId: string;
    readonly title: string;
    readonly bodyMd: string;
    readonly relatedPaths: readonly string[];
    readonly sourceId?: string;
    readonly nowIso?: string;
  }): LearningProposalCasResult {
    const now = input.nowIso ?? new Date().toISOString();
    const tx = this.db.transaction((): LearningProposalCasResult => {
      const finding = this.getLearningFinding(input.findingId);
      if (finding === null) return { applied: false, reason: 'not_found' };
      if (finding.kind !== 'anchored_fact') return { applied: false, reason: 'not_anchored_fact' };
      const proposalId = generateUlid();
      const upd = this.db
        .prepare(
          `UPDATE learning_findings
           SET status = 'proposed_emitted', proposal_id = ?, updated_at = ?
           WHERE finding_id = ? AND status = 'shadow'`,
        )
        .run(proposalId, now, input.findingId);
      if (upd.changes === 0) return { applied: false, reason: 'not_shadow' };

      const stream = 'learning:shadow';
      const eventInfo = this.appendEventInternal({
        stream,
        runId: null,
        eventType: 'rule.proposed',
        fencingToken: null,
        payload: {
          proposal_id: proposalId,
          source_finding_id: finding.finding_id,
          title: input.title,
          target_state: 'proposed',
        },
        createdAt: now,
      });
      this.appendOutboxInternal(
        {
          schema_version: 1,
          event_id: eventInfo.eventId,
          source_id: input.sourceId ?? 'orchestrator',
          stream,
          seq: eventInfo.streamSeq,
          epoch: null,
          occurred_at: now,
          provenance: {
            origin: 'system',
            integrity: 'verified',
            taint: 'clean',
            review: 'unreviewed',
            channel: 'orchestrator_learning_shadow',
          },
          event_type: 'rule.proposed',
          payload: {
            proposal_id: proposalId,
            title: input.title,
            body_md: input.bodyMd,
            scope: 'project',
            authority: 'convention',
            related_paths: [...input.relatedPaths],
            target_state: 'proposed',
          },
        },
        now,
      );
      return { applied: true, proposalId, finding: this.getLearningFinding(input.findingId)! };
    });
    return tx();
  }

  recordMemoryExposure(input: {
    readonly runId: string;
    readonly exposure: MemoryExposure;
    readonly createdAt?: string;
  }): MemoryExposureRecord {
    const validated = MemoryExposureSchema.parse(input.exposure);
    const exposureId = generateEntityId('exp');
    const createdAt = input.createdAt ?? new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO memory_exposures (
          exposure_id, run_id, execution_id, snapshot_id, fact_id, fact_version,
          reason, estimated_tokens, model, exposure, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        exposureId,
        input.runId,
        validated.execution_id,
        validated.snapshot_id,
        validated.fact_id,
        validated.fact_version,
        validated.reason,
        validated.estimated_tokens,
        validated.model,
        validated.exposure,
        createdAt,
      );

    return this.db
      .prepare('SELECT * FROM memory_exposures WHERE exposure_id = ?')
      .get(exposureId) as MemoryExposureRecord;
  }

  listMemoryExposures(filter?: {
    readonly runId?: string;
    readonly executionId?: string;
  }): MemoryExposureRecord[] {
    if (filter?.runId !== undefined && filter.executionId !== undefined) {
      return this.db
        .prepare(
          'SELECT * FROM memory_exposures WHERE run_id = ? AND execution_id = ? ORDER BY created_at ASC, rowid ASC',
        )
        .all(filter.runId, filter.executionId) as MemoryExposureRecord[];
    }
    if (filter?.runId !== undefined) {
      return this.db
        .prepare(
          'SELECT * FROM memory_exposures WHERE run_id = ? ORDER BY created_at ASC, rowid ASC',
        )
        .all(filter.runId) as MemoryExposureRecord[];
    }
    if (filter?.executionId !== undefined) {
      return this.db
        .prepare(
          'SELECT * FROM memory_exposures WHERE execution_id = ? ORDER BY created_at ASC, rowid ASC',
        )
        .all(filter.executionId) as MemoryExposureRecord[];
    }
    return this.db
      .prepare('SELECT * FROM memory_exposures ORDER BY created_at ASC, rowid ASC')
      .all() as MemoryExposureRecord[];
  }

  recordVerifiedOutcome(input: {
    readonly runId: string;
    readonly planId: string;
    readonly taskId: string;
    readonly outcome: VerifiedOutcome;
    readonly costUsd?: number;
    readonly createdAt?: string;
  }): VerifiedOutcomeRecord {
    const validated = VerifiedOutcomeSchema.parse(input.outcome);
    const outcomeId = generateEntityId('out');
    const createdAt = input.createdAt ?? new Date().toISOString();
    const costUsd = Math.max(0, input.costUsd ?? 0);

    this.db
      .prepare(
        `INSERT INTO verified_outcomes (
          outcome_id, run_id, plan_id, task_id, execution_id, gate_status,
          failure_fingerprints_json, checker_verdict, repair_count, integrated,
          input_tokens, output_tokens, cost_usd, duration_ms,
          first_pass_provisional, first_pass_confirmed_7d, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id) DO UPDATE SET
          execution_id = excluded.execution_id,
          gate_status = excluded.gate_status,
          failure_fingerprints_json = excluded.failure_fingerprints_json,
          checker_verdict = excluded.checker_verdict,
          repair_count = excluded.repair_count,
          integrated = excluded.integrated,
          input_tokens = excluded.input_tokens,
          output_tokens = excluded.output_tokens,
          cost_usd = excluded.cost_usd,
          duration_ms = excluded.duration_ms,
          first_pass_provisional = excluded.first_pass_provisional,
          first_pass_confirmed_7d = excluded.first_pass_confirmed_7d,
          created_at = excluded.created_at`,
      )
      .run(
        outcomeId,
        input.runId,
        input.planId,
        input.taskId,
        validated.execution_id,
        validated.gate_status,
        JSON.stringify(validated.failure_fingerprints),
        validated.checker_verdict,
        validated.repair_count,
        validated.integrated ? 1 : 0,
        validated.input_tokens,
        validated.output_tokens,
        costUsd,
        validated.duration_ms,
        validated.first_pass_provisional ? 1 : 0,
        validated.first_pass_confirmed_7d === undefined
          ? null
          : validated.first_pass_confirmed_7d
            ? 1
            : 0,
        createdAt,
      );

    return this.db
      .prepare('SELECT * FROM verified_outcomes WHERE run_id = ?')
      .get(input.runId) as VerifiedOutcomeRecord;
  }

  getVerifiedOutcome(runId: string): VerifiedOutcomeRecord | null {
    const row = this.db.prepare('SELECT * FROM verified_outcomes WHERE run_id = ?').get(runId) as
      VerifiedOutcomeRecord | undefined;
    return row ?? null;
  }

  listVerifiedOutcomes(filter?: {
    readonly planId?: string;
    readonly sinceIso?: string;
  }): VerifiedOutcomeRecord[] {
    if (filter?.planId !== undefined && filter.sinceIso !== undefined) {
      return this.db
        .prepare(
          `SELECT * FROM verified_outcomes
           WHERE plan_id = ? AND created_at >= ?
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(filter.planId, filter.sinceIso) as VerifiedOutcomeRecord[];
    }
    if (filter?.planId !== undefined) {
      return this.db
        .prepare(
          'SELECT * FROM verified_outcomes WHERE plan_id = ? ORDER BY created_at ASC, rowid ASC',
        )
        .all(filter.planId) as VerifiedOutcomeRecord[];
    }
    if (filter?.sinceIso !== undefined) {
      return this.db
        .prepare(
          'SELECT * FROM verified_outcomes WHERE created_at >= ? ORDER BY created_at ASC, rowid ASC',
        )
        .all(filter.sinceIso) as VerifiedOutcomeRecord[];
    }
    return this.db
      .prepare('SELECT * FROM verified_outcomes ORDER BY created_at ASC, rowid ASC')
      .all() as VerifiedOutcomeRecord[];
  }

  recordShadowResolution(input: {
    readonly decisionId: string;
    readonly runId: string;
    readonly questionId: string;
    readonly provider: string;
    readonly model: string;
    readonly resolutionMode?: ResolutionMode;
    readonly recommendedOptionId: string | null;
    readonly recommendedRiskLevel: RiskLevel | null;
    readonly abstained: boolean;
    readonly rationaleRedacted: string;
    readonly citations: readonly string[];
    readonly citationsValid: boolean;
    readonly citationErrors: readonly string[];
    readonly latencyMs: number;
    readonly severeError?: boolean;
    readonly severeErrorReason?: string | null;
    readonly workItemId?: string | null;
    readonly planId?: string | null;
    readonly createdAt?: string;
  }): ShadowResolutionRecord {
    const tx = this.db.transaction((): ShadowResolutionRecord => {
      const shadowId = generateEntityId('shd');
      const createdAt = input.createdAt ?? new Date().toISOString();
      const mode: ResolutionMode = input.resolutionMode ?? 'shadow';

      // If the human already resolved this decision while the non-blocking shadow call was in flight,
      // backfill human agreement immediately (only for shadow mode).
      const decision = this.getDecision(input.decisionId);
      const run = this.getTaskRun(input.runId);
      const humanOption =
        mode === 'shadow' &&
        decision !== null &&
        decision.status === 'APPROVED' &&
        decision.human_message_id !== null
          ? decision.chosen_option_id
          : null;
      const agreedWithHuman =
        humanOption === null
          ? null
          : !input.abstained && input.citationsValid && input.recommendedOptionId === humanOption
            ? 1
            : 0;
      const auditedAt = humanOption === null ? null : createdAt;
      const workItemId =
        input.workItemId !== undefined ? input.workItemId : (run?.work_item_id ?? null);
      const planId = input.planId !== undefined ? input.planId : (run?.plan_id ?? null);

      this.db
        .prepare(
          `INSERT INTO shadow_resolutions (
            shadow_id, decision_id, run_id, question_id, provider, model, resolution_mode,
            recommended_option_id, recommended_risk_level, abstained, rationale_redacted,
            citations_json, citations_valid, citation_errors_json, latency_ms,
            human_chosen_option_id, agreed_with_human, severe_error, severe_error_reason,
            work_item_id, plan_id, created_at, audited_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          shadowId,
          input.decisionId,
          input.runId,
          input.questionId,
          input.provider,
          input.model,
          mode,
          input.recommendedOptionId,
          input.recommendedRiskLevel,
          input.abstained ? 1 : 0,
          input.rationaleRedacted,
          JSON.stringify(input.citations),
          input.citationsValid ? 1 : 0,
          JSON.stringify(input.citationErrors),
          Math.max(0, Math.floor(input.latencyMs)),
          humanOption,
          agreedWithHuman,
          input.severeError === true ? 1 : 0,
          input.severeErrorReason ?? null,
          workItemId,
          planId,
          createdAt,
          auditedAt,
        );

      return this.db
        .prepare('SELECT * FROM shadow_resolutions WHERE shadow_id = ?')
        .get(shadowId) as ShadowResolutionRecord;
    });
    return tx();
  }

  flagShadowSevereError(input: {
    readonly shadowId: string;
    readonly reason: string;
  }): ShadowResolutionRecord {
    const res = this.db
      .prepare(
        `UPDATE shadow_resolutions
         SET severe_error = 1,
             severe_error_reason = ?
         WHERE shadow_id = ?`,
      )
      .run(input.reason, input.shadowId);
    if (res.changes === 0) {
      throw new EntityNotFoundError('ShadowResolution', input.shadowId);
    }
    return this.db
      .prepare('SELECT * FROM shadow_resolutions WHERE shadow_id = ?')
      .get(input.shadowId) as ShadowResolutionRecord;
  }

  /**
   * Counts active Level 2 LLM resolutions already granted for a WorkItem (or Plan when
   * `work_item_id` is absent) to enforce the cap of max 2 per WorkItem (`ORCHESTRATOR_SPEC §6`).
   */
  countActiveLevel2ResolutionsForScope(input: {
    readonly workItemId?: string | null;
    readonly planId: string;
  }): number {
    if (input.workItemId !== undefined && input.workItemId !== null) {
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM shadow_resolutions
           WHERE resolution_mode = 'active'
             AND abstained = 0
             AND citations_valid = 1
             AND (work_item_id = ? OR plan_id = ?)`,
        )
        .get(input.workItemId, input.planId) as { readonly cnt: number };
      return row.cnt;
    }
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM shadow_resolutions
         WHERE resolution_mode = 'active'
           AND abstained = 0
           AND citations_valid = 1
           AND plan_id = ?`,
      )
      .get(input.planId) as { readonly cnt: number };
    return row.cnt;
  }

  /**
   * Atomically persists a conditionally-activated Level 2 LLM resolution (never `origin: 'human'`),
   * records its full audit row in `shadow_resolutions` (`resolution_mode = 'active'`), transitions
   * the TaskRun `BLOCKED_ON_DECISION -> RETRY_QUEUED` without consuming `repair_budget`, releases
   * the execution lease, and appends `decision.resolved_llm_level2` to `events`.
   */
  recordActiveLevel2Decision(input: {
    readonly runId: string;
    readonly executionId: string | null;
    readonly expectedFencingToken: number;
    readonly question: WorkerQuestion;
    readonly riskLevel: RiskLevel;
    readonly chosenOptionId: string;
    readonly chosenOptionLabel: string;
    readonly provider: string;
    readonly model: string;
    readonly rationaleRedacted: string;
    readonly citations: readonly string[];
    readonly latencyMs: number;
    readonly workItemId?: string | null;
    readonly planId: string;
    readonly gateSummary: string;
    readonly maxActivePerWorkItem?: number;
    readonly minShadowDecisions?: number;
  }): null | {
    readonly decision: DecisionRecord;
    readonly audit: ShadowResolutionRecord;
    readonly run: TaskRunRecord;
  } {
    if (input.riskLevel !== 2) {
      throw new Error(
        `Active LLM resolver is strictly limited to Level 2 decisions (got Level ${input.riskLevel})`,
      );
    }

    const tx = this.db.transaction(() => {
      const current = this.getTaskRun(input.runId);
      if (current === null) {
        throw new EntityNotFoundError('TaskRun', input.runId);
      }
      if (current.fencing_token !== input.expectedFencingToken) {
        throw new StaleFencingTokenError(
          input.runId,
          input.expectedFencingToken,
          current.fencing_token,
        );
      }
      if (
        current.state !== 'BLOCKED_ON_DECISION' ||
        !input.citations.length ||
        !input.question.options.some((o) => o.id === input.chosenOptionId)
      ) {
        throw new Error('Invalid active Level 2 decision');
      }
      assertValidTaskRunTransition(current.state, 'RETRY_QUEUED');
      // Recheck under the SQLite write lock after the asynchronous consultation.
      const gate = evaluateLevel2ActivationGate(this.listShadowResolutions(), {
        minAuditedShadowDecisions: input.minShadowDecisions,
      });
      const cap = Math.min(
        MAX_ACTIVE_L2_RESOLUTIONS_PER_WORK_ITEM,
        input.maxActivePerWorkItem ?? MAX_ACTIVE_L2_RESOLUTIONS_PER_WORK_ITEM,
      );
      if (
        !gate.eligible ||
        !(
          this.countActiveLevel2ResolutionsForScope({
            workItemId: current.work_item_id,
            planId: current.plan_id,
          }) < cap
        )
      )
        return null;

      const now = new Date().toISOString();
      const decisionId = generateEntityId('dec');
      const challengeId = generateEntityId('chl');

      const contentHash = `sha256:${createHash('sha256')
        .update(JSON.stringify({ run_id: input.runId, question: input.question }), 'utf8')
        .digest('hex')}`;
      const nonce = randomBytes(16).toString('hex');

      this.db
        .prepare(
          `INSERT INTO decisions (
            decision_id, run_id, execution_id, challenge_id, target_type, content_hash,
            nonce, required_channel, risk_level, is_security_critical, status, question_json,
            chosen_option_id, answered_by, human_message_id, scope, reusable,
            expires_at, created_at, resolved_at
          ) VALUES (?, ?, ?, ?, 'decision', ?, ?, 'interactive_verified', 2, 0, 'APPROVED', ?, ?, 'llm_architect_l2', NULL, 'work_item', 0, ?, ?, ?)`,
        )
        .run(
          decisionId,
          input.runId,
          input.executionId,
          challengeId,
          contentHash,
          nonce,
          JSON.stringify(input.question),
          input.chosenOptionId,
          now,
          now,
          now,
        );

      const audit = this.recordShadowResolution({
        decisionId,
        runId: input.runId,
        questionId: input.question.question_id,
        provider: input.provider,
        model: input.model,
        resolutionMode: 'active',
        recommendedOptionId: input.chosenOptionId,
        recommendedRiskLevel: 2,
        abstained: false,
        rationaleRedacted: input.rationaleRedacted,
        citations: input.citations,
        citationsValid: true,
        citationErrors: [],
        latencyMs: input.latencyMs,
        createdAt: now,
      });

      const feedback = [
        `Decision ${decisionId} resolved by conditional Level 2 LLM Architect (${input.provider}/${input.model}):`,
        `Question: ${input.question.question}`,
        `Chosen option: ${input.chosenOptionId} — ${input.chosenOptionLabel}`,
        `Rationale: ${input.rationaleRedacted}`,
        `Verified citations: ${input.citations.join(', ')}`,
      ].join('\n');

      this.db
        .prepare(
          `UPDATE task_runs
           SET state = 'RETRY_QUEUED',
               last_decision_feedback = ?,
               blocked_reason = NULL,
               last_deny_cause = NULL,
               updated_at = ?
           WHERE run_id = ?`,
        )
        .run(feedback, now, input.runId);
      this.syncPlanCardStatusInternal(current.plan_id, current.task_id, 'RETRY_QUEUED', now);
      this.syncPlanCardStatusInternal(current.plan_id, current.task_id, 'RETRY_QUEUED', now);

      this.releaseLease(input.runId, input.expectedFencingToken);

      this.appendEventInternal({
        stream: `run:${input.runId}`,
        runId: input.runId,
        eventType: 'decision.resolved_llm_level2',
        fencingToken: current.fencing_token,
        payload: {
          from_state: current.state,
          to_state: 'RETRY_QUEUED',
          decision_id: decisionId,
          shadow_id: audit.shadow_id,
          chosen_option_id: input.chosenOptionId,
          provider: input.provider,
          model: input.model,
          citations: input.citations,
          gate_summary: input.gateSummary,
        },
        createdAt: now,
      });

      return {
        decision: this.getDecision(decisionId)!,
        audit,
        run: this.getTaskRun(input.runId)!,
      };
    });
    return tx.immediate();
  }

  listShadowResolutions(filter?: {
    readonly decisionId?: string;
    readonly runId?: string;
  }): ShadowResolutionRecord[] {
    if (filter?.decisionId !== undefined) {
      return this.db
        .prepare(
          'SELECT * FROM shadow_resolutions WHERE decision_id = ? ORDER BY created_at ASC, rowid ASC',
        )
        .all(filter.decisionId) as ShadowResolutionRecord[];
    }
    if (filter?.runId !== undefined) {
      return this.db
        .prepare(
          'SELECT * FROM shadow_resolutions WHERE run_id = ? ORDER BY created_at ASC, rowid ASC',
        )
        .all(filter.runId) as ShadowResolutionRecord[];
    }
    return this.db
      .prepare('SELECT * FROM shadow_resolutions ORDER BY created_at ASC, rowid ASC')
      .all() as ShadowResolutionRecord[];
  }

  getDigestSnapshot(filter?: {
    readonly planId?: string;
    readonly sinceIso?: string;
  }): DigestSnapshot {
    const planId = filter?.planId;
    const sinceIso = filter?.sinceIso;

    const runs = this.listTaskRuns(planId).filter(
      (run) => sinceIso === undefined || run.updated_at >= sinceIso,
    );
    const runIds = new Set(runs.map((r) => r.run_id));

    const allReviews = this.db
      .prepare('SELECT * FROM reviews ORDER BY created_at ASC, rowid ASC')
      .all() as ReviewRecord[];
    const reviews = allReviews.filter(
      (rev) =>
        (planId === undefined || runIds.has(rev.run_id)) &&
        (sinceIso === undefined || rev.created_at >= sinceIso),
    );

    const allDecisions = this.listDecisions();
    const decisions = allDecisions.filter(
      (dec) =>
        (planId === undefined || runIds.has(dec.run_id)) &&
        (sinceIso === undefined || dec.created_at >= sinceIso),
    );

    const outcomes = this.listVerifiedOutcomes({ planId, sinceIso });

    const allShadows = this.listShadowResolutions();
    const shadowResolutions = allShadows.filter(
      (shd) =>
        (planId === undefined || runIds.has(shd.run_id)) &&
        (sinceIso === undefined || shd.created_at >= sinceIso),
    );

    const outboxRows = this.db
      .prepare('SELECT status, COUNT(*) AS cnt FROM outbox GROUP BY status')
      .all() as Array<{ readonly status: OutboxStatus; readonly cnt: number }>;
    const outboxCounts: Record<OutboxStatus, number> = {
      PENDING: 0,
      SENT: 0,
      FAILED_RETRYABLE: 0,
      FAILED_PERMANENT: 0,
    };
    for (const row of outboxRows) {
      outboxCounts[row.status] = row.cnt;
    }

    return {
      runs,
      reviews,
      decisions,
      outcomes,
      shadowResolutions,
      outboxCounts,
    };
  }

  getOrCreateTelegramPlanApproval(input: {
    readonly planId: string;
    readonly specHash: ContentHash;
    readonly specJson: string;
    readonly taskRisksJson: string;
    readonly nowIso: string;
    readonly expiresAt: string;
  }): { approval: PlanApprovalRecord; reused: boolean } {
    // Serialize concurrent submissions from independent MCP clients.
    return this.db
      .transaction(() => {
        const pending = this.listPlanApprovalChallenges({
          specHash: input.specHash,
          requiredChannel: 'telegram',
          status: 'OPEN',
        }).find((c) => c.expires_at > input.nowIso && c.spec_json !== null);
        if (pending) return { approval: pending, reused: true };
        return {
          approval: this.createPlanApprovalChallenge({ ...input, requiredChannel: 'telegram' }),
          reused: false,
        };
      })
      .immediate();
  }

  createPlanApprovalChallenge(input: {
    readonly planId: string;
    readonly specHash: ContentHash;
    readonly requiredChannel?: ApprovalChannel;
    readonly expiresAt: string;
    readonly specJson?: string | null;
    readonly taskRisksJson?: string | null;
    readonly nowIso?: string;
  }): PlanApprovalRecord {
    const now = input.nowIso ?? new Date().toISOString();
    const challengeId = generateEntityId('chl');
    const nonce = randomBytes(16).toString('hex');
    const requiredChannel = input.requiredChannel ?? 'interactive_verified';

    ApprovalChallengeSchema.parse({
      challenge_id: challengeId,
      target_type: 'plan',
      content_hash: input.specHash,
      nonce,
      required_channel: requiredChannel,
      expires_at: input.expiresAt,
      status: 'OPEN',
    });

    this.db
      .prepare(
        `INSERT INTO plan_approvals (
          challenge_id, plan_id, spec_hash, nonce, required_channel, status,
          spec_json, task_risks_json, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, 'OPEN', ?, ?, ?, ?)`,
      )
      .run(
        challengeId,
        input.planId,
        input.specHash,
        nonce,
        requiredChannel,
        input.specJson ?? null,
        input.taskRisksJson ?? null,
        input.expiresAt,
        now,
      );

    return this.getPlanApprovalChallenge(challengeId)!;
  }

  getPlanApprovalChallenge(challengeId: string): PlanApprovalRecord | null {
    const row = this.db
      .prepare('SELECT * FROM plan_approvals WHERE challenge_id = ?')
      .get(challengeId) as PlanApprovalRecord | undefined;
    return row ?? null;
  }

  listPlanApprovalChallenges(
    filterOrSpecHash?:
      | ContentHash
      | {
          readonly specHash?: ContentHash;
          readonly planId?: string;
          readonly status?: ApprovalStatus;
          readonly requiredChannel?: ApprovalChannel;
        },
  ): PlanApprovalRecord[] {
    if (typeof filterOrSpecHash === 'string') {
      return this.db
        .prepare('SELECT * FROM plan_approvals WHERE spec_hash = ? ORDER BY created_at DESC')
        .all(filterOrSpecHash) as PlanApprovalRecord[];
    }
    if (filterOrSpecHash === undefined) {
      return this.db
        .prepare('SELECT * FROM plan_approvals ORDER BY created_at DESC')
        .all() as PlanApprovalRecord[];
    }

    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filterOrSpecHash.specHash !== undefined) {
      clauses.push('spec_hash = ?');
      params.push(filterOrSpecHash.specHash);
    }
    if (filterOrSpecHash.planId !== undefined) {
      clauses.push('plan_id = ?');
      params.push(filterOrSpecHash.planId);
    }
    if (filterOrSpecHash.status !== undefined) {
      clauses.push('status = ?');
      params.push(filterOrSpecHash.status);
    }
    if (filterOrSpecHash.requiredChannel !== undefined) {
      clauses.push('required_channel = ?');
      params.push(filterOrSpecHash.requiredChannel);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db
      .prepare(`SELECT * FROM plan_approvals ${where} ORDER BY created_at DESC, rowid DESC`)
      .all(...params) as PlanApprovalRecord[];
  }

  recordPlanApprovalCardSent(input: {
    readonly challengeId: string;
    readonly chatId: string;
    readonly messageId: number;
    readonly sentAt?: string;
  }): PlanApprovalRecord {
    const sentAt = input.sentAt ?? new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE plan_approvals
         SET telegram_chat_id = ?,
             telegram_message_id = ?,
             card_sent_at = ?,
             card_send_count = card_send_count + 1
         WHERE challenge_id = ?`,
      )
      .run(input.chatId, input.messageId, sentAt, input.challengeId);
    if (res.changes === 0) {
      throw new EntityNotFoundError('PlanApprovalChallenge', input.challengeId);
    }
    return this.getPlanApprovalChallenge(input.challengeId)!;
  }

  approvePlanApprovalChallengeCas(input: {
    readonly challengeId: string;
    readonly approvedBy: string;
    readonly humanMessageId: string;
    readonly nowIso?: string;
  }): ApprovePlanChallengeCasResult {
    const now = input.nowIso ?? new Date().toISOString();
    const tx = this.db.transaction((): ApprovePlanChallengeCasResult => {
      const existing = this.getPlanApprovalChallenge(input.challengeId);
      if (existing === null) {
        return { applied: false, reason: 'not_found', approval: null };
      }

      if (existing.required_channel !== 'interactive_verified') {
        return { applied: false, reason: 'wrong_channel', approval: existing };
      }
      const res = this.db
        .prepare(
          `UPDATE plan_approvals
           SET status = 'APPROVED',
               approved_by = ?,
               human_message_id = ?,
               last_deny_cause = NULL,
               resolved_at = ?
           WHERE challenge_id = ?
             AND status = 'OPEN'
             AND expires_at > ?`,
        )
        .run(input.approvedBy, input.humanMessageId, now, input.challengeId, now);

      if (res.changes === 0) {
        const refreshed = this.getPlanApprovalChallenge(input.challengeId);
        const reason =
          refreshed === null
            ? 'not_found'
            : refreshed.status === 'OPEN' && refreshed.expires_at <= now
              ? 'expired'
              : 'already_resolved';
        return { applied: false, reason, approval: refreshed };
      }

      return {
        applied: true,
        approval: this.getPlanApprovalChallenge(input.challengeId)!,
      };
    });
    return tx();
  }

  /**
   * Atomic CAS approving an out-of-band Telegram `plan_approvals` challenge (`SEC-002`):
   * re-verifies `computeCanonicalSpecHash(spec) === approval.spec_hash`, marks the challenge
   * `APPROVED`, imports `plans` (`status = 'APPROVED'`) + `tasks` + `task_runs` (`QUEUED`) when
   * `spec_json` is persisted, and appends `plan.approved` to `events` in ONE transaction.
   */
  approveAndActivatePlanChallengeCas(input: {
    readonly challengeId: string;
    readonly approvedBy: string;
    readonly humanMessageId: string;
    readonly nowIso?: string;
  }): ApprovePlanChallengeCasResult {
    const now = input.nowIso ?? new Date().toISOString();
    const tx = this.db.transaction((): ApprovePlanChallengeCasResult => {
      const existing = this.getPlanApprovalChallenge(input.challengeId);
      if (existing === null) {
        return { applied: false, reason: 'not_found', approval: null };
      }
      if (
        existing.required_channel !== 'telegram' ||
        existing.telegram_message_id === null ||
        String(existing.telegram_message_id) !== input.humanMessageId
      ) {
        return { applied: false, reason: 'wrong_channel', approval: existing };
      }
      if (existing.status !== 'OPEN') {
        return { applied: false, reason: 'already_resolved', approval: existing };
      }
      if (existing.expires_at <= now) {
        return { applied: false, reason: 'expired', approval: existing };
      }

      let parsedPlan: PlanSpec | null = null;
      let parsedRisks: readonly TaskRiskAssessment[] = [];
      if (existing.spec_json !== null) {
        const validated = PlanSpecSchema.parse(JSON.parse(existing.spec_json));
        const recomputedHash = computeCanonicalSpecHash(validated);
        const lint = validatePlan(validated);
        const prior = this.getPlan(existing.plan_id);
        if (
          !lint.valid ||
          validated.plan_id !== existing.plan_id ||
          recomputedHash !== existing.spec_hash ||
          (prior !== null && prior.spec_hash !== existing.spec_hash)
        ) {
          return { applied: false, reason: 'spec_hash_mismatch', approval: existing };
        }
        parsedPlan = validated;
        parsedRisks = lint.task_risks;
      }

      const res = this.db
        .prepare(
          `UPDATE plan_approvals
           SET status = 'APPROVED',
               approved_by = ?,
               human_message_id = ?,
               last_deny_cause = NULL,
               resolved_at = ?
           WHERE challenge_id = ?
             AND status = 'OPEN'
             AND expires_at > ?`,
        )
        .run(input.approvedBy, input.humanMessageId, now, input.challengeId, now);

      if (res.changes === 0) {
        const refreshed = this.getPlanApprovalChallenge(input.challengeId);
        return {
          applied: false,
          reason: refreshed === null ? 'not_found' : 'already_resolved',
          approval: refreshed,
        };
      }

      let imported: ImportPlanResult | undefined;
      if (parsedPlan !== null) {
        imported = this.importPlan(parsedPlan, existing.spec_hash as ContentHash, parsedRisks);
        if (imported.plan.status === 'IMPORTED') {
          this.db
            .prepare(`UPDATE plans SET status = 'APPROVED', updated_at = ? WHERE plan_id = ?`)
            .run(now, imported.plan.plan_id);
          imported = {
            ...imported,
            plan: this.getPlan(imported.plan.plan_id)!,
          };
        }
      }

      this.appendEventInternal({
        stream: `plan:${existing.plan_id}`,
        runId: null,
        eventType: 'plan.approved',
        fencingToken: null,
        payload: {
          challenge_id: existing.challenge_id,
          plan_id: existing.plan_id,
          spec_hash: existing.spec_hash,
          approved_by: input.approvedBy,
          human_message_id: input.humanMessageId,
          imported: imported !== undefined,
        },
        createdAt: now,
      });

      return {
        applied: true,
        approval: this.getPlanApprovalChallenge(input.challengeId)!,
        ...(imported !== undefined ? { imported } : {}),
      };
    });
    return tx.immediate();
  }

  /**
   * Atomic CAS denying an OPEN plan approval challenge (`SEC-002`/`SEC-007`).
   * Never creates `plans` or `task_runs`.
   */
  denyPlanApprovalChallengeCas(input: {
    readonly challengeId: string;
    readonly cause: 'human_denied' | 'human_deferred';
    readonly deniedBy: string;
    readonly humanMessageId: string;
    readonly nowIso?: string;
  }): DenyPlanChallengeCasResult {
    const now = input.nowIso ?? new Date().toISOString();
    const tx = this.db.transaction((): DenyPlanChallengeCasResult => {
      const existing = this.getPlanApprovalChallenge(input.challengeId);
      if (existing === null) {
        return { applied: false, reason: 'not_found', approval: null };
      }

      const res = this.db
        .prepare(
          `UPDATE plan_approvals
           SET status = 'DENIED',
               approved_by = ?,
               human_message_id = ?,
               last_deny_cause = ?,
               resolved_at = ?
           WHERE challenge_id = ?
             AND status = 'OPEN'
             AND expires_at > ?`,
        )
        .run(input.deniedBy, input.humanMessageId, input.cause, now, input.challengeId, now);

      if (res.changes === 0) {
        const refreshed = this.getPlanApprovalChallenge(input.challengeId);
        const reason =
          refreshed === null
            ? 'not_found'
            : refreshed.status === 'OPEN' && refreshed.expires_at <= now
              ? 'expired'
              : 'already_resolved';
        return { applied: false, reason, approval: refreshed };
      }

      this.appendEventInternal({
        stream: `plan:${existing.plan_id}`,
        runId: null,
        eventType: 'plan.denied',
        fencingToken: null,
        payload: {
          challenge_id: existing.challenge_id,
          plan_id: existing.plan_id,
          spec_hash: existing.spec_hash,
          cause: input.cause,
          denied_by: input.deniedBy,
          human_message_id: input.humanMessageId,
        },
        createdAt: now,
      });

      return {
        applied: true,
        approval: this.getPlanApprovalChallenge(input.challengeId)!,
      };
    });
    return tx();
  }

  /**
   * Explicit timeout = DENY sweep for OPEN plan approval challenges (`SEC-002`/`SEC-007`).
   */
  expireOpenPlanApprovals(
    nowIso: string = new Date().toISOString(),
  ): readonly PlanApprovalRecord[] {
    const tx = this.db.transaction((): readonly PlanApprovalRecord[] => {
      const candidates = this.db
        .prepare(
          `SELECT * FROM plan_approvals
           WHERE status = 'OPEN' AND expires_at <= ?
           ORDER BY expires_at ASC, rowid ASC`,
        )
        .all(nowIso) as PlanApprovalRecord[];

      const expired: PlanApprovalRecord[] = [];
      for (const approval of candidates) {
        const res = this.db
          .prepare(
            `UPDATE plan_approvals
             SET status = 'EXPIRED',
                 last_deny_cause = 'timeout_expired_deny',
                 resolved_at = ?
             WHERE challenge_id = ?
               AND status = 'OPEN'
               AND expires_at <= ?`,
          )
          .run(nowIso, approval.challenge_id, nowIso);
        if (res.changes === 0) {
          continue;
        }

        this.appendEventInternal({
          stream: `plan:${approval.plan_id}`,
          runId: null,
          eventType: 'plan.approval_expired_denied',
          fencingToken: null,
          payload: {
            challenge_id: approval.challenge_id,
            plan_id: approval.plan_id,
            spec_hash: approval.spec_hash,
            last_deny_cause: 'timeout_expired_deny',
          },
          createdAt: nowIso,
        });

        expired.push(this.getPlanApprovalChallenge(approval.challenge_id)!);
      }

      return expired;
    });
    return tx();
  }

  /**
   * Imports a validated `PlanSpec` ONLY if backed by an APPROVED `plan_approvals` challenge
   * bound to the exact `spec_hash` (SEC-002).
   */
  importApprovedPlan(input: {
    readonly plan: PlanSpec;
    readonly specHash: ContentHash;
    readonly taskRisks: readonly TaskRiskAssessment[];
    readonly challengeId: string;
    readonly nowIso?: string;
  }): ImportPlanResult {
    const now = input.nowIso ?? new Date().toISOString();
    const tx = this.db.transaction((): ImportPlanResult => {
      const approval = this.getPlanApprovalChallenge(input.challengeId);
      if (approval === null) {
        throw new Error(
          `Plan approval challenge "${input.challengeId}" not found (SEC-002: out-of-band approval required)`,
        );
      }
      if (approval.status !== 'APPROVED') {
        throw new Error(
          `Plan approval challenge "${input.challengeId}" is "${approval.status}", expected "APPROVED" (SEC-002)`,
        );
      }
      if (approval.spec_hash !== input.specHash) {
        throw new Error(
          `Plan approval challenge "${input.challengeId}" spec_hash mismatch: approved "${approval.spec_hash}", submitted "${input.specHash}" (SEC-002)`,
        );
      }
      if (approval.expires_at <= now) {
        throw new Error(
          `Plan approval challenge "${input.challengeId}" expired at ${approval.expires_at} (SEC-002)`,
        );
      }

      const imported = this.importPlan(input.plan, input.specHash, input.taskRisks);
      if (imported.plan.status === 'IMPORTED') {
        this.db
          .prepare(`UPDATE plans SET status = 'APPROVED', updated_at = ? WHERE plan_id = ?`)
          .run(now, imported.plan.plan_id);
      }
      const updatedPlan = this.getPlan(imported.plan.plan_id)!;
      return {
        plan: updatedPlan,
        runs: imported.runs,
        alreadyImported: imported.alreadyImported,
      };
    });
    return tx();
  }

  private hasTableInternal(tableName: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName) as { readonly found: number } | undefined;
    return row !== undefined;
  }

  private syncPlanCardStatusInternal(
    planId: string,
    taskId: string,
    runState: TaskRunState,
    now: string,
    commitSha?: string | null,
  ): void {
    if (!this.hasTableInternal('plan_cards')) return;
    const cardStatus = taskRunStateToCardStatus(runState);
    if (commitSha !== undefined) {
      this.db
        .prepare(
          `UPDATE plan_cards
           SET status = ?,
               commit_sha = COALESCE(?, commit_sha),
               updated_at = ?
           WHERE plan_id = ? AND task_id = ?`,
        )
        .run(cardStatus, commitSha, now, planId, taskId);
    } else {
      this.db
        .prepare(
          `UPDATE plan_cards
           SET status = ?,
               updated_at = ?
           WHERE plan_id = ? AND task_id = ?`,
        )
        .run(cardStatus, now, planId, taskId);
    }
  }

  listPlanCards(planId: string): PlanCardRecord[] {
    return this.db
      .prepare('SELECT * FROM plan_cards WHERE plan_id = ? ORDER BY card_number ASC')
      .all(planId) as PlanCardRecord[];
  }

  getPlanCardByTask(planId: string, taskId: string): PlanCardRecord | null {
    const row = this.db
      .prepare('SELECT * FROM plan_cards WHERE plan_id = ? AND task_id = ?')
      .get(planId, taskId) as PlanCardRecord | undefined;
    return row ?? null;
  }

  getPlanCardByNumber(planId: string, cardNumber: number): PlanCardRecord | null {
    const row = this.db
      .prepare('SELECT * FROM plan_cards WHERE plan_id = ? AND card_number = ?')
      .get(planId, cardNumber) as PlanCardRecord | undefined;
    return row ?? null;
  }

  setPlanCardHandoffNote(input: {
    readonly planId: string;
    readonly taskId: string;
    readonly handoffNote: string;
    readonly commitSha?: string | null;
    readonly branchName?: string | null;
    readonly nowIso?: string;
  }): PlanCardRecord | null {
    const now = input.nowIso ?? new Date().toISOString();
    const normalized = normalizeHandoffNote(input.handoffNote);
    this.db
      .prepare(
        `UPDATE plan_cards
         SET handoff_note = ?,
             commit_sha = COALESCE(?, commit_sha),
             branch_name = COALESCE(?, branch_name),
             updated_at = ?
         WHERE plan_id = ? AND task_id = ?`,
      )
      .run(
        normalized.length > 0 ? normalized : null,
        input.commitSha ?? null,
        input.branchName ?? null,
        now,
        input.planId,
        input.taskId,
      );
    return this.getPlanCardByTask(input.planId, input.taskId);
  }

  /**
   * Returns the ephemeral handoff note (<= 10 lines) of the immediate predecessor card
   * (preferring completed `depends_on` predecessors, otherwise the latest completed card on the
   * same branch).
   */
  getLatestPreviousCardHandoffNote(
    planId: string,
    taskId: string,
  ): { readonly cardNumber: number; readonly taskId: string; readonly handoffNote: string } | null {
    const cards = this.listPlanCards(planId);
    const current = cards.find((c) => c.task_id === taskId);
    if (current === undefined) return null;

    const depIds = new Set<string>(JSON.parse(current.depends_on_json) as string[]);
    const completedWithNotes = cards
      .filter(
        (c) =>
          c.task_id !== taskId &&
          c.status === 'done' &&
          c.handoff_note !== null &&
          c.handoff_note.trim().length > 0,
      )
      .sort((a, b) => b.card_number - a.card_number);

    if (depIds.size > 0) {
      const depCard = completedWithNotes.find((c) => depIds.has(c.task_id));
      if (depCard?.handoff_note) {
        return {
          cardNumber: depCard.card_number,
          taskId: depCard.task_id,
          handoffNote: normalizeHandoffNote(depCard.handoff_note),
        };
      }
    }

    const sameBranchPrev = completedWithNotes.find(
      (c) =>
        c.card_number < current.card_number &&
        (current.branch_name === null || c.branch_name === current.branch_name),
    );
    if (sameBranchPrev?.handoff_note) {
      return {
        cardNumber: sameBranchPrev.card_number,
        taskId: sameBranchPrev.task_id,
        handoffNote: normalizeHandoffNote(sameBranchPrev.handoff_note),
      };
    }

    return null;
  }

  listPlanAnticipatedQuestions(planId: string): PlanAnticipatedQuestionRecord[] {
    return this.db
      .prepare(
        'SELECT * FROM plan_anticipated_questions WHERE plan_id = ? ORDER BY question_index ASC',
      )
      .all(planId) as PlanAnticipatedQuestionRecord[];
  }

  upsertPlanPublicationIntent(input: {
    readonly planId: string;
    readonly branchName: string;
    readonly baseRef: string;
    readonly baseSha: string;
    readonly cardNumbers: readonly number[];
    readonly nowIso?: string;
  }): PlanPublicationRecord {
    const now = input.nowIso ?? new Date().toISOString();
    const tx = this.db.transaction((): PlanPublicationRecord => {
      const existing = this.getPlanPublication(input.planId, input.branchName);
      if (existing !== null) {
        this.db
          .prepare(
            `UPDATE plan_publications
             SET card_numbers_json = ?, updated_at = ?
             WHERE publication_id = ?`,
          )
          .run(JSON.stringify(input.cardNumbers), now, existing.publication_id);
        return this.getPlanPublication(input.planId, input.branchName)!;
      }

      const publicationId = `pub_${generateUlid()}`;
      this.db
        .prepare(
          `INSERT INTO plan_publications (
            publication_id, plan_id, branch_name, base_ref, base_sha,
            card_numbers_json, consolidated_review_status, push_status, pr_status,
            handoff_proposals_emitted, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 'PENDING', 'PENDING', 0, ?, ?)`,
        )
        .run(
          publicationId,
          input.planId,
          input.branchName,
          input.baseRef,
          input.baseSha,
          JSON.stringify(input.cardNumbers),
          now,
          now,
        );

      this.appendEventInternal({
        stream: `plan:${input.planId}`,
        runId: null,
        eventType: 'plan.publication_intent_recorded',
        fencingToken: null,
        payload: {
          publication_id: publicationId,
          plan_id: input.planId,
          branch_name: input.branchName,
          base_ref: input.baseRef,
          base_sha: input.baseSha,
          card_numbers: [...input.cardNumbers],
        },
        createdAt: now,
      });

      return this.getPlanPublication(input.planId, input.branchName)!;
    });
    return tx();
  }

  updatePlanPublication(input: {
    readonly publicationId: string;
    readonly headSha?: string | null;
    readonly consolidatedReviewStatus?: ConsolidatedReviewStatus;
    readonly consolidatedReviewSummary?: string | null;
    readonly pushStatus?: PublicationPushStatus;
    readonly prStatus?: PublicationPrStatus;
    readonly prNumber?: number | null;
    readonly prUrl?: string | null;
    readonly lastError?: string | null;
    readonly eventType?: string;
    readonly eventPayload?: Record<string, unknown>;
    readonly nowIso?: string;
  }): PlanPublicationRecord {
    const now = input.nowIso ?? new Date().toISOString();
    const tx = this.db.transaction((): PlanPublicationRecord => {
      const current = this.db
        .prepare('SELECT * FROM plan_publications WHERE publication_id = ?')
        .get(input.publicationId) as PlanPublicationRecord | undefined;
      if (current === undefined) {
        throw new EntityNotFoundError('PlanPublication', input.publicationId);
      }

      this.db
        .prepare(
          `UPDATE plan_publications
           SET head_sha = ?,
               consolidated_review_status = ?,
               consolidated_review_summary = ?,
               push_status = ?,
               pr_status = ?,
               pr_number = ?,
               pr_url = ?,
               last_error = ?,
               updated_at = ?
           WHERE publication_id = ?`,
        )
        .run(
          input.headSha !== undefined ? input.headSha : current.head_sha,
          input.consolidatedReviewStatus ?? current.consolidated_review_status,
          input.consolidatedReviewSummary !== undefined
            ? input.consolidatedReviewSummary
            : current.consolidated_review_summary,
          input.pushStatus ?? current.push_status,
          input.prStatus ?? current.pr_status,
          input.prNumber !== undefined ? input.prNumber : current.pr_number,
          input.prUrl !== undefined ? input.prUrl : current.pr_url,
          input.lastError !== undefined ? input.lastError : current.last_error,
          now,
          input.publicationId,
        );

      if (input.eventType !== undefined) {
        this.appendEventInternal({
          stream: `plan:${current.plan_id}`,
          runId: null,
          eventType: input.eventType,
          fencingToken: null,
          payload: {
            publication_id: current.publication_id,
            branch_name: current.branch_name,
            ...(input.eventPayload ?? {}),
          },
          createdAt: now,
        });
      }

      return this.db
        .prepare('SELECT * FROM plan_publications WHERE publication_id = ?')
        .get(input.publicationId) as PlanPublicationRecord;
    });
    return tx();
  }

  getPlanPublication(planId: string, branchName: string): PlanPublicationRecord | null {
    const row = this.db
      .prepare('SELECT * FROM plan_publications WHERE plan_id = ? AND branch_name = ?')
      .get(planId, branchName) as PlanPublicationRecord | undefined;
    return row ?? null;
  }

  listPlanPublications(planId: string): PlanPublicationRecord[] {
    return this.db
      .prepare('SELECT * FROM plan_publications WHERE plan_id = ? ORDER BY created_at ASC')
      .all(planId) as PlanPublicationRecord[];
  }

  markPlanCompleted(planId: string, nowIso: string = new Date().toISOString()): PlanRecord | null {
    const tx = this.db.transaction((): PlanRecord | null => {
      const plan = this.getPlan(planId);
      if (plan === null) return null;
      if (plan.status === 'COMPLETED') return plan;
      this.db
        .prepare(`UPDATE plans SET status = 'COMPLETED', updated_at = ? WHERE plan_id = ?`)
        .run(nowIso, planId);
      this.appendEventInternal({
        stream: `plan:${planId}`,
        runId: null,
        eventType: 'plan.completed',
        fencingToken: null,
        payload: { plan_id: planId },
        createdAt: nowIso,
      });
      return this.getPlan(planId);
    });
    return tx();
  }

  /**
   * Emits at most 3 curated memory proposals derived from ephemeral card handoff notes into
   * Memory Box human quarantine (`target_state: 'proposed'`, never auto-activated).
   * Atomic and idempotent per `(planId, branchName)`.
   */
  emitHandoffMemoryProposalsCas(input: {
    readonly planId: string;
    readonly branchName: string;
    readonly candidates: readonly HandoffMemoryCandidate[];
    readonly sourceId?: string;
    readonly nowIso?: string;
  }): readonly string[] {
    const now = input.nowIso ?? new Date().toISOString();
    const tx = this.db.transaction((): readonly string[] => {
      const pub = this.getPlanPublication(input.planId, input.branchName);
      if (pub === null || pub.handoff_proposals_emitted > 0) {
        return [];
      }

      const bounded = input.candidates.slice(0, MAX_MEMORY_CANDIDATES_PER_PLAN);
      if (bounded.length === 0) {
        return [];
      }

      const stream = `plan:${input.planId}`;
      const proposalIds: string[] = [];

      for (const candidate of bounded) {
        const proposalId = generateUlid();
        const eventInfo = this.appendEventInternal({
          stream,
          runId: null,
          eventType: 'rule.proposed',
          fencingToken: null,
          payload: {
            proposal_id: proposalId,
            plan_id: input.planId,
            branch_name: input.branchName,
            card_numbers: [...candidate.card_numbers],
            title: candidate.title,
            target_state: 'proposed',
          },
          createdAt: now,
        });

        const envelope: OutboxEventEnvelope = {
          schema_version: 1,
          event_id: eventInfo.eventId,
          source_id: input.sourceId ?? 'orchestrator',
          stream,
          seq: eventInfo.streamSeq,
          epoch: null,
          occurred_at: now,
          provenance: {
            origin: 'agent',
            integrity: 'unverified',
            taint: 'clean',
            review: 'unreviewed',
            channel: 'uds_orchestrator',
          },
          event_type: 'rule.proposed',
          payload: {
            proposal_id: proposalId,
            title: candidate.title,
            body_md: candidate.body_md,
            scope: 'project',
            authority: 'observation',
            related_paths: [...candidate.related_paths],
            target_state: 'proposed',
          },
        };
        this.appendOutboxInternal(envelope, now);
        proposalIds.push(proposalId);
      }

      this.db
        .prepare(
          `UPDATE plan_publications
           SET handoff_proposals_emitted = ?, updated_at = ?
           WHERE publication_id = ?`,
        )
        .run(proposalIds.length, now, pub.publication_id);

      return proposalIds;
    });
    return tx();
  }

  /**
   * Lists up to 3 curated memory proposal titles emitted for a plan (for the final Telegram card).
   */
  listPlanMemoryProposalTitles(planId: string, limit = 3): readonly string[] {
    const rows = this.db
      .prepare(
        `SELECT envelope_json FROM outbox
         WHERE stream = ? AND event_type = 'rule.proposed'
         ORDER BY outbox_id ASC
         LIMIT ?`,
      )
      .all(`plan:${planId}`, Math.max(0, Math.min(limit, 3))) as Array<{
      readonly envelope_json: string;
    }>;
    const titles: string[] = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.envelope_json) as {
          readonly payload?: { readonly title?: unknown };
        };
        if (typeof parsed.payload?.title === 'string' && parsed.payload.title.trim().length > 0) {
          titles.push(parsed.payload.title.trim());
        }
      } catch {
        // Ignore malformed envelope
      }
    }
    return titles;
  }

  /**
   * Atomic CAS for Telegram "Tentar de novo" on a `BLOCKED_ON_HUMAN` run.
   */
  retryBlockedRunCas(input: {
    readonly runId: string;
    readonly requestedBy: string;
    readonly humanMessageId: string;
    readonly nowIso?: string;
  }): RunActionCasResult {
    const tx = this.db.transaction((): RunActionCasResult => {
      const current = this.getTaskRun(input.runId);
      if (current === null) {
        return { applied: false, reason: 'not_found', run: null };
      }
      if (current.state !== 'BLOCKED_ON_HUMAN') {
        return { applied: false, reason: 'not_actionable', run: current };
      }

      const updated = this.transitionTaskRun({
        runId: current.run_id,
        toState: 'RETRY_QUEUED',
        eventType: 'run.resume_requested',
        eventPayload: {
          requested_by: input.requestedBy,
          human_message_id: input.humanMessageId,
          channel: 'telegram',
        },
        updates: {
          blocked_reason: null,
          last_deny_cause: null,
        },
      });
      return {
        applied: true,
        action: 'retry',
        run: updated,
        affectedRunIds: [updated.run_id],
      };
    });
    return tx();
  }

  /**
   * Atomic CAS for Telegram "Pular card" on a `BLOCKED_ON_HUMAN` run:
   * cancels only this card so independent cards in the plan continue automatically.
   */
  skipBlockedCardCas(input: {
    readonly runId: string;
    readonly requestedBy: string;
    readonly humanMessageId: string;
    readonly nowIso?: string;
  }): RunActionCasResult {
    const now = input.nowIso ?? new Date().toISOString();
    const tx = this.db.transaction((): RunActionCasResult => {
      const current = this.getTaskRun(input.runId);
      if (current === null) {
        return { applied: false, reason: 'not_found', run: null };
      }
      if (current.state !== 'BLOCKED_ON_HUMAN') {
        return { applied: false, reason: 'not_actionable', run: current };
      }

      this.db
        .prepare(
          `UPDATE decisions
           SET status = 'DENIED',
               answered_by = ?,
               human_message_id = ?,
               last_deny_cause = 'human_skipped_card',
               resolved_at = ?
           WHERE run_id = ? AND status = 'OPEN'`,
        )
        .run(input.requestedBy, input.humanMessageId, now, current.run_id);

      const updated = this.transitionTaskRun({
        runId: current.run_id,
        toState: 'CANCELLED',
        eventType: 'card.skipped',
        eventPayload: {
          requested_by: input.requestedBy,
          human_message_id: input.humanMessageId,
          channel: 'telegram',
        },
        updates: {
          blocked_reason: 'Card pulado pelo usuário via Telegram',
          last_deny_cause: 'human_skipped_card',
          completed_at: now,
        },
      });
      return {
        applied: true,
        action: 'skip',
        run: updated,
        affectedRunIds: [updated.run_id],
      };
    });
    return tx();
  }

  /**
   * Atomic CAS for Telegram "Abortar": cancels all remaining non-terminal runs of the plan
   * and marks the plan CANCELLED while preserving already-committed cards on the local branch.
   */
  abortPlanFromRunCas(input: {
    readonly runId: string;
    readonly requestedBy: string;
    readonly humanMessageId: string;
    readonly nowIso?: string;
  }): RunActionCasResult {
    const now = input.nowIso ?? new Date().toISOString();
    const tx = this.db.transaction((): RunActionCasResult => {
      const current = this.getTaskRun(input.runId);
      if (current === null) {
        return { applied: false, reason: 'not_found', run: null };
      }
      const planRuns = this.listTaskRuns(current.plan_id);
      const cancellable = planRuns.filter((r) => CANCELLABLE_TASK_RUN_STATES.has(r.state));
      if (cancellable.length === 0) {
        return { applied: false, reason: 'not_actionable', run: current };
      }

      const affectedRunIds: string[] = [];
      for (const r of cancellable) {
        this.releaseLease(r.run_id);
        this.db
          .prepare(
            `UPDATE decisions
             SET status = 'DENIED',
                 answered_by = ?,
                 human_message_id = ?,
                 last_deny_cause = 'human_aborted_plan',
                 resolved_at = ?
             WHERE run_id = ? AND status = 'OPEN'`,
          )
          .run(input.requestedBy, input.humanMessageId, now, r.run_id);

        this.transitionTaskRun({
          runId: r.run_id,
          toState: 'CANCELLED',
          eventType: 'plan.aborted_by_human',
          eventPayload: {
            requested_by: input.requestedBy,
            human_message_id: input.humanMessageId,
            channel: 'telegram',
          },
          updates: {
            blocked_reason: 'Plano abortado pelo usuário via Telegram',
            last_deny_cause: 'human_aborted_plan',
            completed_at: now,
          },
        });
        affectedRunIds.push(r.run_id);
      }

      this.db
        .prepare(`UPDATE plans SET status = 'CANCELLED', updated_at = ? WHERE plan_id = ?`)
        .run(now, current.plan_id);

      return {
        applied: true,
        action: 'abort',
        run: this.getTaskRun(current.run_id)!,
        affectedRunIds,
      };
    });
    return tx();
  }
}
