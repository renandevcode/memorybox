import { z } from 'zod';
import { EpistemicTypeSchema, LifecycleSchema, OriginSchema } from '../enums.js';
import { SignedLeaseSchema } from '../security/lease.js';
import { TEAM_NOTIFY_MAX_SUMMARY_LENGTH } from '../security/notify-sanitizer.js';
import { UlidSchema } from '../ulid.js';
import { SanitizedNotifySummarySchema } from './notifications.js';
import { CommitShaSchema, IsoUtcDatetimeSchema } from './provenance.js';

export const SYNC_OPERATION_TYPES = [
  'PROPOSE_ITEM',
  'SUPERSEDE_ITEM',
  'SEND_NOTIFY',
  'ACK_NOTIFY',
] as const;
export const SyncOperationTypeSchema = z.enum(SYNC_OPERATION_TYPES);
export type SyncOperationType = z.infer<typeof SyncOperationTypeSchema>;

export const SYNC_EVENT_TYPES = [
  ...SYNC_OPERATION_TYPES,
  'CONFLICT_CONTESTED',
  'APPROVE_ITEM',
  'REJECT_ITEM',
  'RESOLVE_CONTESTED',
] as const;
export const SyncEventTypeSchema = z.enum(SYNC_EVENT_TYPES);
export type SyncEventType = z.infer<typeof SyncEventTypeSchema>;

/** Sync Hub accepts only shared scopes (`project` | `org`), never `personal` (Invariant 3). */
export const SYNC_SHARED_SCOPES = ['project', 'org'] as const;
export const SyncSharedScopeSchema = z.enum(SYNC_SHARED_SCOPES);
export type SyncSharedScope = z.infer<typeof SyncSharedScopeSchema>;

export const SYNC_PUSH_STATUSES = [
  'ACCEPTED',
  'ALREADY_PROCESSED',
  'CONFLICT_CONTESTED',
  'UNAUTHORIZED_REVOKED',
] as const;
export const SyncPushStatusSchema = z.enum(SYNC_PUSH_STATUSES);
export type SyncPushStatus = z.infer<typeof SyncPushStatusSchema>;

export const SYNC_PULL_DEFAULT_LIMIT = 100;
export const SYNC_PULL_MAX_LIMIT = 500;
export { TEAM_NOTIFY_MAX_SUMMARY_LENGTH };
export const TEAM_NOTIFY_DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const TEAM_NOTIFY_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const SyncIdentifierSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value.trim() === value && !value.includes('\0'), {
    message: 'identifier must be trimmed and free of NUL bytes',
  });

const SharedItemPayloadObjectSchema = z
  .object({
    scope: SyncSharedScopeSchema,
    project_id: SyncIdentifierSchema.nullable().optional().default(null),
    epistemic_type: EpistemicTypeSchema,
    origin: OriginSchema.default('agent'),
    title: z.string().trim().min(1).max(200),
    summary: z.string().trim().min(1).max(280),
    body_md: z.string().min(1),
    valid_from: IsoUtcDatetimeSchema.optional(),
    valid_to: IsoUtcDatetimeSchema.nullable().optional().default(null),
    related_paths: z.array(z.string().trim().min(1).max(500)).max(200).optional().default([]),
    commit_sha: CommitShaSchema.nullable().optional().default(null),
    source_ref: z.string().trim().min(1).max(500),
    session_id: SyncIdentifierSchema.nullable().optional().default(null),
  })
  .strict();

function refineSharedItemPayload(
  payload: {
    scope: SyncSharedScope;
    project_id: string | null;
    valid_from?: string | undefined;
    valid_to: string | null;
  },
  ctx: z.RefinementCtx,
): void {
  if (payload.scope === 'project' && payload.project_id === null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['project_id'],
      message: 'project_id is required when scope is project',
    });
  }
  if (payload.scope === 'org' && payload.project_id !== null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['project_id'],
      message: 'project_id must be null when scope is org',
    });
  }
  if (
    payload.valid_to !== null &&
    payload.valid_from !== undefined &&
    Date.parse(payload.valid_to) < Date.parse(payload.valid_from)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['valid_to'],
      message: 'valid_to must be greater than or equal to valid_from',
    });
  }
}

export const ProposeItemPayloadSchema =
  SharedItemPayloadObjectSchema.superRefine(refineSharedItemPayload);
export type ProposeItemPayload = z.infer<typeof ProposeItemPayloadSchema>;

export const SupersedeItemPayloadSchema = SharedItemPayloadObjectSchema.extend({
  replacement_id: UlidSchema,
})
  .strict()
  .superRefine(refineSharedItemPayload);
export type SupersedeItemPayload = z.infer<typeof SupersedeItemPayloadSchema>;

export const SendNotifyPayloadSchema = z
  .object({
    to_principal_id: SyncIdentifierSchema,
    summary: SanitizedNotifySummarySchema,
    project_id: SyncIdentifierSchema.nullable().optional().default(null),
    ref_memory_id: UlidSchema.nullable().optional().default(null),
    urgent: z.boolean().optional().default(false),
    expires_at: IsoUtcDatetimeSchema.optional(),
  })
  .strict();
export type SendNotifyPayload = z.infer<typeof SendNotifyPayloadSchema>;

export const AckNotifyPayloadSchema = z.object({}).strict().default({});
export type AckNotifyPayload = z.infer<typeof AckNotifyPayloadSchema>;

const SyncPushEnvelopeBaseShape = {
  operation_id: UlidSchema,
  tenant_id: SyncIdentifierSchema,
  device_id: SyncIdentifierSchema,
  entity_id: UlidSchema,
  expected_version: z.number().int().min(0),
  policy_version_seen: z.number().int().min(1),
};

const ProposeItemEnvelopeSchema = z
  .object({
    ...SyncPushEnvelopeBaseShape,
    operation_type: z.literal('PROPOSE_ITEM'),
    payload: ProposeItemPayloadSchema,
  })
  .strict();

const SupersedeItemEnvelopeSchema = z
  .object({
    ...SyncPushEnvelopeBaseShape,
    expected_version: z.number().int().min(1),
    operation_type: z.literal('SUPERSEDE_ITEM'),
    payload: SupersedeItemPayloadSchema,
  })
  .strict();

const SendNotifyEnvelopeSchema = z
  .object({
    ...SyncPushEnvelopeBaseShape,
    expected_version: z.literal(0),
    operation_type: z.literal('SEND_NOTIFY'),
    payload: SendNotifyPayloadSchema,
  })
  .strict();

const AckNotifyEnvelopeSchema = z
  .object({
    ...SyncPushEnvelopeBaseShape,
    expected_version: z.literal(1),
    operation_type: z.literal('ACK_NOTIFY'),
    payload: AckNotifyPayloadSchema.optional().default({}),
  })
  .strict();

export const SyncPushEnvelopeSchema = z
  .discriminatedUnion('operation_type', [
    ProposeItemEnvelopeSchema,
    SupersedeItemEnvelopeSchema,
    SendNotifyEnvelopeSchema,
    AckNotifyEnvelopeSchema,
  ])
  .superRefine((envelope, ctx) => {
    if (
      envelope.operation_type === 'SUPERSEDE_ITEM' &&
      envelope.payload.replacement_id === envelope.entity_id
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['payload', 'replacement_id'],
        message: 'replacement_id must differ from entity_id',
      });
    }
  });

export type SyncPushEnvelope = z.infer<typeof SyncPushEnvelopeSchema>;

export const SyncPushAcceptedResponseSchema = z
  .object({
    status: z.literal('ACCEPTED'),
    operation_id: UlidSchema,
    entity_id: UlidSchema,
    server_seq: z.number().int().min(1),
    resulting_version: z.number().int().min(1),
    lifecycle: LifecycleSchema.optional(),
    replacement_id: UlidSchema.optional(),
  })
  .strict();
export type SyncPushAcceptedResponse = z.infer<typeof SyncPushAcceptedResponseSchema>;

export const SyncPushAlreadyProcessedResponseSchema = z
  .object({
    status: z.literal('ALREADY_PROCESSED'),
    operation_id: UlidSchema,
    entity_id: UlidSchema,
    server_seq: z.number().int().min(1),
    resulting_version: z.number().int().min(1),
  })
  .strict();
export type SyncPushAlreadyProcessedResponse = z.infer<
  typeof SyncPushAlreadyProcessedResponseSchema
>;

export const SyncPushConflictResponseSchema = z
  .object({
    status: z.literal('CONFLICT_CONTESTED'),
    code: z.literal('CONFLICT_CONTESTED'),
    operation_id: UlidSchema,
    entity_id: UlidSchema,
    server_seq: z.number().int().min(1),
    expected_version: z.number().int().min(0),
    current_version: z.number().int().min(1),
    lifecycle: z.literal('contested').optional(),
    message: z.string().min(1),
  })
  .strict();
export type SyncPushConflictResponse = z.infer<typeof SyncPushConflictResponseSchema>;

export const SyncPushUnauthorizedRevokedResponseSchema = z
  .object({
    status: z.literal('UNAUTHORIZED_REVOKED').optional(),
    code: z.literal('UNAUTHORIZED_REVOKED'),
    message: z.string().min(1),
  })
  .strict();
export type SyncPushUnauthorizedRevokedResponse = z.infer<
  typeof SyncPushUnauthorizedRevokedResponseSchema
>;

export const SyncPushResponseSchema = z.union([
  SyncPushAcceptedResponseSchema,
  SyncPushAlreadyProcessedResponseSchema,
  SyncPushConflictResponseSchema,
  SyncPushUnauthorizedRevokedResponseSchema,
]);
export type SyncPushResponse = z.infer<typeof SyncPushResponseSchema>;

const SafeNonNegativeIntQuerySchema = z.preprocess(
  (value) => (value === undefined || value === '' ? 0 : value),
  z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
);

const OptionalPositiveIntQuerySchema = z.preprocess(
  (value) => (value === undefined || value === '' ? undefined : value),
  z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
);

const PullLimitQuerySchema = z.preprocess(
  (value) => (value === undefined || value === '' ? SYNC_PULL_DEFAULT_LIMIT : value),
  z.coerce.number().int().min(1).max(SYNC_PULL_MAX_LIMIT),
);

export const SyncPullQuerySchema = z
  .object({
    since_seq: SafeNonNegativeIntQuerySchema,
    acl_version: OptionalPositiveIntQuerySchema,
    limit: PullLimitQuerySchema,
    tenant_id: SyncIdentifierSchema.optional(),
  })
  .strict();
export type SyncPullQuery = z.infer<typeof SyncPullQuerySchema>;

export const SyncPullEventSchema = z
  .object({
    server_seq: z.number().int().min(1),
    operation_id: z.string().min(1),
    tenant_id: SyncIdentifierSchema,
    project_id: SyncIdentifierSchema.nullable(),
    entity_id: z.string().min(1),
    actor_id: SyncIdentifierSchema,
    device_id: SyncIdentifierSchema,
    operation_type: z.string().min(1),
    expected_version: z.number().int().min(0),
    resulting_version: z.number().int().min(1),
    payload: z.record(z.unknown()),
    provenance: z.record(z.unknown()),
    created_at: IsoUtcDatetimeSchema,
  })
  .strict();
export type SyncPullEvent = z.infer<typeof SyncPullEventSchema>;

export const SyncPullResponseSchema = z
  .object({
    events: z.array(SyncPullEventSchema),
    next_cursor: z.number().int().min(0),
    has_more: z.boolean(),
    acl_version: z.number().int().min(1),
    lease: SignedLeaseSchema,
  })
  .strict();
export type SyncPullResponse = z.infer<typeof SyncPullResponseSchema>;
