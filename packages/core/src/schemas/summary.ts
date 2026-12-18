import { z } from 'zod';
import { EpistemicTypeSchema, LifecycleSchema, OriginSchema, ScopeSchema } from '../enums.js';
import { DomainError, err, ok, type Result } from '../result.js';
import { CommitShaSchema, IsoUtcDatetimeSchema } from './provenance.js';
import { SyncSharedScopeSchema } from './sync.js';

export const SUMMARY_DEFAULT_MAX_COMMITS = 200;
export const SUMMARY_MAX_COMMITS = 500;
export const SUMMARY_DEFAULT_LIMIT = 100;
export const SUMMARY_MAX_LIMIT = 500;

export const SUMMARY_APPROVED_EPISTEMIC_TYPES = ['decision', 'gotcha', 'constraint'] as const;
export const SummaryApprovedEpistemicTypeSchema = z.enum(SUMMARY_APPROVED_EPISTEMIC_TYPES);
export type SummaryApprovedEpistemicType = z.infer<typeof SummaryApprovedEpistemicTypeSchema>;

export const GIT_REMOTE_PROVIDERS = ['github', 'gitlab', 'bitbucket', 'unknown'] as const;
export const GitRemoteProviderSchema = z.enum(GIT_REMOTE_PROVIDERS);
export type GitRemoteProvider = z.infer<typeof GitRemoteProviderSchema>;

export const CO_AUTHOR_KINDS = ['ai', 'human'] as const;
export const CoAuthorKindSchema = z.enum(CO_AUTHOR_KINDS);
export type CoAuthorKind = z.infer<typeof CoAuthorKindSchema>;

const RELATIVE_WINDOW_REGEX = /^(\d{1,5})([hdw])$/i;
const CALENDAR_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|([+-])(\d{2}):(\d{2}))$/;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/**
 * Deterministic, fail-closed date / relative-window parser for `mb summary --since/--until`
 * and `GET /v1/summary`. Accepts:
 *   - Relative windows: `24h`, `7d`, `14d`, `2w`
 *   - Calendar dates: `YYYY-MM-DD` (`00:00:00.000Z` for `since`, `23:59:59.999Z` for `until`)
 *   - ISO-8601 timestamps with explicit `Z` or `±HH:MM` offset
 */
export function parseSummaryDateBoundary(
  raw: string,
  boundary: 'since' | 'until',
  now: Date = new Date(),
): Result<string, DomainError> {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 64 ||
    trimmed.startsWith('-') ||
    trimmed.includes('\0')
  ) {
    return err(
      new DomainError(
        'VALIDATION_ERROR',
        `Invalid ${boundary} value "${raw}": expected YYYY-MM-DD, ISO-8601 UTC timestamp, or relative window (e.g. 7d, 14d, 24h, 2w)`,
      ),
    );
  }

  const relativeMatch = RELATIVE_WINDOW_REGEX.exec(trimmed);
  if (relativeMatch !== null) {
    const amount = Number.parseInt(relativeMatch[1] ?? '', 10);
    const unit = (relativeMatch[2] ?? '').toLowerCase();
    let ms = 0;
    if (unit === 'h') {
      if (!Number.isSafeInteger(amount) || amount < 1 || amount > 87_600) {
        return err(
          new DomainError(
            'VALIDATION_ERROR',
            `Invalid ${boundary} relative hours "${trimmed}": expected 1h..87600h`,
          ),
        );
      }
      ms = amount * 60 * 60 * 1000;
    } else if (unit === 'd') {
      if (!Number.isSafeInteger(amount) || amount < 1 || amount > 3_650) {
        return err(
          new DomainError(
            'VALIDATION_ERROR',
            `Invalid ${boundary} relative days "${trimmed}": expected 1d..3650d`,
          ),
        );
      }
      ms = amount * 24 * 60 * 60 * 1000;
    } else if (unit === 'w') {
      if (!Number.isSafeInteger(amount) || amount < 1 || amount > 520) {
        return err(
          new DomainError(
            'VALIDATION_ERROR',
            `Invalid ${boundary} relative weeks "${trimmed}": expected 1w..520w`,
          ),
        );
      }
      ms = amount * 7 * 24 * 60 * 60 * 1000;
    }
    const targetMs = now.getTime() - ms;
    if (!Number.isFinite(targetMs)) {
      return err(new DomainError('VALIDATION_ERROR', `Invalid ${boundary} timestamp`));
    }
    return ok(new Date(targetMs).toISOString());
  }

  const dateMatch = CALENDAR_DATE_REGEX.exec(trimmed);
  if (dateMatch !== null) {
    const year = Number.parseInt(dateMatch[1] ?? '', 10);
    const month = Number.parseInt(dateMatch[2] ?? '', 10);
    const day = Number.parseInt(dateMatch[3] ?? '', 10);
    if (!isValidCalendarDate(year, month, day)) {
      return err(
        new DomainError('VALIDATION_ERROR', `Invalid calendar date "${trimmed}" for ${boundary}`),
      );
    }
    const suffix = boundary === 'since' ? 'T00:00:00.000Z' : 'T23:59:59.999Z';
    return ok(`${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}${suffix}`);
  }

  const isoMatch = ISO_DATETIME_REGEX.exec(trimmed);
  if (isoMatch !== null) {
    const year = Number.parseInt(isoMatch[1] ?? '', 10);
    const month = Number.parseInt(isoMatch[2] ?? '', 10);
    const day = Number.parseInt(isoMatch[3] ?? '', 10);
    const hour = Number.parseInt(isoMatch[4] ?? '', 10);
    const minute = Number.parseInt(isoMatch[5] ?? '', 10);
    const second = Number.parseInt(isoMatch[6] ?? '', 10);

    if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
      return err(
        new DomainError(
          'VALIDATION_ERROR',
          `Invalid ISO-8601 timestamp "${trimmed}" for ${boundary}`,
        ),
      );
    }

    if (isoMatch[7] !== 'Z') {
      const tzHour = Number.parseInt(isoMatch[9] ?? '', 10);
      const tzMin = Number.parseInt(isoMatch[10] ?? '', 10);
      if (tzHour > 23 || tzMin > 59) {
        return err(
          new DomainError(
            'VALIDATION_ERROR',
            `Invalid timezone offset in "${trimmed}" for ${boundary}`,
          ),
        );
      }
    }

    const parsedMs = Date.parse(trimmed);
    if (Number.isNaN(parsedMs)) {
      return err(
        new DomainError(
          'VALIDATION_ERROR',
          `Invalid ISO-8601 timestamp "${trimmed}" for ${boundary}`,
        ),
      );
    }
    return ok(new Date(parsedMs).toISOString());
  }

  return err(
    new DomainError(
      'VALIDATION_ERROR',
      `Invalid ${boundary} value "${raw}": expected YYYY-MM-DD, ISO-8601 UTC timestamp, or relative window (e.g. 7d, 14d, 24h, 2w)`,
    ),
  );
}

export interface SummaryWindowInput {
  readonly since: string;
  readonly until?: string;
  readonly now?: Date;
}

export interface ResolvedSummaryWindow {
  readonly since: string;
  readonly until: string;
}

export function resolveSummaryWindow(
  input: SummaryWindowInput,
): Result<ResolvedSummaryWindow, DomainError> {
  const now = input.now ?? new Date();
  const sinceRes = parseSummaryDateBoundary(input.since, 'since', now);
  if (!sinceRes.ok) {
    return sinceRes;
  }

  let untilIso: string;
  if (input.until !== undefined) {
    const untilRes = parseSummaryDateBoundary(input.until, 'until', now);
    if (!untilRes.ok) {
      return untilRes;
    }
    untilIso = untilRes.value;
  } else {
    untilIso = now.toISOString();
  }

  if (Date.parse(sinceRes.value) > Date.parse(untilIso)) {
    return err(
      new DomainError(
        'VALIDATION_ERROR',
        `Invalid summary window: "since" (${sinceRes.value}) must be earlier than or equal to "until" (${untilIso})`,
      ),
    );
  }

  return ok({ since: sinceRes.value, until: untilIso });
}

export const GitRemoteInfoSchema = z.object({
  provider: GitRemoteProviderSchema,
  web_base_url: z.string().url().nullable(),
  owner: z.string().min(1).nullable(),
  repo: z.string().min(1).nullable(),
});
export type GitRemoteInfo = z.infer<typeof GitRemoteInfoSchema>;

export const CoAuthorEntrySchema = z.object({
  name: z.string().min(1).max(200),
  email: z.string().min(1).max(200),
  kind: CoAuthorKindSchema,
});
export type CoAuthorEntry = z.infer<typeof CoAuthorEntrySchema>;

export const CoAuthorshipGroupSchema = z.object({
  name: z.string().min(1).max(200),
  email: z.string().min(1).max(200),
  kind: CoAuthorKindSchema,
  commit_count: z.number().int().positive(),
  commit_shas: z.array(z.string().min(7).max(40)),
});
export type CoAuthorshipGroup = z.infer<typeof CoAuthorshipGroupSchema>;

export const PrReferenceSchema = z.object({
  number: z.number().int().positive(),
  ref: z.string().min(2).max(32),
  url: z.string().url().nullable(),
});
export type PrReference = z.infer<typeof PrReferenceSchema>;

export const SummaryCommitSchema = z.object({
  sha: CommitShaSchema,
  short_sha: z.string().min(7).max(12),
  authored_at: IsoUtcDatetimeSchema,
  committed_at: IsoUtcDatetimeSchema,
  author_name: z.string().min(1).max(200),
  author_email: z.string().max(200),
  subject: z.string().max(400),
  co_authors: z.array(CoAuthorEntrySchema),
  pr_refs: z.array(PrReferenceSchema),
  commit_url: z.string().url().nullable(),
});
export type SummaryCommit = z.infer<typeof SummaryCommitSchema>;

export const GitEvidenceSummarySchema = z.object({
  is_git_repo: z.boolean(),
  has_head: z.boolean(),
  branch: z.string().min(1).nullable(),
  head_sha: CommitShaSchema.nullable(),
  remote: GitRemoteInfoSchema,
  commits: z.array(SummaryCommitSchema),
  co_authors: z.array(CoAuthorshipGroupSchema),
  pr_refs: z.array(PrReferenceSchema),
  truncated: z.boolean(),
  warnings: z.array(z.string().min(1)),
});
export type GitEvidenceSummary = z.infer<typeof GitEvidenceSummarySchema>;

export const SummaryApprovedItemSchema = z.object({
  id: z.string().min(1).max(200),
  scope: ScopeSchema,
  project_id: z.string().min(1).nullable(),
  epistemic_type: SummaryApprovedEpistemicTypeSchema,
  lifecycle: z.literal('active'),
  origin: OriginSchema,
  title: z.string().min(1).max(240),
  summary: z.string().min(1).max(320),
  commit_sha: CommitShaSchema.nullable(),
  related_paths: z.array(z.string().min(1)),
  valid_from: IsoUtcDatetimeSchema,
  updated_at: IsoUtcDatetimeSchema,
  approved_at: IsoUtcDatetimeSchema.nullable(),
  approved_by: z.string().min(1).nullable(),
  matched_commit_shas: z.array(z.string().min(7).max(40)),
});
export type SummaryApprovedItem = z.infer<typeof SummaryApprovedItemSchema>;

export const SummaryReviewAuditStatsSchema = z.object({
  approved: z.number().int().nonnegative(),
  rejected: z.number().int().nonnegative(),
  conflict_contested: z.number().int().nonnegative(),
  resolve_contested: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});
export type SummaryReviewAuditStats = z.infer<typeof SummaryReviewAuditStatsSchema>;

export const SummaryReviewAuditEntrySchema = z.object({
  id: z.string().min(1),
  item_id: z.string().min(1),
  item_title: z.string().min(1).max(240).nullable(),
  epistemic_type: EpistemicTypeSchema.nullable(),
  action: z.enum(['approve', 'reject', 'conflict_contested', 'resolve_contested']),
  actor_id: z.string().min(1),
  actor_kind: z.enum(['human', 'system']),
  previous_lifecycle: LifecycleSchema,
  new_lifecycle: LifecycleSchema,
  reason: z.string().max(400).nullable(),
  created_at: IsoUtcDatetimeSchema,
});
export type SummaryReviewAuditEntry = z.infer<typeof SummaryReviewAuditEntrySchema>;

export const SummaryReceiptStatsSchema = z.object({
  total_receipts: z.number().int().nonnegative(),
  unique_sessions: z.number().int().nonnegative(),
  by_agent: z.record(z.number().int().nonnegative()),
  avg_token_count: z.number().int().nonnegative(),
  max_token_count: z.number().int().nonnegative(),
});
export type SummaryReceiptStats = z.infer<typeof SummaryReceiptStatsSchema>;

export const SummaryLedgerCountsSchema = z.object({
  PROPOSE_ITEM: z.number().int().nonnegative(),
  SUPERSEDE_ITEM: z.number().int().nonnegative(),
  APPROVE_ITEM: z.number().int().nonnegative(),
  REJECT_ITEM: z.number().int().nonnegative(),
  CONFLICT_CONTESTED: z.number().int().nonnegative(),
  RESOLVE_CONTESTED: z.number().int().nonnegative(),
  SEND_NOTIFY: z.number().int().nonnegative(),
  ACK_NOTIFY: z.number().int().nonnegative(),
  other: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});
export type SummaryLedgerCounts = z.infer<typeof SummaryLedgerCountsSchema>;

export const SummaryLedgerEventSchema = z.object({
  server_seq: z.number().int().positive(),
  operation_id: z.string().min(1),
  operation_type: z.string().min(1),
  entity_id: z.string().min(1),
  project_id: z.string().min(1).nullable(),
  actor_id: z.string().min(1),
  expected_version: z.number().int().nonnegative(),
  resulting_version: z.number().int().nonnegative(),
  created_at: IsoUtcDatetimeSchema,
  title: z.string().max(240).nullable().optional(),
  epistemic_type: EpistemicTypeSchema.nullable().optional(),
  lifecycle: LifecycleSchema.nullable().optional(),
  replaces_id: z.string().min(1).nullable().optional(),
  commit_sha: CommitShaSchema.nullable().optional(),
  reason: z.string().max(400).nullable().optional(),
  conflict_reason: z.string().max(400).nullable().optional(),
});
export type SummaryLedgerEvent = z.infer<typeof SummaryLedgerEventSchema>;

// Sync Hub: GET /v1/summary
const TeamSummaryLimitQuerySchema = z.preprocess((raw) => {
  if (raw === undefined || raw === '') {
    return SUMMARY_DEFAULT_LIMIT;
  }
  if (typeof raw === 'number') {
    return raw;
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    return Number.parseInt(raw.trim(), 10);
  }
  return raw;
}, z.number().int().min(1).max(SUMMARY_MAX_LIMIT));

export const TeamSummaryQuerySchema = z
  .object({
    since: z.string().trim().min(1).max(64),
    until: z.string().trim().min(1).max(64).optional(),
    project_id: z.string().trim().min(1).max(200).optional(),
    limit: TeamSummaryLimitQuerySchema.default(SUMMARY_DEFAULT_LIMIT),
  })
  .strict();
export type TeamSummaryQuery = z.infer<typeof TeamSummaryQuerySchema>;

export const TeamSummaryApprovedItemSchema = SummaryApprovedItemSchema.extend({
  scope: SyncSharedScopeSchema,
});
export type TeamSummaryApprovedItem = z.infer<typeof TeamSummaryApprovedItemSchema>;

export const TeamSummaryResponseSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  tenant_id: z.string().min(1),
  project_id: z.string().min(1).nullable(),
  since: IsoUtcDatetimeSchema,
  until: IsoUtcDatetimeSchema,
  approved_items: z.array(TeamSummaryApprovedItemSchema),
  approved_items_truncated: z.boolean(),
  ledger_counts: SummaryLedgerCountsSchema,
  ledger_events: z.array(SummaryLedgerEventSchema),
  ledger_events_truncated: z.boolean(),
});
export type TeamSummaryResponse = z.infer<typeof TeamSummaryResponseSchema>;
