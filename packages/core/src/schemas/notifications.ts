import { z } from 'zod';
import {
  TEAM_NOTIFY_MAX_SUMMARY_LENGTH,
  sanitizeNotificationSummary,
} from '../security/notify-sanitizer.js';
import { UlidSchema } from '../ulid.js';
import { IsoUtcDatetimeSchema } from './provenance.js';

export const TEAM_NOTIFY_DEFAULT_LIMIT = 50;
export const TEAM_NOTIFY_MAX_LIMIT = 200;
export const TEAM_NOTIFY_DEFAULT_TTL_HOURS = 168; // 7 days
export const TEAM_NOTIFY_MAX_TTL_HOURS = 720; // 30 days

const NotifyIdentifierSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value.trim() === value && !value.includes('\0') && !/\s/.test(value), {
    message: 'identifier must be trimmed and free of whitespace or NUL bytes',
  });

const OptionalNotifyIdentifierQuerySchema = z.preprocess(
  (value) => (value === undefined || value === '' ? undefined : value),
  NotifyIdentifierSchema.optional(),
);

const BooleanQuerySchema = z.preprocess((value) => {
  if (value === undefined || value === '') {
    return false;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true' || lower === '1') {
      return true;
    }
    if (lower === 'false' || lower === '0') {
      return false;
    }
  }
  return value;
}, z.boolean());

const NotifyLimitQuerySchema = z.preprocess(
  (value) => (value === undefined || value === '' ? TEAM_NOTIFY_DEFAULT_LIMIT : value),
  z.coerce.number().int().min(1).max(TEAM_NOTIFY_MAX_LIMIT),
);

export const SanitizedNotifySummarySchema = z
  .string()
  .min(1)
  .max(TEAM_NOTIFY_MAX_SUMMARY_LENGTH * 2)
  .transform((raw, ctx) => {
    const result = sanitizeNotificationSummary(raw, TEAM_NOTIFY_MAX_SUMMARY_LENGTH);
    if (!result.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: result.error,
      });
      return z.NEVER;
    }
    return result.value;
  });

export const TeamNotificationRecordSchema = z
  .object({
    id: UlidSchema,
    tenant_id: NotifyIdentifierSchema,
    project_id: NotifyIdentifierSchema.nullable(),
    from_principal_id: NotifyIdentifierSchema,
    to_principal_id: NotifyIdentifierSchema,
    summary: z.string().min(1).max(TEAM_NOTIFY_MAX_SUMMARY_LENGTH),
    ref_memory_id: UlidSchema.nullable(),
    urgent: z.boolean(),
    acked_at: IsoUtcDatetimeSchema.nullable(),
    expires_at: IsoUtcDatetimeSchema,
    created_at: IsoUtcDatetimeSchema,
    sender_signature: z.string().min(1).max(256).nullable(),
  })
  .strict();
export type TeamNotificationRecord = z.infer<typeof TeamNotificationRecordSchema>;

/**
 * Request body for `POST /v1/notifications`.
 * Strictly forbids `from_principal_id` / `from` so sender identity is ALWAYS
 * enforced from the authenticated Bearer JWT.
 */
export const SendNotificationBodySchema = z
  .object({
    to_principal_id: NotifyIdentifierSchema,
    summary: SanitizedNotifySummarySchema,
    project_id: NotifyIdentifierSchema.nullable().optional().default(null),
    ref_memory_id: UlidSchema.nullable().optional().default(null),
    urgent: z.boolean().optional().default(false),
    expires_at: IsoUtcDatetimeSchema.optional(),
    ttl_hours: z.number().int().min(1).max(TEAM_NOTIFY_MAX_TTL_HOURS).optional(),
    idempotency_key: UlidSchema.optional(),
    tenant_id: NotifyIdentifierSchema.optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    if (body.expires_at !== undefined && body.ttl_hours !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ttl_hours'],
        message: 'Specify either expires_at or ttl_hours, not both',
      });
    }
  });
export type SendNotificationBody = z.infer<typeof SendNotificationBodySchema>;

export const SendNotificationResponseSchema = z
  .object({
    status: z.enum(['ACCEPTED', 'ALREADY_PROCESSED']),
    id: UlidSchema,
    operation_id: UlidSchema,
    server_seq: z.number().int().min(1),
    notification: TeamNotificationRecordSchema,
  })
  .strict();
export type SendNotificationResponse = z.infer<typeof SendNotificationResponseSchema>;

export const ListNotificationsQuerySchema = z
  .object({
    project_id: OptionalNotifyIdentifierQuerySchema,
    include_acked: BooleanQuerySchema,
    include_expired: BooleanQuerySchema,
    limit: NotifyLimitQuerySchema,
    tenant_id: OptionalNotifyIdentifierQuerySchema,
  })
  .strict();
export type ListNotificationsQuery = z.infer<typeof ListNotificationsQuerySchema>;

export const ListNotificationsResponseSchema = z
  .object({
    as_of: IsoUtcDatetimeSchema,
    tenant_id: NotifyIdentifierSchema,
    notifications: z.array(TeamNotificationRecordSchema),
    has_more: z.boolean(),
  })
  .strict();
export type ListNotificationsResponse = z.infer<typeof ListNotificationsResponseSchema>;

export const AckNotificationBodySchema = z
  .object({
    idempotency_key: UlidSchema.optional(),
    tenant_id: NotifyIdentifierSchema.optional(),
  })
  .strict()
  .optional()
  .default({});
export type AckNotificationBody = z.infer<typeof AckNotificationBodySchema>;

export const AckNotificationResponseSchema = z
  .object({
    status: z.enum(['ACCEPTED', 'ALREADY_PROCESSED']),
    id: UlidSchema,
    operation_id: UlidSchema,
    server_seq: z.number().int().min(1),
    acked_at: IsoUtcDatetimeSchema,
  })
  .strict();
export type AckNotificationResponse = z.infer<typeof AckNotificationResponseSchema>;
