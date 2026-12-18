import {
  CommitShaSchema,
  SUMMARY_APPROVED_EPISTEMIC_TYPES,
  resolveSummaryWindow,
  scanTextForSecrets,
  type EpistemicType,
  type Lifecycle,
  type Origin,
  type SummaryLedgerCounts,
  type SummaryLedgerEvent,
  type SyncSharedScope,
  type TeamSummaryApprovedItem,
  type TeamSummaryQuery,
  type TeamSummaryResponse,
} from '@memorybox/core';
import type { AuthorizedSession } from '../auth/session.js';
import type { PgPoolClientLike } from '../db/types.js';
import { SyncRequestError } from '../errors.js';

interface ApprovedItemRow {
  id: string;
  scope: SyncSharedScope;
  project_id: string | null;
  epistemic_type: 'decision' | 'gotcha' | 'constraint';
  lifecycle: 'active';
  origin: Origin;
  title: string;
  summary: string;
  commit_sha: string | null;
  related_paths: readonly string[] | null;
  valid_from: Date | string;
  updated_at: Date | string;
  approved_at: Date | string | null;
  approved_by: string | null;
}

interface LedgerCountRow {
  operation_type: string;
  cnt: string | number;
}

interface LedgerEventRow {
  server_seq: string | number;
  operation_id: string;
  operation_type: string;
  entity_id: string;
  project_id: string | null;
  actor_id: string;
  expected_version: number;
  resulting_version: number;
  payload_json: Record<string, unknown> | null;
  created_at: Date | string;
}

// Explicit tenant_id predicate is redundant with RLS on purpose (defense in depth).
// SEND_NOTIFY / ACK_NOTIFY events are strictly scoped to sender/recipient, matching
// PULL_EVENTS_SQL so private colleague notices never leak into team summaries.
const PRIVACY_PREDICATE_SQL = `
  (
    operation_type NOT IN ('SEND_NOTIFY', 'ACK_NOTIFY')
    OR actor_id = nullif(current_setting('app.principal_id', true), '')
    OR payload_json->>'to_principal_id' = nullif(current_setting('app.principal_id', true), '')
    OR payload_json->>'from_principal_id' = nullif(current_setting('app.principal_id', true), '')
  )
`;

const SELECT_LEDGER_COUNTS_SQL = `
SELECT operation_type, COUNT(*)::int AS cnt
FROM memory_events
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND created_at >= $1::timestamptz
  AND created_at <= $2::timestamptz
  AND ($3::text IS NULL OR project_id = $3::text)
  AND ${PRIVACY_PREDICATE_SQL}
GROUP BY operation_type
`;

const SELECT_LEDGER_EVENTS_SQL = `
SELECT
  server_seq, operation_id, operation_type, entity_id, project_id,
  actor_id, expected_version, resulting_version, payload_json, created_at
FROM memory_events
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND created_at >= $1::timestamptz
  AND created_at <= $2::timestamptz
  AND ($3::text IS NULL OR project_id = $3::text)
  AND ${PRIVACY_PREDICATE_SQL}
ORDER BY server_seq DESC
LIMIT $4
`;

const SELECT_APPROVED_ITEMS_SQL = `
SELECT
  id, scope, project_id, epistemic_type, lifecycle, origin,
  title, summary, commit_sha, related_paths, valid_from, updated_at,
  approved_at, approved_by
FROM memory_items
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND lifecycle = 'active'
  AND epistemic_type = ANY($4::text[])
  AND approved_at IS NOT NULL
  AND approved_at >= $1::timestamptz
  AND approved_at <= $2::timestamptz
  AND ($3::text IS NULL OR project_id = $3::text)
ORDER BY approved_at DESC, id DESC
LIMIT $5
`;

function toIsoString(raw: Date | string): string {
  return raw instanceof Date ? raw.toISOString() : new Date(raw).toISOString();
}

function parseSafePositiveInt(raw: string | number, field: string): number {
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${field} is not a positive safe integer.`);
  }
  return value;
}

function sanitizeFactualText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (normalized.length === 0) {
    return null;
  }
  // Defense in depth: never echo accidental credentials in summary responses.
  const scan = scanTextForSecrets(normalized, 'summary_field');
  if (!scan.clean) {
    return '[REDACTED]';
  }
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(0, maxLength - 3))}...`;
}

function readEpistemicType(value: unknown): EpistemicType | null {
  if (
    value === 'observation' ||
    value === 'proposal' ||
    value === 'decision' ||
    value === 'constraint' ||
    value === 'gotcha'
  ) {
    return value;
  }
  return null;
}

function readLifecycle(value: unknown): Lifecycle | null {
  if (
    value === 'proposed' ||
    value === 'active' ||
    value === 'superseded' ||
    value === 'expired' ||
    value === 'contested' ||
    value === 'rejected'
  ) {
    return value;
  }
  return null;
}

function readCommitSha(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim().toLowerCase();
  return CommitShaSchema.safeParse(trimmed).success ? trimmed : null;
}

function buildLedgerCounts(rows: readonly LedgerCountRow[]): SummaryLedgerCounts {
  const counts: {
    PROPOSE_ITEM: number;
    SUPERSEDE_ITEM: number;
    APPROVE_ITEM: number;
    REJECT_ITEM: number;
    CONFLICT_CONTESTED: number;
    RESOLVE_CONTESTED: number;
    SEND_NOTIFY: number;
    ACK_NOTIFY: number;
    other: number;
    total: number;
  } = {
    PROPOSE_ITEM: 0,
    SUPERSEDE_ITEM: 0,
    APPROVE_ITEM: 0,
    REJECT_ITEM: 0,
    CONFLICT_CONTESTED: 0,
    RESOLVE_CONTESTED: 0,
    SEND_NOTIFY: 0,
    ACK_NOTIFY: 0,
    other: 0,
    total: 0,
  };

  for (const row of rows) {
    const n = Math.max(0, Number(row.cnt) || 0);
    counts.total += n;
    switch (row.operation_type) {
      case 'PROPOSE_ITEM':
        counts.PROPOSE_ITEM += n;
        break;
      case 'SUPERSEDE_ITEM':
        counts.SUPERSEDE_ITEM += n;
        break;
      case 'APPROVE_ITEM':
        counts.APPROVE_ITEM += n;
        break;
      case 'REJECT_ITEM':
        counts.REJECT_ITEM += n;
        break;
      case 'CONFLICT_CONTESTED':
        counts.CONFLICT_CONTESTED += n;
        break;
      case 'RESOLVE_CONTESTED':
        counts.RESOLVE_CONTESTED += n;
        break;
      case 'SEND_NOTIFY':
        counts.SEND_NOTIFY += n;
        break;
      case 'ACK_NOTIFY':
        counts.ACK_NOTIFY += n;
        break;
      default:
        counts.other += n;
        break;
    }
  }

  return counts;
}

function mapLedgerEventRow(row: LedgerEventRow): SummaryLedgerEvent {
  const payload =
    row.payload_json !== null && typeof row.payload_json === 'object' ? row.payload_json : {};

  // Strictly project factual metadata only — never forward raw body_md, incoming_payload,
  // provenance_json secrets, or arbitrary notification free-text.
  const isNotify = row.operation_type === 'SEND_NOTIFY' || row.operation_type === 'ACK_NOTIFY';
  const title = isNotify ? null : sanitizeFactualText(payload['title'], 240);
  const epistemicType = isNotify ? null : readEpistemicType(payload['epistemic_type']);
  const lifecycle = isNotify ? null : readLifecycle(payload['lifecycle']);
  const replacesId =
    !isNotify &&
    typeof payload['replaces_id'] === 'string' &&
    payload['replaces_id'].trim().length > 0
      ? payload['replaces_id'].trim()
      : null;
  const commitSha = isNotify ? null : readCommitSha(payload['commit_sha']);
  const reason = isNotify ? null : sanitizeFactualText(payload['reason'], 400);
  const conflictReason =
    row.operation_type === 'CONFLICT_CONTESTED'
      ? sanitizeFactualText(payload['conflict_reason'], 400)
      : null;

  return {
    server_seq: parseSafePositiveInt(row.server_seq, 'memory_events.server_seq'),
    operation_id: row.operation_id,
    operation_type: row.operation_type,
    entity_id: row.entity_id,
    project_id: row.project_id,
    actor_id: row.actor_id,
    expected_version: row.expected_version,
    resulting_version: row.resulting_version,
    created_at: toIsoString(row.created_at),
    ...(title !== null ? { title } : {}),
    ...(epistemicType !== null ? { epistemic_type: epistemicType } : {}),
    ...(lifecycle !== null ? { lifecycle } : {}),
    ...(replacesId !== null ? { replaces_id: replacesId } : {}),
    ...(commitSha !== null ? { commit_sha: commitSha } : {}),
    ...(reason !== null ? { reason } : {}),
    ...(conflictReason !== null ? { conflict_reason: conflictReason } : {}),
  };
}

function mapApprovedItemRow(row: ApprovedItemRow): TeamSummaryApprovedItem {
  const safeTitle = sanitizeFactualText(row.title, 240) ?? '[REDACTED]';
  const safeSummary = sanitizeFactualText(row.summary, 320) ?? '[REDACTED]';

  return {
    id: row.id,
    scope: row.scope,
    project_id: row.project_id,
    epistemic_type: row.epistemic_type,
    lifecycle: 'active',
    origin: row.origin,
    title: safeTitle,
    summary: safeSummary,
    commit_sha: readCommitSha(row.commit_sha),
    related_paths: Array.isArray(row.related_paths) ? [...row.related_paths] : [],
    valid_from: toIsoString(row.valid_from),
    updated_at: toIsoString(row.updated_at),
    approved_at: row.approved_at !== null ? toIsoString(row.approved_at) : null,
    approved_by: row.approved_by,
    matched_commit_shas: [],
  };
}

/**
 * Deterministic, tenant-isolated sprint evidence summary over the Sync Hub Ledger
 * (`memory_events`) and approved active memory items (`memory_items`).
 * Must run inside a READ ONLY tenant transaction authorized for `READ`.
 */
export async function executeTeamSummary(
  client: PgPoolClientLike,
  session: AuthorizedSession,
  query: TeamSummaryQuery,
  now: Date,
): Promise<TeamSummaryResponse> {
  const windowRes = resolveSummaryWindow({
    since: query.since,
    until: query.until,
    now,
  });
  if (!windowRes.ok) {
    throw new SyncRequestError('INVALID_REQUEST', 400, windowRes.error.message);
  }

  const { since, until } = windowRes.value;
  const projectId = query.project_id ?? null;
  const limit = query.limit;

  // Execute sequentially on the single transaction client (pg@9 forbids concurrent client.query calls).
  const countsRes = await client.query<LedgerCountRow>(SELECT_LEDGER_COUNTS_SQL, [
    since,
    until,
    projectId,
  ]);
  const eventsRes = await client.query<LedgerEventRow>(SELECT_LEDGER_EVENTS_SQL, [
    since,
    until,
    projectId,
    limit + 1,
  ]);
  const approvedRes = await client.query<ApprovedItemRow>(SELECT_APPROVED_ITEMS_SQL, [
    since,
    until,
    projectId,
    [...SUMMARY_APPROVED_EPISTEMIC_TYPES],
    limit + 1,
  ]);

  const ledgerEventsTruncated = eventsRes.rows.length > limit;
  const ledgerEvents = (
    ledgerEventsTruncated ? eventsRes.rows.slice(0, limit) : eventsRes.rows
  ).map(mapLedgerEventRow);

  const approvedItemsTruncated = approvedRes.rows.length > limit;
  const approvedItems = (
    approvedItemsTruncated ? approvedRes.rows.slice(0, limit) : approvedRes.rows
  ).map(mapApprovedItemRow);

  return {
    as_of: now.toISOString(),
    tenant_id: session.tenantId,
    project_id: projectId,
    since,
    until,
    approved_items: approvedItems,
    approved_items_truncated: approvedItemsTruncated,
    ledger_counts: buildLedgerCounts(countsRes.rows),
    ledger_events: ledgerEvents,
    ledger_events_truncated: ledgerEventsTruncated,
  };
}
