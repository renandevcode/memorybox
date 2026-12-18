import { z } from 'zod';
import { EpistemicTypeSchema } from '../enums.js';
import { UlidSchema } from '../ulid.js';
import { SyncSharedScopeSchema, type SyncSharedScope } from './sync.js';

export const QUICK_CAPTURE_MAX_TEXT_LENGTH = 8_000;
export const QUICK_CAPTURE_MAX_URL_LENGTH = 1_000;
export const QUICK_CAPTURE_DEFAULT_TITLE_MAX_CHARS = 120;
export const QUICK_CAPTURE_MAX_SUMMARY_CHARS = 280;

export const QUICK_CAPTURE_SOURCES = [
  'apple-shortcuts',
  'pwa-share',
  'mobile-http',
  'api',
] as const;
export const QuickCaptureSourceSchema = z.enum(QUICK_CAPTURE_SOURCES);
export type QuickCaptureSource = z.infer<typeof QuickCaptureSourceSchema>;

const CaptureIdentifierSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value.trim() === value && !value.includes('\0'), {
    message: 'identifier must be trimmed and free of NUL bytes',
  });

const SafeHttpUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(QUICK_CAPTURE_MAX_URL_LENGTH)
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return false;
        }
        if (parsed.username.length > 0 || parsed.password.length > 0) {
          return false;
        }
        return true;
      } catch {
        return false;
      }
    },
    {
      message: 'url must be a valid http:// or https:// URL without embedded credentials',
    },
  );

function truncateSingleLine(input: string, maxChars: number): string {
  const normalized = input.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  if (maxChars <= 1) {
    return normalized.slice(0, Math.max(0, maxChars));
  }
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Deterministically derives a concise note title from free-form text (or normalizes
 * an explicit title), stripping common Markdown heading/list prefixes.
 */
export function deriveNoteTitle(
  text: string,
  explicitTitle?: string,
  maxChars = QUICK_CAPTURE_DEFAULT_TITLE_MAX_CHARS,
): string {
  if (explicitTitle !== undefined) {
    const cleaned = truncateSingleLine(explicitTitle, 200);
    if (cleaned.length > 0) {
      return cleaned;
    }
  }

  const lines = text
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^#{1,6}\s+/, '')
        .replace(/^>\s+/, '')
        .replace(/^[-*+]\s+/, '')
        .trim(),
    )
    .filter((line) => line.length > 0 && !line.startsWith('```'));

  const candidate = lines[0] ?? text;
  const derived = truncateSingleLine(candidate, Math.min(200, Math.max(1, maxChars)));
  return derived.length > 0 ? derived : 'Quick note';
}

/**
 * Deterministically derives a compact 1-line summary (<= 280 chars) from Markdown body,
 * falling back to title if body has no extractable text.
 */
export function deriveNoteSummary(bodyMd: string, fallbackTitle: string): string {
  const lines = bodyMd
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^#{1,6}\s+/, '')
        .replace(/^>\s+/, '')
        .replace(/^[-*+]\s+/, '')
        .trim(),
    )
    .filter((line) => line.length > 0 && !line.startsWith('```'));

  const candidate = lines[0] ?? fallbackTitle;
  const result = truncateSingleLine(candidate, QUICK_CAPTURE_MAX_SUMMARY_CHARS);
  return result.length > 0
    ? result
    : truncateSingleLine(fallbackTitle, QUICK_CAPTURE_MAX_SUMMARY_CHARS);
}

export const QuickCaptureNoteBodySchema = z
  .object({
    text: z.string().trim().min(1).max(QUICK_CAPTURE_MAX_TEXT_LENGTH),
    title: z.string().trim().min(1).max(200).optional(),
    url: SafeHttpUrlSchema.optional(),
    scope: SyncSharedScopeSchema.optional(),
    project_id: CaptureIdentifierSchema.nullable().optional(),
    epistemic_type: EpistemicTypeSchema.optional().default('observation'),
    related_paths: z.array(z.string().trim().min(1).max(500)).max(50).optional().default([]),
    source: QuickCaptureSourceSchema.optional().default('mobile-http'),
    idempotency_key: UlidSchema.optional(),
    tenant_id: CaptureIdentifierSchema.optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    const hasProjectId = body.project_id !== undefined && body.project_id !== null;
    if (body.scope === 'project' && !hasProjectId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['project_id'],
        message: 'project_id is required when scope is project',
      });
    }
    if (body.scope === 'org' && hasProjectId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['project_id'],
        message: 'project_id must be null or omitted when scope is org',
      });
    }
  });
export type QuickCaptureNoteBody = z.infer<typeof QuickCaptureNoteBodySchema>;

export function resolveQuickCaptureScope(body: QuickCaptureNoteBody): SyncSharedScope {
  if (body.scope !== undefined) {
    return body.scope;
  }
  return body.project_id !== undefined && body.project_id !== null ? 'project' : 'org';
}

export const QuickCaptureNoteResponseSchema = z
  .object({
    status: z.enum(['ACCEPTED', 'ALREADY_PROCESSED']),
    id: UlidSchema,
    operation_id: UlidSchema,
    server_seq: z.number().int().min(1),
    scope: SyncSharedScopeSchema,
    project_id: CaptureIdentifierSchema.nullable(),
    epistemic_type: EpistemicTypeSchema,
    lifecycle: z.literal('proposed'),
    requires_human_approval: z.literal(true),
    title: z.string().trim().min(1).max(200),
  })
  .strict();
export type QuickCaptureNoteResponse = z.infer<typeof QuickCaptureNoteResponseSchema>;
