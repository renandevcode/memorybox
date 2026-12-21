import { z } from 'zod';
import {
  CommitShaSchema,
  EventIdSchema,
  GateStatusSchema,
  IsoUtcDatetimeSchema,
  SchemaVersionSchema,
  UlidSchema,
} from './common.js';
import {
  CheckerResultSchema,
  GateIdSchema,
  RiskLevelSchema,
  WorkerQuestionSchema,
} from './plan.js';
import { AuthoritySchema, ProvenanceSchema } from './provenance.js';
import { WorkItemRefSchema } from './work-item.js';

export const OUTBOX_EVENT_TYPES = [
  'work.linked',
  'run.started',
  'attempt.finished',
  'gate.finished',
  'checker.finished',
  'decision.requested',
  'decision.answered',
  'rule.proposed',
  'integration.finished',
  'checkpoint.recorded',
] as const;
export const OutboxEventTypeSchema = z.enum(OUTBOX_EVENT_TYPES);
export type OutboxEventType = z.infer<typeof OutboxEventTypeSchema>;

export const UDS_ORCHESTRATOR_CAPABILITIES = [
  'events:append',
  'context:compile',
  'work:link',
  'notes:capture',
] as const;
export const UdsOrchestratorCapabilitySchema = z.enum(UDS_ORCHESTRATOR_CAPABILITIES);
export type UdsOrchestratorCapability = z.infer<typeof UdsOrchestratorCapabilitySchema>;

export const WorkLinkedPayloadSchema = z.object({
  work_item: WorkItemRefSchema,
  plan_id: z.string().min(1).optional(),
  linked_at: IsoUtcDatetimeSchema.optional(),
});
export type WorkLinkedPayload = z.infer<typeof WorkLinkedPayloadSchema>;

export const RunStartedPayloadSchema = z.object({
  plan_id: z.string().min(1),
  task_id: z.string().min(1),
  run_id: z.string().min(1),
  base_sha: CommitShaSchema,
  work_item_id: UlidSchema.optional(),
});
export type RunStartedPayload = z.infer<typeof RunStartedPayloadSchema>;

export const ATTEMPT_OUTCOMES = [
  'completed',
  'failed',
  'needs_decision',
  'timed_out',
  'cancelled',
] as const;
export const AttemptOutcomeSchema = z.enum(ATTEMPT_OUTCOMES);
export type AttemptOutcome = z.infer<typeof AttemptOutcomeSchema>;

export const AttemptFinishedPayloadSchema = z.object({
  plan_id: z.string().min(1).optional(),
  task_id: z.string().min(1),
  run_id: z.string().min(1),
  attempt_id: z.string().min(1),
  execution_id: z.string().min(1),
  outcome: AttemptOutcomeSchema,
  exit_code: z.number().int().optional(),
  duration_ms: z.number().int().nonnegative(),
  summary: z.string().optional(),
});
export type AttemptFinishedPayload = z.infer<typeof AttemptFinishedPayloadSchema>;

export const GateFinishedPayloadSchema = z.object({
  gate_id: GateIdSchema,
  execution_id: z.string().min(1),
  status: GateStatusSchema,
  exit_code: z.number().int(),
  duration_ms: z.number().int().nonnegative(),
  failure_fingerprints: z.array(z.string().min(1)).default([]),
  config_sha: CommitShaSchema.optional(),
  summary: z.string().optional(),
});
export type GateFinishedPayload = z.infer<typeof GateFinishedPayloadSchema>;

export const CheckerFinishedPayloadSchema = z.object({
  execution_id: z.string().min(1),
  checker_provider: z.string().min(1),
  checker_model: z.string().min(1).optional(),
  result: CheckerResultSchema,
});
export type CheckerFinishedPayload = z.infer<typeof CheckerFinishedPayloadSchema>;

export const DecisionRequestedPayloadSchema = z.object({
  decision_id: z.string().min(1),
  question: WorkerQuestionSchema,
  risk_level: RiskLevelSchema,
  expires_at: IsoUtcDatetimeSchema.optional(),
});
export type DecisionRequestedPayload = z.infer<typeof DecisionRequestedPayloadSchema>;

export const DECISION_SCOPES = ['work_item', 'project', 'org'] as const;
export const DecisionScopeSchema = z.enum(DECISION_SCOPES);
export type DecisionScope = z.infer<typeof DecisionScopeSchema>;

export const DecisionAnsweredPayloadSchema = z.object({
  decision_id: z.string().min(1),
  chosen_option_id: z.string().min(1),
  answered_by: z.string().min(1),
  human_message_id: z.string().min(1),
  scope: DecisionScopeSchema.default('work_item'),
  reusable: z.boolean().default(false),
  raw_text: z.string().optional(),
});
export type DecisionAnsweredPayload = z.infer<typeof DecisionAnsweredPayloadSchema>;

export const RULE_PROPOSAL_SCOPES = ['personal', 'project', 'org'] as const;
export const RuleProposalScopeSchema = z.enum(RULE_PROPOSAL_SCOPES);
export type RuleProposalScope = z.infer<typeof RuleProposalScopeSchema>;

export const RuleProposedPayloadSchema = z.object({
  proposal_id: EventIdSchema,
  source_decision_id: z.string().min(1).optional(),
  title: z.string().min(1),
  body_md: z.string().min(1),
  scope: RuleProposalScopeSchema.default('project'),
  authority: AuthoritySchema.default('convention'),
  related_paths: z.array(z.string().min(1)).default([]),
  target_state: z.literal('proposed').default('proposed'),
  human_message_id: z.string().min(1).optional(),
});
export type RuleProposedPayload = z.infer<typeof RuleProposedPayloadSchema>;

export const INTEGRATION_STATUSES = ['integrated', 'aborted', 'conflict'] as const;
export const IntegrationStatusSchema = z.enum(INTEGRATION_STATUSES);
export type IntegrationStatus = z.infer<typeof IntegrationStatusSchema>;

export const IntegrationFinishedPayloadSchema = z.object({
  integration_id: z.string().min(1),
  expected_head: CommitShaSchema,
  candidate_commit: CommitShaSchema,
  target_ref: z.string().min(1),
  status: IntegrationStatusSchema.default('integrated'),
});
export type IntegrationFinishedPayload = z.infer<typeof IntegrationFinishedPayloadSchema>;

export const CheckpointRecordedPayloadSchema = z.object({
  work_item_id: UlidSchema,
  checkpoint_id: EventIdSchema,
  summary: z.string().min(1),
  branch: z.string().min(1).optional(),
  head_sha: CommitShaSchema.optional(),
  next_steps: z.array(z.string().min(1)).default([]),
});
export type CheckpointRecordedPayload = z.infer<typeof CheckpointRecordedPayloadSchema>;

const OutboxEventBaseFields = {
  schema_version: SchemaVersionSchema,
  event_id: EventIdSchema,
  source_id: z.string().min(1),
  stream: z.string().min(1),
  seq: z.number().int().min(1),
  epoch: z.number().int().nonnegative().nullable(),
  occurred_at: IsoUtcDatetimeSchema,
  fencing_token: z.number().int().nonnegative().optional(),
  snapshot_id: z.string().min(1).optional(),
  provenance: ProvenanceSchema,
} as const;

export const OutboxEventEnvelopeSchema = z.discriminatedUnion('event_type', [
  z.object({
    ...OutboxEventBaseFields,
    event_type: z.literal('work.linked'),
    payload: WorkLinkedPayloadSchema,
  }),
  z.object({
    ...OutboxEventBaseFields,
    event_type: z.literal('run.started'),
    payload: RunStartedPayloadSchema,
  }),
  z.object({
    ...OutboxEventBaseFields,
    event_type: z.literal('attempt.finished'),
    payload: AttemptFinishedPayloadSchema,
  }),
  z.object({
    ...OutboxEventBaseFields,
    event_type: z.literal('gate.finished'),
    payload: GateFinishedPayloadSchema,
  }),
  z.object({
    ...OutboxEventBaseFields,
    event_type: z.literal('checker.finished'),
    payload: CheckerFinishedPayloadSchema,
  }),
  z.object({
    ...OutboxEventBaseFields,
    event_type: z.literal('decision.requested'),
    payload: DecisionRequestedPayloadSchema,
  }),
  z.object({
    ...OutboxEventBaseFields,
    event_type: z.literal('decision.answered'),
    payload: DecisionAnsweredPayloadSchema,
  }),
  z.object({
    ...OutboxEventBaseFields,
    event_type: z.literal('rule.proposed'),
    payload: RuleProposedPayloadSchema,
  }),
  z.object({
    ...OutboxEventBaseFields,
    event_type: z.literal('integration.finished'),
    payload: IntegrationFinishedPayloadSchema,
  }),
  z.object({
    ...OutboxEventBaseFields,
    event_type: z.literal('checkpoint.recorded'),
    payload: CheckpointRecordedPayloadSchema,
  }),
]);
export type OutboxEventEnvelope = z.infer<typeof OutboxEventEnvelopeSchema>;

export const EVENT_RECEIPT_STATUSES = ['accepted', 'duplicate', 'rejected'] as const;
export const EventReceiptStatusSchema = z.enum(EVENT_RECEIPT_STATUSES);
export type EventReceiptStatus = z.infer<typeof EventReceiptStatusSchema>;

export const EventReceiptSchema = z.object({
  schema_version: SchemaVersionSchema.default(1),
  event_id: EventIdSchema,
  status: EventReceiptStatusSchema,
  persisted_sequence: z.number().int().nonnegative(),
  projected_sequence: z.number().int().nonnegative(),
  reason: z.string().min(1).optional(),
});
export type EventReceipt = z.infer<typeof EventReceiptSchema>;
