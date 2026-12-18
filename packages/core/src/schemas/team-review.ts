import { z } from 'zod';
import { EpistemicTypeSchema, LifecycleSchema, OriginSchema } from '../enums.js';
import { UlidSchema } from '../ulid.js';
import {
  ReviewQueueLifecycleSchema,
  ReviewScopeFilterSchema,
  ReviewStatusFilterSchema,
} from './mcp.js';
import { CommitShaSchema, IsoUtcDatetimeSchema } from './provenance.js';
import { SyncSharedScopeSchema } from './sync.js';

export const TEAM_REVIEW_DEFAULT_LIMIT = 50;
export const TEAM_REVIEW_MAX_LIMIT = 200;
export const TEAM_REVIEW_MAX_CONFLICTS_PER_ITEM = 10;

export const CONFLICT_RESOLUTION_STRATEGIES = [
  'keep_current',
  'apply_conflict_event',
  'replace_content',
] as const;
export const ConflictResolutionStrategySchema = z.enum(CONFLICT_RESOLUTION_STRATEGIES);
export type ConflictResolutionStrategy = z.infer<typeof ConflictResolutionStrategySchema>;

export const TEAM_REVIEW_ACTIONS = ['APPROVE_ITEM', 'RESOLVE_CONTESTED', 'REJECT_ITEM'] as const;
export const TeamReviewActionSchema = z.enum(TEAM_REVIEW_ACTIONS);
export type TeamReviewAction = z.infer<typeof TeamReviewActionSchema>;

const ReviewIdentifierSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value.trim() === value && !value.includes('\0') && !/\s/.test(value), {
    message: 'identifier must be trimmed and free of whitespace or NUL bytes',
  });

const OptionalTrimmedStringQuerySchema = z.preprocess(
  (value) => (value === undefined || value === '' ? undefined : value),
  ReviewIdentifierSchema.optional(),
);

const ReviewLimitQuerySchema = z.preprocess(
  (value) => (value === undefined || value === '' ? TEAM_REVIEW_DEFAULT_LIMIT : value),
  z.coerce.number().int().min(1).max(TEAM_REVIEW_MAX_LIMIT),
);

const ReviewScopeQuerySchema = z.preprocess(
  (value) => (value === undefined || value === '' ? 'all' : value),
  ReviewScopeFilterSchema,
);

const ReviewStatusQuerySchema = z.preprocess(
  (value) => (value === undefined || value === '' ? 'all' : value),
  ReviewStatusFilterSchema,
);

export const TeamReviewQueueQuerySchema = z
  .object({
    project_id: OptionalTrimmedStringQuerySchema,
    scope: ReviewScopeQuerySchema,
    status: ReviewStatusQuerySchema,
    limit: ReviewLimitQuerySchema,
    tenant_id: OptionalTrimmedStringQuerySchema,
  })
  .strict();
export type TeamReviewQueueQuery = z.infer<typeof TeamReviewQueueQuerySchema>;

export const TeamReviewConflictEventSchema = z
  .object({
    server_seq: z.number().int().min(1),
    operation_id: z.string().min(1),
    entity_id: z.string().min(1),
    actor_id: z.string().min(1),
    device_id: z.string().min(1),
    expected_version: z.number().int().min(0),
    resulting_version: z.number().int().min(1),
    requested_operation_type: z.string().min(1).nullable(),
    previous_lifecycle: LifecycleSchema.nullable(),
    conflict_reason: z.string().min(1).nullable(),
    incoming_title: z.string().min(1).nullable(),
    incoming_summary: z.string().min(1).nullable(),
    incoming_replacement_id: z.string().min(1).nullable(),
    created_at: IsoUtcDatetimeSchema,
  })
  .strict();
export type TeamReviewConflictEvent = z.infer<typeof TeamReviewConflictEventSchema>;

export const TeamReviewItemSnapshotSchema = z
  .object({
    id: z.string().min(1),
    tenant_id: z.string().min(1),
    project_id: z.string().min(1).nullable(),
    scope: SyncSharedScopeSchema,
    epistemic_type: EpistemicTypeSchema,
    lifecycle: LifecycleSchema,
    origin: OriginSchema,
    title: z.string().min(1).max(200),
    summary: z.string().min(1).max(280),
    body_md: z.string().min(1),
    valid_from: IsoUtcDatetimeSchema,
    valid_to: IsoUtcDatetimeSchema.nullable(),
    replaces_id: z.string().min(1).nullable(),
    related_paths: z.array(z.string().min(1)),
    commit_sha: CommitShaSchema.nullable(),
    provenance: z.record(z.unknown()),
    approved_by: z.string().min(1).nullable(),
    approved_at: IsoUtcDatetimeSchema.nullable(),
    version: z.number().int().min(1),
    content_hash: z.string().min(1),
    updated_at: IsoUtcDatetimeSchema,
  })
  .strict();
export type TeamReviewItemSnapshot = z.infer<typeof TeamReviewItemSnapshotSchema>;

export const TeamReviewQueueItemSchema = TeamReviewItemSnapshotSchema.extend({
  lifecycle: ReviewQueueLifecycleSchema,
  conflicts: z.array(TeamReviewConflictEventSchema),
}).strict();
export type TeamReviewQueueItem = z.infer<typeof TeamReviewQueueItemSchema>;

export const TeamReviewQueueResponseSchema = z
  .object({
    as_of: IsoUtcDatetimeSchema,
    tenant_id: z.string().min(1),
    items: z.array(TeamReviewQueueItemSchema),
    has_more: z.boolean(),
  })
  .strict();
export type TeamReviewQueueResponse = z.infer<typeof TeamReviewQueueResponseSchema>;

export const TeamReviewContentOverrideSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    summary: z.string().trim().min(1).max(280),
    body_md: z.string().min(1),
    related_paths: z.array(z.string().trim().min(1).max(500)).max(200).optional(),
    valid_to: IsoUtcDatetimeSchema.nullable().optional(),
  })
  .strict();
export type TeamReviewContentOverride = z.infer<typeof TeamReviewContentOverrideSchema>;

export const TeamReviewApproveBodySchema = z
  .object({
    expected_version: z.number().int().min(1),
    operation_id: UlidSchema.optional(),
    reason: z.string().trim().min(1).max(500).optional(),
    resolve_conflict: z.boolean().optional().default(false),
    resolution_strategy: ConflictResolutionStrategySchema.optional(),
    conflict_event_seq: z.number().int().min(1).optional(),
    override: TeamReviewContentOverrideSchema.optional(),
    tenant_id: ReviewIdentifierSchema.optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    if (body.resolve_conflict && body.resolution_strategy === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['resolution_strategy'],
        message: 'resolution_strategy is required when resolve_conflict is true',
      });
    }

    if (!body.resolve_conflict && body.resolution_strategy !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['resolution_strategy'],
        message: 'resolution_strategy is only allowed when resolve_conflict is true',
      });
    }

    if (body.resolution_strategy === 'apply_conflict_event') {
      if (body.conflict_event_seq === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['conflict_event_seq'],
          message:
            'conflict_event_seq is required when resolution_strategy is apply_conflict_event',
        });
      }
      if (body.override !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['override'],
          message: 'override is only allowed when resolution_strategy is replace_content',
        });
      }
    } else if (body.resolution_strategy === 'replace_content') {
      if (body.override === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['override'],
          message: 'override is required when resolution_strategy is replace_content',
        });
      }
      if (body.conflict_event_seq !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['conflict_event_seq'],
          message:
            'conflict_event_seq is only allowed when resolution_strategy is apply_conflict_event',
        });
      }
    } else {
      if (body.conflict_event_seq !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['conflict_event_seq'],
          message:
            'conflict_event_seq is only allowed when resolution_strategy is apply_conflict_event',
        });
      }
      if (body.override !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['override'],
          message: 'override is only allowed when resolution_strategy is replace_content',
        });
      }
    }
  });
export type TeamReviewApproveBody = z.infer<typeof TeamReviewApproveBodySchema>;

export const TeamReviewApproveResponseSchema = z
  .object({
    as_of: IsoUtcDatetimeSchema,
    status: z.enum(['APPROVED', 'ALREADY_PROCESSED']),
    action: z.enum(['APPROVE_ITEM', 'RESOLVE_CONTESTED']),
    server_seq: z.number().int().min(1),
    operation_id: z.string().min(1),
    item: TeamReviewItemSnapshotSchema,
    superseded_item: TeamReviewItemSnapshotSchema.nullable(),
    resolution_strategy: ConflictResolutionStrategySchema.optional(),
  })
  .strict();
export type TeamReviewApproveResponse = z.infer<typeof TeamReviewApproveResponseSchema>;

export const TeamReviewRejectBodySchema = z
  .object({
    expected_version: z.number().int().min(1),
    operation_id: UlidSchema.optional(),
    reason: z.string().trim().min(1).max(500).optional(),
    tenant_id: ReviewIdentifierSchema.optional(),
  })
  .strict();
export type TeamReviewRejectBody = z.infer<typeof TeamReviewRejectBodySchema>;

export const TeamReviewRejectResponseSchema = z
  .object({
    as_of: IsoUtcDatetimeSchema,
    status: z.enum(['REJECTED', 'ALREADY_PROCESSED']),
    action: z.literal('REJECT_ITEM'),
    server_seq: z.number().int().min(1),
    operation_id: z.string().min(1),
    item: TeamReviewItemSnapshotSchema,
    reason: z.string().nullable(),
  })
  .strict();
export type TeamReviewRejectResponse = z.infer<typeof TeamReviewRejectResponseSchema>;
