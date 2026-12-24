import {
  DecisionScopeSchema,
  ProvenanceIntegritySchema,
  ProvenanceOriginSchema,
  ProvenanceReviewSchema,
  ProvenanceTaintSchema,
} from '@memorybox/contracts';
import { z } from 'zod';
import { UlidSchema } from '../ulid.js';
import { CommitShaSchema, IsoUtcDatetimeSchema } from './provenance.js';

export const WORK_ITEM_STATUSES = ['active', 'paused', 'completed', 'archived', 'aliased'] as const;
export const WorkItemStatusSchema = z.enum(WORK_ITEM_STATUSES);
export type WorkItemStatus = z.infer<typeof WorkItemStatusSchema>;

export const WORK_ITEM_LEASE_OWNERS = ['human', 'orchestrator'] as const;
export const WorkItemLeaseOwnerSchema = z.enum(WORK_ITEM_LEASE_OWNERS);
export type WorkItemLeaseOwner = z.infer<typeof WorkItemLeaseOwnerSchema>;

export const WorkItemRecordSchema = z.object({
  work_item_id: UlidSchema,
  workspace_id: z.string().min(1),
  repo_id: z.string().min(1),
  epoch: z.number().int().nonnegative(),
  title: z.string().trim().min(1).max(240),
  touches_paths: z.array(z.string().min(1)).default([]),
  status: WorkItemStatusSchema,
  lease_owner: WorkItemLeaseOwnerSchema.nullable(),
  lease_run_id: z.string().min(1).nullable(),
  alias_of: UlidSchema.nullable(),
  created_at: IsoUtcDatetimeSchema,
  updated_at: IsoUtcDatetimeSchema,
});
export type WorkItemRecord = z.infer<typeof WorkItemRecordSchema>;

export const WORK_CHECKPOINT_SOURCES = [
  'interactive_hook',
  'explicit_handoff',
  'orchestrator_outbox',
  'manual',
] as const;
export const WorkCheckpointSourceSchema = z.enum(WORK_CHECKPOINT_SOURCES);
export type WorkCheckpointSource = z.infer<typeof WorkCheckpointSourceSchema>;

export const WorkCheckpointDecisionSchema = z.object({
  decision_id: z.string().min(1),
  chosen_option_id: z.string().min(1),
  scope: DecisionScopeSchema.default('work_item'),
  reusable: z.boolean().default(false),
  answered_by: z.string().min(1).optional(),
  human_message_id: z.string().min(1).optional(),
  recorded_at: IsoUtcDatetimeSchema,
});
export type WorkCheckpointDecision = z.infer<typeof WorkCheckpointDecisionSchema>;

export const WorkCheckpointRecordSchema = z.object({
  checkpoint_id: z.string().min(1),
  work_item_id: UlidSchema,
  revision: z.number().int().min(1),
  source: WorkCheckpointSourceSchema,
  provider: z.string().min(1),
  base_commit: CommitShaSchema.nullable(),
  workspace_digest: z.string().min(1).nullable(),
  objective: z.string().trim().min(1).max(600),
  verified: z.array(z.string().min(1)).default([]),
  changes: z.array(z.string().min(1)).default([]),
  pending: z.array(z.string().min(1)).default([]),
  decisions: z.array(WorkCheckpointDecisionSchema).default([]),
  next_action: z.string().trim().min(1).max(320).nullable(),
  conflict_flag: z.boolean().default(false),
  created_at: IsoUtcDatetimeSchema,
});
export type WorkCheckpointRecord = z.infer<typeof WorkCheckpointRecordSchema>;

export const WorkCheckpointSummarySchema = z.object({
  work_item_id: UlidSchema,
  title: z.string().trim().min(1).max(240),
  epoch: z.number().int().nonnegative(),
  lease_owner: WorkItemLeaseOwnerSchema.nullable(),
  checkpoint_id: z.string().min(1),
  revision: z.number().int().min(1),
  source: WorkCheckpointSourceSchema,
  provider: z.string().min(1),
  base_commit: CommitShaSchema.nullable(),
  objective: z.string().trim().min(1).max(600),
  verified: z.array(z.string().min(1)).default([]),
  changes: z.array(z.string().min(1)).default([]),
  pending: z.array(z.string().min(1)).default([]),
  decisions: z.array(WorkCheckpointDecisionSchema).default([]),
  next_action: z.string().trim().min(1).max(320).nullable(),
  conflict_flag: z.boolean().default(false),
  created_at: IsoUtcDatetimeSchema,
});
export type WorkCheckpointSummary = z.infer<typeof WorkCheckpointSummarySchema>;

export const IngestedEventRecordSchema = z.object({
  source_id: z.string().min(1),
  event_id: z.string().min(1),
  persisted_seq: z.number().int().min(1),
  projected_seq: z.number().int().min(1).nullable(),
  stream: z.string().min(1),
  seq: z.number().int().min(1),
  event_type: z.string().min(1),
  work_item_id: UlidSchema.nullable(),
  derived_origin: ProvenanceOriginSchema,
  derived_integrity: ProvenanceIntegritySchema,
  derived_taint: ProvenanceTaintSchema,
  derived_review: ProvenanceReviewSchema,
  payload_json: z.string(),
  persisted_at: IsoUtcDatetimeSchema,
  projected_at: IsoUtcDatetimeSchema.nullable(),
});
export type IngestedEventRecord = z.infer<typeof IngestedEventRecordSchema>;

// UDS RPC: work.link
export const WorkLinkInputSchema = z
  .object({
    work_item_id: UlidSchema.optional(),
    workspace_id: z.string().trim().min(1).optional(),
    repo_path: z.string().trim().min(1).optional(),
    repo_id: z.string().trim().min(1).optional(),
    title: z.string().trim().min(1).max(240),
    touches_paths: z.array(z.string().trim().min(1)).optional(),
    status: WorkItemStatusSchema.optional(),
    lease_owner: WorkItemLeaseOwnerSchema.nullable().optional(),
    lease_run_id: z.string().trim().min(1).nullable().optional(),
    alias_of: UlidSchema.nullable().optional(),
    force_lease: z.boolean().optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    if (input.repo_path === undefined && input.repo_id === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['repo_path'],
        message: 'work.link requires either "repo_path" or "repo_id"',
      });
    }
  });
export type WorkLinkInput = z.infer<typeof WorkLinkInputSchema>;

export const WorkLinkOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  created: z.boolean(),
  lease_conflict: z.boolean(),
  work_item: WorkItemRecordSchema,
});
export type WorkLinkOutput = z.infer<typeof WorkLinkOutputSchema>;

// UDS RPC: work.checkpoint
export const WorkCheckpointInputSchema = z
  .object({
    work_item_id: UlidSchema.optional(),
    workspace_id: z.string().trim().min(1).optional(),
    repo_path: z.string().trim().min(1).optional(),
    repo_id: z.string().trim().min(1).optional(),
    title: z.string().trim().min(1).max(240).optional(),
    source: WorkCheckpointSourceSchema.optional(),
    provider: z.string().trim().min(1).max(80).optional(),
    base_commit: CommitShaSchema.nullable().optional(),
    workspace_digest: z.string().trim().min(1).max(128).nullable().optional(),
    objective: z.string().trim().min(1).max(600),
    verified: z.array(z.string().trim().min(1)).optional(),
    changes: z.array(z.string().trim().min(1)).optional(),
    pending: z.array(z.string().trim().min(1)).optional(),
    decisions: z.array(WorkCheckpointDecisionSchema).optional(),
    next_action: z.string().trim().min(1).max(320).nullable().optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    if (
      input.work_item_id === undefined &&
      input.repo_path === undefined &&
      input.repo_id === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['work_item_id'],
        message: 'work.checkpoint requires "work_item_id", "repo_path", or "repo_id"',
      });
    }
  });
export type WorkCheckpointInput = z.infer<typeof WorkCheckpointInputSchema>;

export const WorkCheckpointOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  lease_conflict: z.boolean(),
  work_item: WorkItemRecordSchema,
  checkpoint: WorkCheckpointRecordSchema,
});
export type WorkCheckpointOutput = z.infer<typeof WorkCheckpointOutputSchema>;

// UDS RPC: notes.capture (SEC-003: personal notes can never declare binding policy/decision authority)
export const NOTES_CAPTURE_ALLOWED_AUTHORITIES = ['observation', 'convention'] as const;
export const NotesCaptureAuthoritySchema = z.enum(NOTES_CAPTURE_ALLOWED_AUTHORITIES);
export type NotesCaptureAuthority = z.infer<typeof NotesCaptureAuthoritySchema>;

export const NotesCaptureInputSchema = z
  .object({
    text: z.string().trim().min(1).max(16_000),
    title: z.string().trim().min(1).max(200).optional(),
    repo_path: z.string().trim().min(1).optional(),
    project_id: z.string().trim().min(1).max(200).optional(),
    source_ref: z.string().trim().min(1).max(240).optional(),
    related_paths: z.array(z.string().trim().min(1)).optional(),
    anchor: z.string().trim().min(1).max(240).optional(),
    authority: NotesCaptureAuthoritySchema.optional(),
    audience: z.array(z.string().trim().min(1).max(64)).optional(),
    channel: z.string().trim().min(1).max(64).optional(),
    human_message_id: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
export type NotesCaptureInput = z.infer<typeof NotesCaptureInputSchema>;

export const NotesCaptureOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  id: UlidSchema,
  scope: z.literal('personal'),
  lifecycle: z.literal('active'),
  title: z.string().min(1),
  summary: z.string().min(1),
  file_path: z.string().min(1),
  redacted: z.boolean(),
  redaction_count: z.number().int().nonnegative(),
});
export type NotesCaptureOutput = z.infer<typeof NotesCaptureOutputSchema>;
