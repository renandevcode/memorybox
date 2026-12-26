import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import {
  HandoffPacketSchema,
  MemoryCardSchema,
  MemoryItemSchema,
  MemoryReceiptSchema,
  ReviewAuditEventSchema,
  ReviewQueueItemSchema,
  SUMMARY_APPROVED_EPISTEMIC_TYPES,
  SUMMARY_DEFAULT_LIMIT,
  SUMMARY_MAX_LIMIT,
  TeamNotificationRecordSchema,
  TelemetryEventRecordSchema,
  err,
  formatSecretScanSummary,
  generateUlid,
  ok,
  sanitizeTelemetryErrorCode,
  scanFieldsForSecrets,
  transitionLifecycle,
  type AgentKind,
  type ClientKind,
  type DaemonMethod,
  type EpistemicType,
  type HandoffPacket,
  type MemoryCard,
  type MemoryItem,
  type MemoryReceipt,
  type Result,
  type ReviewAuditEvent,
  type ReviewQueueItem,
  type ReviewQueueLifecycle,
  type Scope,
  type SummaryApprovedEpistemicType,
  type SummaryApprovedItem,
  type SummaryReceiptStats,
  type SummaryReviewAuditEntry,
  type SummaryReviewAuditStats,
  type SyncOperationType,
  type TeamNotificationRecord,
  type TelemetryEventRecord,
  type TelemetryEventType,
  type TelemetryRevokedCode,
} from '@memorybox/core';
import { StorageError } from './errors.js';
import {
  buildFts5Query,
  buildFts5TermClause,
  buildRelaxedFts5Query,
  countDocumentSearchTokens,
  countMatchedSearchTerms,
  extractSearchTerms,
  scoreDocumentIsolatedBm25,
  type IsolatedBm25CorpusStats,
  type SearchQueryTerm,
} from './fts-query.js';
import { LOCAL_SCHEMA_DDL } from './schema.js';
import { validateTenantId, type LeaseStateRecord } from './security/index.js';
import { V2ContextStore } from './v2-store.js';

const require = createRequire(import.meta.url);
const DatabaseConstructor = require('better-sqlite3') as typeof BetterSqlite3;

export const DEFAULT_SEARCH_LIMIT = 8;
export const MAX_SEARCH_LIMIT = 20;

export interface SqlitePragmaStatus {
  readonly journal_mode: string;
  readonly synchronous: number;
  readonly foreign_keys: number;
  readonly busy_timeout: number;
}

export interface SqliteIntegrityStatus {
  readonly quick_check_ok: boolean;
  readonly fts5_ready: boolean;
  readonly item_count: number;
}

export interface ReadAccessFilter {
  readonly scopes: readonly Scope[];
  readonly tenantId?: string | null;
  readonly includeInactive?: boolean;
  readonly asOf?: string;
}

export interface MemorySearchQuery {
  readonly query: string;
  readonly scopes: readonly Scope[];
  readonly tenantId?: string | null;
  readonly projectId?: string | null;
  readonly includeGlobalPersonal?: boolean;
  readonly epistemicTypes?: readonly EpistemicType[];
  readonly limit?: number;
  readonly asOf?: string;
}

export interface ScoredMemoryCard {
  readonly card: MemoryCard;
  readonly score: number;
}

export interface ContestedFilter {
  readonly scopes: readonly Scope[];
  readonly tenantId?: string | null;
  readonly projectId?: string | null;
}

export interface RecentActiveCardsFilter {
  readonly scopes: readonly Scope[];
  readonly tenantId?: string | null;
  readonly projectId?: string | null;
  readonly includeGlobalPersonal?: boolean;
  readonly updatedAfter?: string;
  readonly updatedAfterId?: string;
  readonly limit?: number;
  readonly asOf?: string;
}

export interface BootstrapActiveCard {
  readonly card: MemoryCard;
  readonly updated_at: string;
}

export type InvalidatedLifecycle = 'superseded' | 'expired' | 'rejected' | 'contested';

export interface InvalidatedItemsFilter {
  readonly ids: readonly string[];
  readonly scopes: readonly Scope[];
  readonly tenantId?: string | null;
  readonly projectId?: string | null;
  readonly includeGlobalPersonal?: boolean;
  readonly updatedAfter?: string;
  readonly updatedAfterId?: string;
  readonly alwaysIncludeContested?: boolean;
  readonly asOf?: string;
}

export interface InvalidatedMemoryRef {
  readonly id: string;
  readonly scope: Scope;
  readonly epistemic_type: EpistemicType;
  readonly lifecycle: InvalidatedLifecycle;
  readonly title: string;
  readonly updated_at: string;
  readonly replaced_by_id: string | null;
}

export interface RecentMemoryReceiptsFilter {
  readonly repoId?: string;
  readonly allowedRepoIds?: readonly string[] | null;
  readonly agent?: AgentKind;
  readonly sessionId?: string;
  readonly upToCreatedAt?: string;
  readonly upToId?: string;
  readonly excludeReceiptId?: string;
  readonly limit?: number;
}

export interface ActiveItemsForLintFilter {
  readonly scopes: readonly Scope[];
  readonly tenantId?: string | null;
  readonly projectId?: string | null;
  readonly allowedProjectIds?: readonly string[] | null;
  readonly includeGlobalPersonal?: boolean;
  readonly epistemicTypes?: readonly EpistemicType[];
  readonly limit?: number;
}

export interface ActiveItemsForCompileFilter {
  readonly scopes: readonly Scope[];
  readonly tenantId?: string | null;
  readonly projectId?: string | null;
  readonly allowedProjectIds?: readonly string[] | null;
  readonly includeGlobalPersonal?: boolean;
  readonly asOf: string;
  readonly limit?: number;
}

export interface ApprovedItemsInWindowFilter {
  readonly scopes: readonly Scope[];
  readonly tenantId?: string | null;
  readonly projectId?: string | null;
  readonly allowedProjectIds?: readonly string[] | null;
  readonly includeGlobalPersonal?: boolean;
  readonly since: string;
  readonly until: string;
  readonly epistemicTypes?: readonly SummaryApprovedEpistemicType[];
  readonly limit?: number;
}

export interface InsertTelemetryEventInput {
  readonly id?: string;
  readonly event_type: TelemetryEventType;
  readonly method?: DaemonMethod | null;
  readonly client_kind?: ClientKind | null;
  readonly agent?: AgentKind | null;
  readonly ok: boolean;
  readonly error_code?: string | null;
  readonly duration_ms?: number | null;
  readonly token_count?: number | null;
  readonly receipt_id?: string | null;
  readonly session_id?: string | null;
  readonly pushed_accepted?: number | null;
  readonly pushed_already_processed?: number | null;
  readonly pushed_conflicts?: number | null;
  readonly pushed_failed?: number | null;
  readonly pulled_events?: number | null;
  readonly revoked_code?: TelemetryRevokedCode | null;
  readonly created_at?: string;
}

export interface TelemetryStorageStats {
  readonly count: number;
  readonly oldest_event_at: string | null;
  readonly newest_event_at: string | null;
}

export interface TelemetryWindowFilter {
  readonly since: string;
  readonly until: string;
}

export interface PruneTelemetryEventsOptions {
  readonly cutoffIso: string;
  readonly maxEvents: number;
}

export interface ApprovedItemsInWindowResult {
  readonly items: readonly SummaryApprovedItem[];
  readonly truncated: boolean;
}

export interface ReviewAuditWindowFilter {
  readonly scopes: readonly Scope[];
  readonly tenantId?: string | null;
  readonly projectId?: string | null;
  readonly allowedProjectIds?: readonly string[] | null;
  readonly includeGlobalPersonal?: boolean;
  readonly since: string;
  readonly until: string;
  readonly limit?: number;
}

export interface ReviewAuditWindowResult {
  readonly stats: SummaryReviewAuditStats;
  readonly events: readonly SummaryReviewAuditEntry[];
}

export interface ReceiptWindowFilter {
  readonly repoId?: string;
  readonly allowedRepoIds?: readonly string[] | null;
  readonly since: string;
  readonly until: string;
}

export interface ReceiptAuditAccessFilter {
  readonly scopes: readonly Scope[];
  readonly tenantId?: string | null;
  readonly allowedProjectIds?: readonly string[] | null;
}

export interface ReviewQueueFilter {
  readonly scopes: readonly Scope[];
  readonly tenantId?: string | null;
  readonly projectId?: string | null;
  readonly allowedProjectIds?: readonly string[] | null;
  readonly statuses?: readonly ReviewQueueLifecycle[];
  readonly limit?: number;
}

export interface ApproveMemoryItemInput {
  readonly id: string;
  readonly actorId: string;
  readonly scopes: readonly Scope[];
  readonly tenantId?: string | null;
  readonly allowedProjectIds?: readonly string[] | null;
  readonly reason?: string;
  readonly resolveConflict?: boolean;
  readonly channel?: 'cli' | 'telegram_hitl';
  readonly approvedBy?: string | null;
  readonly humanMessageId?: string | null;
}

export interface ApproveMemoryItemResult {
  readonly outcome: 'approved' | 'contested';
  readonly item: MemoryItem;
  readonly supersededItem: MemoryItem | null;
  readonly conflictReason: string | null;
  readonly auditEvent: ReviewAuditEvent;
}

export interface RejectMemoryItemInput {
  readonly id: string;
  readonly actorId: string;
  readonly scopes: readonly Scope[];
  readonly tenantId?: string | null;
  readonly allowedProjectIds?: readonly string[] | null;
  readonly reason?: string;
  readonly channel?: 'cli' | 'telegram_hitl';
  readonly approvedBy?: string | null;
  readonly humanMessageId?: string | null;
}

export interface RejectMemoryItemResult {
  readonly item: MemoryItem;
  readonly auditEvent: ReviewAuditEvent;
}

export interface IndexedPersonalEntry {
  readonly item: MemoryItem;
  readonly relativePath: string;
}

export type SyncOutboxStatus =
  'pending' | 'sending' | 'failed_conflict' | 'failed_unauthorized' | 'acked';

export interface SyncOutboxRecord {
  readonly operation_id: string;
  readonly tenant_id: string;
  readonly entity_id: string;
  readonly expected_version: number;
  readonly operation_type: SyncOperationType;
  readonly payload: Record<string, unknown>;
  readonly status: SyncOutboxStatus;
  readonly attempts: number;
  readonly last_error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface EnqueueOutboxInput {
  readonly operation_id?: string;
  readonly tenant_id: string;
  readonly entity_id: string;
  readonly expected_version: number;
  readonly operation_type: SyncOperationType;
  readonly payload: Record<string, unknown>;
  readonly now?: string;
}

export interface UpdateOutboxStatusOptions {
  readonly incrementAttempts?: boolean;
  readonly lastError?: string | null;
  readonly updatedAt?: string;
}

export interface PurgeTenantRecordsOptions {
  readonly userId?: string;
  readonly deviceId?: string;
  readonly now?: string;
}

export interface PurgeTenantRecordsReport {
  readonly deletedItems: number;
  readonly deletedAuditEvents: number;
  readonly deletedOutboxOps: number;
  readonly deletedNotifications: number;
  readonly leaseMarkedRevoked: boolean;
}

export interface TeamNotificationsFilter {
  readonly tenantId: string;
  readonly toPrincipalId: string;
  readonly projectId?: string | null;
  readonly includeOrgWide?: boolean;
  readonly includeAcked?: boolean;
  readonly includeExpired?: boolean;
  readonly asOf?: string;
  readonly limit?: number;
}

interface TeamNotificationRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  from_principal_id: string;
  to_principal_id: string;
  summary: string;
  ref_memory_id: string | null;
  urgent: number;
  acked_at: string | null;
  expires_at: string;
  created_at: string;
  sender_signature: string | null;
}

interface MemoryItemRow {
  id: string;
  tenant_id: string | null;
  project_id: string | null;
  scope: string;
  epistemic_type: string;
  lifecycle: string;
  origin: string;
  title: string;
  summary: string;
  body_md: string;
  valid_from: string;
  valid_to: string | null;
  replaces_id: string | null;
  authority: string | null;
  anchor: string | null;
  audience_json: string | null;
  related_paths_json: string;
  commit_sha: string | null;
  provenance_json: string;
  file_path: string | null;
  version: number;
  content_hash: string;
  updated_at: string;
}

interface MemoryCardRow {
  id: string;
  scope: string;
  epistemic_type: string;
  lifecycle: string;
  origin: string;
  title: string;
  summary: string;
  valid_from: string;
  provenance_json: string;
}

interface BootstrapActiveCardRow extends MemoryCardRow {
  updated_at: string;
}

interface SearchCandidateRow extends MemoryCardRow {
  body_md: string;
  related_paths_json: string;
  updated_at: string;
}

interface InvalidatedMemoryRow {
  id: string;
  scope: string;
  epistemic_type: string;
  lifecycle: string;
  title: string;
  updated_at: string;
  replaced_by_id: string | null;
}

interface HandoffPacketRow {
  id: string;
  repo_id: string;
  agent_from: string;
  branch: string;
  head_sha: string;
  diff_stat: string;
  modified_files_json: string;
  failing_checks_json: string;
  summary: string;
  next_steps_json: string;
  open_questions_json: string;
  blockers_json: string;
  checksum: string;
  created_at: string;
}

interface MemoryReceiptRow {
  id: string;
  session_id: string;
  agent: string;
  repo_id: string;
  handoff_id: string | null;
  injected_item_ids_json: string;
  token_count: number;
  bootstrap_hash: string;
  created_at: string;
}

interface TelemetryEventRow {
  id: string;
  event_type: string;
  method: string | null;
  client_kind: string | null;
  agent: string | null;
  ok: number;
  error_code: string | null;
  duration_ms: number | null;
  token_count: number | null;
  receipt_id: string | null;
  session_id: string | null;
  pushed_accepted: number | null;
  pushed_already_processed: number | null;
  pushed_conflicts: number | null;
  pushed_failed: number | null;
  pulled_events: number | null;
  revoked_code: string | null;
  created_at: string;
}

interface ReviewAuditEventRow {
  id: string;
  item_id: string;
  target_item_id: string | null;
  action: string;
  actor_id: string;
  actor_kind: string;
  previous_lifecycle: string;
  new_lifecycle: string;
  reason: string | null;
  channel?: string | null;
  approved_by?: string | null;
  human_message_id?: string | null;
  created_at: string;
}

interface LeaseStateRow {
  tenant_id: string;
  user_id: string;
  device_id: string;
  acl_version: number;
  sync_cursor: number;
  lease_issued_at: string;
  lease_expires_at: string;
  last_seen_utc: string;
  lease_signature: string;
  revoked: number;
}

interface SyncOutboxRow {
  operation_id: string;
  tenant_id: string;
  entity_id: string;
  expected_version: number;
  operation_type: string;
  payload_json: string;
  status: string;
  attempts: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

function buildScopeTenantWhereClause(
  scopes: readonly Scope[],
  tenantId: string | null | undefined,
  params: unknown[],
): string | null {
  const uniqueScopes = [...new Set(scopes)];
  if (uniqueScopes.length === 0) {
    return null;
  }

  const hasPersonal = uniqueScopes.includes('personal');
  const sharedScopes = uniqueScopes.filter((scope) => scope !== 'personal');

  const clauses: string[] = [];

  if (hasPersonal) {
    clauses.push("(m.scope = 'personal' AND m.tenant_id IS NULL)");
  }

  if (sharedScopes.length > 0) {
    const placeholders = sharedScopes.map(() => '?').join(', ');
    params.push(...sharedScopes);
    if (typeof tenantId === 'string' && tenantId.length > 0) {
      params.push(tenantId);
      clauses.push(`(m.scope IN (${placeholders}) AND m.tenant_id = ?)`);
    } else {
      clauses.push(`(m.scope IN (${placeholders}) AND m.tenant_id IS NULL)`);
    }
  }

  return clauses.length === 1 ? clauses[0]! : `(${clauses.join(' OR ')})`;
}

function parseJsonColumn(raw: string, column: string): Result<unknown, StorageError> {
  try {
    return ok(JSON.parse(raw) as unknown);
  } catch (cause) {
    return err(
      new StorageError('SQLITE_ERROR', `Failed to parse JSON in column "${column}"`, { cause }),
    );
  }
}

function mapRowToMemoryItem(row: MemoryItemRow): Result<MemoryItem, StorageError> {
  const relatedPaths = parseJsonColumn(row.related_paths_json, 'related_paths_json');
  if (!relatedPaths.ok) {
    return relatedPaths;
  }

  const provenance = parseJsonColumn(row.provenance_json, 'provenance_json');
  if (!provenance.ok) {
    return provenance;
  }

  let audience: unknown = undefined;
  if (row.audience_json !== null && row.audience_json !== undefined) {
    const parsedAudience = parseJsonColumn(row.audience_json, 'audience_json');
    if (!parsedAudience.ok) {
      return parsedAudience;
    }
    audience = parsedAudience.value;
  }

  const parsed = MemoryItemSchema.safeParse({
    id: row.id,
    tenant_id: row.tenant_id,
    project_id: row.project_id,
    scope: row.scope,
    epistemic_type: row.epistemic_type,
    lifecycle: row.lifecycle,
    origin: row.origin,
    title: row.title,
    summary: row.summary,
    body_md: row.body_md,
    valid_from: row.valid_from,
    valid_to: row.valid_to,
    replaces_id: row.replaces_id,
    ...(row.authority !== null && row.authority !== undefined ? { authority: row.authority } : {}),
    ...(row.anchor !== null && row.anchor !== undefined ? { anchor: row.anchor } : {}),
    ...(audience !== undefined ? { audience } : {}),
    related_paths: relatedPaths.value,
    commit_sha: row.commit_sha,
    provenance: provenance.value,
    version: row.version,
    content_hash: row.content_hash,
    updated_at: row.updated_at,
  });

  if (!parsed.success) {
    return err(
      new StorageError('SQLITE_ERROR', `Stored memory_item "${row.id}" failed schema validation`, {
        details: { id: row.id, issues: parsed.error.issues },
      }),
    );
  }

  return ok(parsed.data);
}

function mapRowToMemoryCard(row: MemoryCardRow): Result<MemoryCard, StorageError> {
  const provenance = parseJsonColumn(row.provenance_json, 'provenance_json');
  if (!provenance.ok) {
    return provenance;
  }

  const parsed = MemoryCardSchema.safeParse({
    id: row.id,
    scope: row.scope,
    epistemic_type: row.epistemic_type,
    lifecycle: row.lifecycle,
    origin: row.origin,
    title: row.title,
    summary: row.summary,
    valid_from: row.valid_from,
    provenance: provenance.value,
  });

  if (!parsed.success) {
    return err(
      new StorageError(
        'SQLITE_ERROR',
        `Stored memory_item "${row.id}" failed MemoryCard validation`,
        {
          details: { id: row.id, issues: parsed.error.issues },
        },
      ),
    );
  }

  return ok(parsed.data);
}

function mapRowToReviewQueueItem(row: MemoryItemRow): Result<ReviewQueueItem, StorageError> {
  const relatedPaths = parseJsonColumn(row.related_paths_json, 'related_paths_json');
  if (!relatedPaths.ok) {
    return relatedPaths;
  }

  const provenance = parseJsonColumn(row.provenance_json, 'provenance_json');
  if (!provenance.ok) {
    return provenance;
  }

  const parsed = ReviewQueueItemSchema.safeParse({
    id: row.id,
    tenant_id: row.tenant_id,
    project_id: row.project_id,
    scope: row.scope,
    epistemic_type: row.epistemic_type,
    lifecycle: row.lifecycle,
    origin: row.origin,
    title: row.title,
    summary: row.summary,
    replaces_id: row.replaces_id,
    related_paths: relatedPaths.value,
    provenance: provenance.value,
    version: row.version,
    valid_from: row.valid_from,
    updated_at: row.updated_at,
  });

  if (!parsed.success) {
    return err(
      new StorageError(
        'SQLITE_ERROR',
        `Stored memory_item "${row.id}" failed ReviewQueueItem validation`,
        {
          details: { id: row.id, issues: parsed.error.issues },
        },
      ),
    );
  }

  return ok(parsed.data);
}

function mapRowToReviewAuditEvent(
  row: ReviewAuditEventRow,
): Result<ReviewAuditEvent, StorageError> {
  const parsed = ReviewAuditEventSchema.safeParse({
    id: row.id,
    item_id: row.item_id,
    target_item_id: row.target_item_id,
    action: row.action,
    actor_id: row.actor_id,
    actor_kind: row.actor_kind,
    previous_lifecycle: row.previous_lifecycle,
    new_lifecycle: row.new_lifecycle,
    reason: row.reason,
    ...(row.channel !== undefined && row.channel !== null ? { channel: row.channel } : {}),
    ...(row.approved_by !== undefined ? { approved_by: row.approved_by } : {}),
    ...(row.human_message_id !== undefined ? { human_message_id: row.human_message_id } : {}),
    created_at: row.created_at,
  });

  if (!parsed.success) {
    return err(
      new StorageError(
        'SQLITE_ERROR',
        `Stored memory_review_audit "${row.id}" failed schema validation`,
        {
          details: { id: row.id, issues: parsed.error.issues },
        },
      ),
    );
  }

  return ok(parsed.data);
}

function mapRowToHandoffPacket(row: HandoffPacketRow): Result<HandoffPacket, StorageError> {
  const modifiedFiles = parseJsonColumn(row.modified_files_json, 'modified_files_json');
  if (!modifiedFiles.ok) return modifiedFiles;
  const failingChecks = parseJsonColumn(row.failing_checks_json, 'failing_checks_json');
  if (!failingChecks.ok) return failingChecks;
  const nextSteps = parseJsonColumn(row.next_steps_json, 'next_steps_json');
  if (!nextSteps.ok) return nextSteps;
  const openQuestions = parseJsonColumn(row.open_questions_json, 'open_questions_json');
  if (!openQuestions.ok) return openQuestions;
  const blockers = parseJsonColumn(row.blockers_json, 'blockers_json');
  if (!blockers.ok) return blockers;

  const parsed = HandoffPacketSchema.safeParse({
    id: row.id,
    repo_id: row.repo_id,
    agent_from: row.agent_from,
    branch: row.branch,
    head_sha: row.head_sha,
    diff_stat: row.diff_stat,
    modified_files: modifiedFiles.value,
    failing_checks: failingChecks.value,
    summary: row.summary,
    next_steps: nextSteps.value,
    open_questions: openQuestions.value,
    blockers: blockers.value,
    checksum: row.checksum,
    created_at: row.created_at,
  });

  if (!parsed.success) {
    return err(
      new StorageError('SQLITE_ERROR', `Stored HandoffPacket "${row.id}" failed validation`, {
        details: { issues: parsed.error.issues },
      }),
    );
  }

  return ok(parsed.data);
}

function mapRowToMemoryReceipt(row: MemoryReceiptRow): Result<MemoryReceipt, StorageError> {
  const injectedIds = parseJsonColumn(row.injected_item_ids_json, 'injected_item_ids_json');
  if (!injectedIds.ok) {
    return injectedIds;
  }

  const parsed = MemoryReceiptSchema.safeParse({
    id: row.id,
    session_id: row.session_id,
    agent: row.agent,
    repo_id: row.repo_id,
    handoff_id: row.handoff_id ?? null,
    injected_item_ids: injectedIds.value,
    token_count: row.token_count,
    bootstrap_hash: row.bootstrap_hash,
    created_at: row.created_at,
  });

  if (!parsed.success) {
    return err(
      new StorageError('SQLITE_ERROR', `Stored MemoryReceipt "${row.id}" failed validation`, {
        details: { issues: parsed.error.issues },
      }),
    );
  }

  return ok(parsed.data);
}

function mapRowToTelemetryEvent(
  row: TelemetryEventRow,
): Result<TelemetryEventRecord, StorageError> {
  const parsed = TelemetryEventRecordSchema.safeParse({
    id: row.id,
    event_type: row.event_type,
    method: row.method ?? null,
    client_kind: row.client_kind ?? null,
    agent: row.agent ?? null,
    ok: row.ok === 1,
    error_code: row.error_code ?? null,
    duration_ms: row.duration_ms ?? null,
    token_count: row.token_count ?? null,
    receipt_id: row.receipt_id ?? null,
    session_id: row.session_id ?? null,
    pushed_accepted: row.pushed_accepted ?? null,
    pushed_already_processed: row.pushed_already_processed ?? null,
    pushed_conflicts: row.pushed_conflicts ?? null,
    pushed_failed: row.pushed_failed ?? null,
    pulled_events: row.pulled_events ?? null,
    revoked_code: row.revoked_code ?? null,
    created_at: row.created_at,
  });

  if (!parsed.success) {
    return err(
      new StorageError('SQLITE_ERROR', `Stored telemetry_event "${row.id}" failed validation`, {
        details: { issues: parsed.error.issues },
      }),
    );
  }

  return ok(parsed.data);
}

function resolveSupersededValidTo(validFrom: string, nowIso: string): string {
  const fromMs = Date.parse(validFrom);
  const nowMs = Date.parse(nowIso);
  if (!Number.isNaN(fromMs) && !Number.isNaN(nowMs) && nowMs < fromMs) {
    return validFrom;
  }
  return nowIso;
}

function isReplacementBoundaryCompatible(
  item: MemoryItem,
  target: MemoryItem,
  allowedProjectIds?: readonly string[] | null,
): boolean {
  if (target.scope === 'personal') {
    return false;
  }
  if (target.scope !== item.scope) {
    return false;
  }
  if (target.tenant_id !== item.tenant_id) {
    return false;
  }
  if (item.scope === 'project' && target.project_id !== item.project_id) {
    return false;
  }
  if (
    item.project_id !== null &&
    target.project_id !== null &&
    target.project_id !== item.project_id
  ) {
    return false;
  }
  if (
    allowedProjectIds !== null &&
    allowedProjectIds !== undefined &&
    target.project_id !== null &&
    !allowedProjectIds.includes(target.project_id)
  ) {
    return false;
  }
  return true;
}

export class LocalDatabase {
  public readonly dbPath: string;
  public readonly v2: V2ContextStore;
  private readonly db: BetterSqlite3.Database;
  private closed = false;

  private constructor(dbPath: string, db: BetterSqlite3.Database) {
    this.dbPath = dbPath;
    this.db = db;
    this.v2 = new V2ContextStore(db);
  }

  public static open(dbPath: string): Result<LocalDatabase, StorageError> {
    const isMemory = dbPath === ':memory:';
    const resolvedPath = isMemory ? ':memory:' : path.resolve(dbPath);

    if (!isMemory) {
      try {
        mkdirSync(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });
      } catch (cause) {
        return err(
          new StorageError(
            'STORAGE_IO_ERROR',
            `Failed to create parent directory for SQLite database "${resolvedPath}"`,
            { cause },
          ),
        );
      }
    }

    let db: BetterSqlite3.Database;
    try {
      db = new DatabaseConstructor(resolvedPath);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to open SQLite database "${resolvedPath}"`, {
          cause,
        }),
      );
    }

    try {
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = NORMAL');
      db.pragma('foreign_keys = ON');
      db.pragma('busy_timeout = 5000');

      const instance = new LocalDatabase(resolvedPath, db);
      const status = instance.getPragmaStatus();

      if (
        (!isMemory && status.journal_mode !== 'wal') ||
        status.synchronous !== 1 ||
        status.foreign_keys !== 1 ||
        status.busy_timeout !== 5000
      ) {
        db.close();
        return err(
          new StorageError(
            'PRAGMA_VERIFICATION_ERROR',
            'Required SQLite PRAGMAs did not match expected configuration',
            {
              details: {
                expected: {
                  journal_mode: isMemory ? 'memory' : 'wal',
                  synchronous: 1,
                  foreign_keys: 1,
                  busy_timeout: 5000,
                },
                actual: status,
              },
            },
          ),
        );
      }

      db.exec(LOCAL_SCHEMA_DDL);
      instance.ensureSchemaMigrations();
      return ok(instance);
    } catch (cause) {
      try {
        db.close();
      } catch {
        // Ignore close error while surfacing original initialization failure.
      }
      return err(
        new StorageError('SQLITE_ERROR', 'Failed to initialize SQLite PRAGMAs or schema', {
          cause,
        }),
      );
    }
  }

  private ensureSchemaMigrations(): void {
    const receiptColumns = this.getTableColumns('memory_receipts');
    if (!receiptColumns.includes('handoff_id')) {
      this.db.exec('ALTER TABLE memory_receipts ADD COLUMN handoff_id TEXT');
    }

    const handoffTableSql = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'handoff_packets'")
      .get() as { sql: string | null } | undefined;
    if (
      handoffTableSql?.sql !== null &&
      handoffTableSql?.sql !== undefined &&
      !handoffTableSql.sql.includes("'antigravity'")
    ) {
      const migrateHandoffTable = this.db.transaction(() => {
        this.db.exec(`
          CREATE TABLE handoff_packets_v2 (
            id TEXT PRIMARY KEY,
            repo_id TEXT NOT NULL,
            agent_from TEXT NOT NULL CHECK (agent_from IN ('claude-code', 'codex', 'antigravity')),
            branch TEXT NOT NULL,
            head_sha TEXT NOT NULL,
            diff_stat TEXT NOT NULL,
            modified_files_json TEXT NOT NULL,
            failing_checks_json TEXT NOT NULL DEFAULT '[]',
            summary TEXT NOT NULL,
            next_steps_json TEXT NOT NULL DEFAULT '[]',
            open_questions_json TEXT NOT NULL DEFAULT '[]',
            blockers_json TEXT NOT NULL DEFAULT '[]',
            checksum TEXT NOT NULL,
            created_at TEXT NOT NULL
          );
          INSERT INTO handoff_packets_v2 (
            id, repo_id, agent_from, branch, head_sha, diff_stat,
            modified_files_json, failing_checks_json, summary,
            next_steps_json, open_questions_json, blockers_json,
            checksum, created_at
          )
          SELECT
            id, repo_id, agent_from, branch, head_sha, diff_stat,
            modified_files_json, failing_checks_json, summary,
            next_steps_json, open_questions_json, blockers_json,
            checksum, created_at
          FROM handoff_packets;
          DROP TABLE handoff_packets;
          ALTER TABLE handoff_packets_v2 RENAME TO handoff_packets;
          CREATE INDEX IF NOT EXISTS idx_handoff_repo_created
            ON handoff_packets (repo_id, created_at DESC);
        `);
      });
      migrateHandoffTable();
    }

    // P2 retrocompatible migrations: extended memory_items frontmatter columns
    const memoryColumns = this.getTableColumns('memory_items');
    if (!memoryColumns.includes('authority')) {
      this.db.exec(
        "ALTER TABLE memory_items ADD COLUMN authority TEXT CHECK (authority IS NULL OR authority IN ('observation', 'convention', 'decision', 'policy'))",
      );
    }
    if (!memoryColumns.includes('anchor')) {
      this.db.exec('ALTER TABLE memory_items ADD COLUMN anchor TEXT');
    }
    if (!memoryColumns.includes('audience_json')) {
      this.db.exec('ALTER TABLE memory_items ADD COLUMN audience_json TEXT');
    }
    const addedFtsDocTokens = !memoryColumns.includes('fts_doc_tokens');
    if (addedFtsDocTokens) {
      this.db.exec('ALTER TABLE memory_items ADD COLUMN fts_doc_tokens INTEGER');
    }

    // Ensure memory_items_au only fires when FTS-indexed text columns change so metadata-only
    // updates (e.g. fts_doc_tokens backfill, lifecycle transitions) never churn or corrupt FTS5.
    const updateTriggerSql = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'memory_items_au'")
      .get() as { sql: string | null } | undefined;
    if (
      updateTriggerSql?.sql !== null &&
      updateTriggerSql?.sql !== undefined &&
      !updateTriggerSql.sql.includes('AFTER UPDATE OF')
    ) {
      this.db.exec(`
        DROP TRIGGER IF EXISTS memory_items_au;
        CREATE TRIGGER memory_items_au AFTER UPDATE OF id, title, summary, body_md, related_paths_json ON memory_items BEGIN
          INSERT INTO memory_items_fts(memory_items_fts, rowid, id, title, summary, body_md, related_paths_json)
          VALUES ('delete', old.rowid, old.id, old.title, old.summary, old.body_md, old.related_paths_json);
          INSERT INTO memory_items_fts(rowid, id, title, summary, body_md, related_paths_json)
          VALUES (new.rowid, new.id, new.title, new.summary, new.body_md, new.related_paths_json);
        END;
      `);
    }

    // Backfill fts_doc_tokens for legacy rows so isolated BM25 never requires global FTS5 stats.
    const missingTokenRows = this.db
      .prepare(
        'SELECT id, title, summary, body_md, related_paths_json FROM memory_items WHERE fts_doc_tokens IS NULL',
      )
      .all() as Array<{
      id: string;
      title: string;
      summary: string;
      body_md: string;
      related_paths_json: string;
    }>;
    if (missingTokenRows.length > 0) {
      const updateTokensStmt = this.db.prepare(
        'UPDATE memory_items SET fts_doc_tokens = ? WHERE id = ?',
      );
      const backfillTokensTx = this.db.transaction(() => {
        for (const row of missingTokenRows) {
          const tokenCount = countDocumentSearchTokens({
            title: row.title,
            summary: row.summary,
            bodyMd: row.body_md,
            relatedPathsJson: row.related_paths_json,
          });
          updateTokensStmt.run(tokenCount, row.id);
        }
        if (addedFtsDocTokens) {
          this.db.exec("INSERT INTO memory_items_fts(memory_items_fts) VALUES('rebuild')");
        }
      });
      backfillTokensTx();
    }

    // v2.2.9 retrocompatible migration: explicit review provenance columns on memory_review_audit
    const auditColumns = this.getTableColumns('memory_review_audit');
    if (!auditColumns.includes('channel')) {
      this.db.exec(
        "ALTER TABLE memory_review_audit ADD COLUMN channel TEXT NOT NULL DEFAULT 'cli' CHECK (channel IN ('cli', 'telegram_hitl'))",
      );
    }
    if (!auditColumns.includes('approved_by')) {
      this.db.exec('ALTER TABLE memory_review_audit ADD COLUMN approved_by TEXT');
    }
    if (!auditColumns.includes('human_message_id')) {
      this.db.exec('ALTER TABLE memory_review_audit ADD COLUMN human_message_id TEXT');
    }

    // P2/v2.2.9 retrocompatible migration: allow 'orchestrator' and 'telegram_hitl' in telemetry_events.client_kind CHECK
    const telemetryTableSql = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'telemetry_events'")
      .get() as { sql: string | null } | undefined;
    if (
      telemetryTableSql?.sql !== null &&
      telemetryTableSql?.sql !== undefined &&
      (!telemetryTableSql.sql.includes("'orchestrator'") ||
        !telemetryTableSql.sql.includes("'telegram_hitl'"))
    ) {
      const migrateTelemetryTable = this.db.transaction(() => {
        this.db.exec(`
          CREATE TABLE telemetry_events_v2 (
            id TEXT PRIMARY KEY,
            event_type TEXT NOT NULL CHECK (event_type IN ('daemon_rpc', 'bootstrap', 'sync_run')),
            method TEXT,
            client_kind TEXT CHECK (client_kind IS NULL OR client_kind IN ('claude-code', 'codex', 'antigravity', 'cli', 'orchestrator', 'telegram_hitl')),
            agent TEXT CHECK (agent IS NULL OR agent IN ('claude-code', 'codex', 'antigravity')),
            ok INTEGER NOT NULL DEFAULT 1 CHECK (ok IN (0, 1)),
            error_code TEXT,
            duration_ms REAL,
            token_count INTEGER,
            receipt_id TEXT,
            session_id TEXT,
            pushed_accepted INTEGER,
            pushed_already_processed INTEGER,
            pushed_conflicts INTEGER,
            pushed_failed INTEGER,
            pulled_events INTEGER,
            revoked_code TEXT CHECK (revoked_code IS NULL OR revoked_code IN ('LEASE_REVOKED', 'UNAUTHORIZED_REVOKED')),
            created_at TEXT NOT NULL
          );
          INSERT INTO telemetry_events_v2 SELECT * FROM telemetry_events;
          DROP TABLE telemetry_events;
          ALTER TABLE telemetry_events_v2 RENAME TO telemetry_events;
          CREATE INDEX IF NOT EXISTS idx_telemetry_type_created
            ON telemetry_events (event_type, created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_telemetry_created
            ON telemetry_events (created_at DESC);
        `);
      });
      migrateTelemetryTable();
    }
  }

  public getPragmaStatus(): SqlitePragmaStatus {
    const journalMode = String(this.db.pragma('journal_mode', { simple: true })).toLowerCase();
    const synchronous = Number(this.db.pragma('synchronous', { simple: true }));
    const foreignKeys = Number(this.db.pragma('foreign_keys', { simple: true }));
    const busyTimeout = Number(this.db.pragma('busy_timeout', { simple: true }));
    return {
      journal_mode: journalMode,
      synchronous,
      foreign_keys: foreignKeys,
      busy_timeout: busyTimeout,
    };
  }

  public checkIntegrity(): SqliteIntegrityStatus {
    let quickCheckOk = false;
    try {
      const quick = String(this.db.pragma('quick_check(1)', { simple: true })).toLowerCase();
      quickCheckOk = quick === 'ok';
    } catch {
      quickCheckOk = false;
    }

    let fts5Ready = false;
    try {
      const tableRow = this.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_items_fts'",
        )
        .get() as { name: string } | undefined;
      if (tableRow !== undefined) {
        this.db.prepare('SELECT count(*) AS cnt FROM memory_items_fts').get();
        fts5Ready = true;
      }
    } catch {
      fts5Ready = false;
    }

    let itemCount = 0;
    try {
      const countRow = this.db.prepare('SELECT count(*) AS cnt FROM memory_items').get() as
        { cnt: number } | undefined;
      itemCount = typeof countRow?.cnt === 'number' && countRow.cnt >= 0 ? countRow.cnt : 0;
    } catch {
      itemCount = 0;
    }

    return {
      quick_check_ok: quickCheckOk,
      fts5_ready: fts5Ready,
      item_count: itemCount,
    };
  }

  public listTables(): string[] {
    const rows = this.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
      )
      .all() as Array<{ name: string }>;
    return rows.map((row) => row.name);
  }

  public getTableColumns(tableName: string): string[] {
    const rows = this.db.pragma(`table_info(${tableName})`) as Array<{ name: string }>;
    return rows.map((row) => row.name);
  }

  public getFilePathById(id: string): Result<string | null, StorageError> {
    try {
      const row = this.db.prepare('SELECT file_path FROM memory_items WHERE id = ?').get(id) as
        { file_path: string | null } | undefined;
      return ok(row?.file_path ?? null);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to query file_path for item "${id}"`, { cause }),
      );
    }
  }

  public upsertMemoryItem(
    item: MemoryItem,
    filePath: string | null = null,
  ): Result<void, StorageError> {
    const validated = MemoryItemSchema.safeParse(item);
    if (!validated.success) {
      return err(
        new StorageError('SQLITE_ERROR', 'Refusing to index invalid MemoryItem', {
          details: { issues: validated.error.issues },
        }),
      );
    }

    const v = validated.data;
    const relatedPathsJson = JSON.stringify(v.related_paths);
    const ftsDocTokens = countDocumentSearchTokens({
      title: v.title,
      summary: v.summary,
      bodyMd: v.body_md,
      relatedPathsJson,
    });
    try {
      this.db
        .prepare(
          `INSERT INTO memory_items (
            id, tenant_id, project_id, scope, epistemic_type, lifecycle, origin,
            title, summary, body_md, valid_from, valid_to, replaces_id,
            authority, anchor, audience_json,
            related_paths_json, commit_sha, provenance_json, file_path,
            version, content_hash, updated_at, fts_doc_tokens
          ) VALUES (
            @id, @tenant_id, @project_id, @scope, @epistemic_type, @lifecycle, @origin,
            @title, @summary, @body_md, @valid_from, @valid_to, @replaces_id,
            @authority, @anchor, @audience_json,
            @related_paths_json, @commit_sha, @provenance_json, @file_path,
            @version, @content_hash, @updated_at, @fts_doc_tokens
          )
          ON CONFLICT(id) DO UPDATE SET
            tenant_id = excluded.tenant_id,
            project_id = excluded.project_id,
            scope = excluded.scope,
            epistemic_type = excluded.epistemic_type,
            lifecycle = excluded.lifecycle,
            origin = excluded.origin,
            title = excluded.title,
            summary = excluded.summary,
            body_md = excluded.body_md,
            valid_from = excluded.valid_from,
            valid_to = excluded.valid_to,
            replaces_id = excluded.replaces_id,
            authority = excluded.authority,
            anchor = excluded.anchor,
            audience_json = excluded.audience_json,
            related_paths_json = excluded.related_paths_json,
            commit_sha = excluded.commit_sha,
            provenance_json = excluded.provenance_json,
            file_path = excluded.file_path,
            version = excluded.version,
            content_hash = excluded.content_hash,
            updated_at = excluded.updated_at,
            fts_doc_tokens = excluded.fts_doc_tokens`,
        )
        .run({
          id: v.id,
          tenant_id: v.tenant_id,
          project_id: v.project_id,
          scope: v.scope,
          epistemic_type: v.epistemic_type,
          lifecycle: v.lifecycle,
          origin: v.origin,
          title: v.title,
          summary: v.summary,
          body_md: v.body_md,
          valid_from: v.valid_from,
          valid_to: v.valid_to,
          replaces_id: v.replaces_id ?? v.supersedes ?? null,
          authority: v.authority ?? null,
          anchor: v.anchor ?? null,
          audience_json: v.audience !== undefined ? JSON.stringify(v.audience) : null,
          related_paths_json: relatedPathsJson,
          commit_sha: v.commit_sha,
          provenance_json: JSON.stringify(v.provenance),
          file_path: filePath,
          version: v.version,
          content_hash: v.content_hash,
          updated_at: v.updated_at,
          fts_doc_tokens: ftsDocTokens,
        });
      return ok(undefined);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to upsert memory_item "${v.id}"`, { cause }),
      );
    }
  }

  /**
   * P4: equivalent-rule lookup for idempotent `rule.proposed` deduplication. An item is equivalent
   * when it is `active`/`proposed` in the same scope+project and shares the content hash or the
   * (case-insensitive) title. Never matches the proposal itself.
   */
  public findEquivalentRuleItem(input: {
    readonly scope: string;
    readonly projectId: string | null;
    readonly contentHash: string;
    readonly title: string;
    readonly excludeId: string;
  }): Result<{ readonly id: string; readonly lifecycle: string } | null, StorageError> {
    try {
      const row = this.db
        .prepare(
          `SELECT id, lifecycle FROM memory_items
           WHERE lifecycle IN ('active', 'proposed')
             AND scope = ?
             AND COALESCE(project_id, '') = COALESCE(?, '')
             AND id != ?
             AND (content_hash = ? OR lower(title) = lower(?))
           ORDER BY (lifecycle = 'active') DESC, updated_at ASC
           LIMIT 1`,
        )
        .get(input.scope, input.projectId, input.excludeId, input.contentHash, input.title) as
        { id: string; lifecycle: string } | undefined;
      return ok(row ?? null);
    } catch (cause) {
      return err(new StorageError('SQLITE_ERROR', 'Failed to look up equivalent rule', { cause }));
    }
  }

  public getMemoryItemById(
    id: string,
    access: ReadAccessFilter,
  ): Result<MemoryItem | null, StorageError> {
    const params: unknown[] = [id];
    const scopeTenantClause = buildScopeTenantWhereClause(access.scopes, access.tenantId, params);
    if (scopeTenantClause === null) {
      return ok(null);
    }

    const whereClauses = ['m.id = ?', scopeTenantClause];
    if (access.includeInactive !== true) {
      const asOf = access.asOf ?? new Date().toISOString();
      whereClauses.push("m.lifecycle = 'active'");
      params.push(asOf);
      whereClauses.push('(m.valid_to IS NULL OR m.valid_to > ?)');
    }

    try {
      const row = this.db
        .prepare(`SELECT m.* FROM memory_items AS m WHERE ${whereClauses.join(' AND ')} LIMIT 1`)
        .get(...params) as MemoryItemRow | undefined;

      if (row === undefined) {
        return ok(null);
      }
      return mapRowToMemoryItem(row);
    } catch (cause) {
      return err(new StorageError('SQLITE_ERROR', `Failed to read memory_item "${id}"`, { cause }));
    }
  }

  private computeIsolatedCorpusStats(
    authWhereSql: string,
    ftsWhereSql: string,
    authParams: readonly unknown[],
    terms: readonly SearchQueryTerm[],
    allowStemPrefix: boolean,
  ): IsolatedBm25CorpusStats {
    const corpusAgg = this.db
      .prepare(
        `SELECT
           COUNT(*) AS doc_count,
           COALESCE(AVG(COALESCE(m.fts_doc_tokens, 1)), 1.0) AS avg_doc_tokens
         FROM memory_items AS m
         WHERE ${authWhereSql}`,
      )
      .get(...authParams) as { doc_count: number; avg_doc_tokens: number } | undefined;

    const totalDocs = Math.max(1, Number(corpusAgg?.doc_count ?? 0));
    const avgDocTokens = Math.max(1, Number(corpusAgg?.avg_doc_tokens ?? 1));

    const dfStmt = this.db.prepare(
      `SELECT COUNT(*) AS df
       FROM memory_items_fts
       INNER JOIN memory_items AS m ON m.rowid = memory_items_fts.rowid
       WHERE ${ftsWhereSql}`,
    );

    const termDocFrequencies = new Map<string, number>();
    for (const term of terms) {
      const clause = buildFts5TermClause(term, allowStemPrefix);
      const dfRow = dfStmt.get(clause, ...authParams) as { df: number } | undefined;
      termDocFrequencies.set(term.normalized, Math.max(0, Number(dfRow?.df ?? 0)));
    }

    return {
      totalDocs,
      avgDocTokens,
      termDocFrequencies,
    };
  }

  public searchMemoryCards(input: MemorySearchQuery): Result<MemoryCard[], StorageError> {
    const scored = this.searchMemoryCardsWithScores(input);
    if (!scored.ok) {
      return scored;
    }
    return ok(scored.value.map((entry) => entry.card));
  }

  /**
   * Executes ACL-isolated 2-stage FTS5 search with strictly isolated BM25 scoring.
   * `memory_items_fts MATCH ?` is used strictly as a boolean inverted-index matcher;
   * global SQLite `bm25(memory_items_fts)` is NEVER invoked so records in forbidden tenants,
   * unauthorized scopes, or revoked/expired lifecycles cannot perturb IDF, avgdl, order, or scores.
   */
  public searchMemoryCardsWithScores(
    input: MemorySearchQuery,
  ): Result<ScoredMemoryCard[], StorageError> {
    const limit = input.limit ?? DEFAULT_SEARCH_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) {
      return err(
        new StorageError(
          'INVALID_QUERY',
          `Search limit must be an integer between 1 and ${MAX_SEARCH_LIMIT}`,
          { details: { limit } },
        ),
      );
    }

    if (input.scopes.length === 0) {
      return ok([]);
    }

    if (input.epistemicTypes !== undefined && input.epistemicTypes.length === 0) {
      return ok([]);
    }

    const terms = extractSearchTerms(input.query);
    const ftsQuery = buildFts5Query(input.query);
    if (terms.length === 0 || ftsQuery === null) {
      return ok([]);
    }

    const asOf = input.asOf ?? new Date().toISOString();
    const authParams: unknown[] = [asOf];
    const authWhereClauses: string[] = [
      "m.lifecycle = 'active'",
      '(m.valid_to IS NULL OR m.valid_to > ?)',
    ];

    const scopeTenantClause = buildScopeTenantWhereClause(input.scopes, input.tenantId, authParams);
    if (scopeTenantClause === null) {
      return ok([]);
    }
    authWhereClauses.push(scopeTenantClause);

    if (input.projectId !== undefined) {
      if (input.projectId === null) {
        authWhereClauses.push('m.project_id IS NULL');
      } else if (input.includeGlobalPersonal === true) {
        authParams.push(input.projectId);
        // scopeTenantClause above already enforces allowed scopes & tenant_id in SQL WHERE.
        authWhereClauses.push(
          "(m.project_id = ? OR (m.scope = 'personal' AND m.project_id IS NULL) OR (m.scope = 'org' AND m.project_id IS NULL))",
        );
      } else {
        authParams.push(input.projectId);
        authWhereClauses.push('m.project_id = ?');
      }
    }

    if (input.epistemicTypes !== undefined && input.epistemicTypes.length > 0) {
      const uniqueTypes = [...new Set(input.epistemicTypes)];
      const placeholders = uniqueTypes.map(() => '?').join(', ');
      authParams.push(...uniqueTypes);
      authWhereClauses.push(`m.epistemic_type IN (${placeholders})`);
    }

    const authWhereSql = authWhereClauses.join(' AND ');
    const ftsWhereSql = ['memory_items_fts MATCH ?', ...authWhereClauses].join(' AND ');

    const candidateSql = `
      SELECT
        m.id,
        m.scope,
        m.epistemic_type,
        m.lifecycle,
        m.origin,
        m.title,
        m.summary,
        m.valid_from,
        m.provenance_json,
        m.body_md,
        m.related_paths_json,
        m.updated_at
      FROM memory_items_fts
      INNER JOIN memory_items AS m ON m.rowid = memory_items_fts.rowid
      WHERE ${ftsWhereSql}
    `;

    try {
      const stage1Rows = this.db
        .prepare(candidateSql)
        .all(ftsQuery, ...authParams) as SearchCandidateRow[];

      if (stage1Rows.length > 0) {
        const stats = this.computeIsolatedCorpusStats(
          authWhereSql,
          ftsWhereSql,
          authParams,
          terms,
          false,
        );

        const scored = stage1Rows.map((row) => ({
          row,
          score: scoreDocumentIsolatedBm25(
            {
              title: row.title,
              summary: row.summary,
              bodyMd: row.body_md,
              relatedPathsJson: row.related_paths_json,
            },
            terms,
            stats,
            { allowStemPrefix: false },
          ),
        }));

        scored.sort((a, b) => {
          if (a.score !== b.score) {
            return b.score - a.score;
          }
          if (a.row.updated_at > b.row.updated_at) return -1;
          if (a.row.updated_at < b.row.updated_at) return 1;
          if (a.row.id > b.row.id) return -1;
          if (a.row.id < b.row.id) return 1;
          return 0;
        });

        const results: ScoredMemoryCard[] = [];
        for (const entry of scored.slice(0, limit)) {
          const mapped = mapRowToMemoryCard(entry.row);
          if (!mapped.ok) {
            return mapped;
          }
          results.push({ card: mapped.value, score: entry.score });
        }
        return ok(results);
      }

      const relaxed = buildRelaxedFts5Query(input.query);
      if (relaxed === null) {
        return ok([]);
      }

      const candidateRows = this.db
        .prepare(candidateSql)
        .all(relaxed.ftsQuery, ...authParams) as SearchCandidateRow[];

      const matchedCandidates: Array<{ row: SearchCandidateRow; matched: number }> = [];
      for (const row of candidateRows) {
        const searchableText = `${row.title}\n${row.summary}\n${row.body_md}\n${row.related_paths_json}`;
        const matched = countMatchedSearchTerms(searchableText, relaxed.terms);
        if (matched >= relaxed.minMatchedTerms) {
          matchedCandidates.push({ row, matched });
        }
      }

      if (matchedCandidates.length === 0) {
        return ok([]);
      }

      const relaxedStats = this.computeIsolatedCorpusStats(
        authWhereSql,
        ftsWhereSql,
        authParams,
        relaxed.terms,
        true,
      );

      const scored = matchedCandidates.map(({ row, matched }) => ({
        row,
        matched,
        score: scoreDocumentIsolatedBm25(
          {
            title: row.title,
            summary: row.summary,
            bodyMd: row.body_md,
            relatedPathsJson: row.related_paths_json,
          },
          relaxed.terms,
          relaxedStats,
          { allowStemPrefix: true },
        ),
      }));

      scored.sort((a, b) => {
        if (a.matched !== b.matched) {
          return b.matched - a.matched;
        }
        if (a.score !== b.score) {
          return b.score - a.score;
        }
        if (a.row.updated_at > b.row.updated_at) return -1;
        if (a.row.updated_at < b.row.updated_at) return 1;
        if (a.row.id > b.row.id) return -1;
        if (a.row.id < b.row.id) return 1;
        return 0;
      });

      const results: ScoredMemoryCard[] = [];
      for (const entry of scored.slice(0, limit)) {
        const mapped = mapRowToMemoryCard(entry.row);
        if (!mapped.ok) {
          return mapped;
        }
        results.push({ card: mapped.value, score: entry.score });
      }
      return ok(results);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', 'FTS5 search query failed', {
          cause,
          details: { ftsQuery },
        }),
      );
    }
  }

  public listContestedItems(filter: ContestedFilter): Result<MemoryCard[], StorageError> {
    const params: unknown[] = [];
    const scopeTenantClause = buildScopeTenantWhereClause(filter.scopes, filter.tenantId, params);
    if (scopeTenantClause === null) {
      return ok([]);
    }

    const whereClauses: string[] = ["m.lifecycle = 'contested'", scopeTenantClause];
    if (filter.projectId !== undefined) {
      if (filter.projectId === null) {
        whereClauses.push('m.project_id IS NULL');
      } else {
        params.push(filter.projectId);
        whereClauses.push('m.project_id = ?');
      }
    }

    try {
      const rows = this.db
        .prepare(
          `SELECT
            m.id, m.scope, m.epistemic_type, m.lifecycle, m.origin,
            m.title, m.summary, m.valid_from, m.provenance_json
          FROM memory_items AS m
          WHERE ${whereClauses.join(' AND ')}
          ORDER BY m.updated_at DESC`,
        )
        .all(...params) as MemoryCardRow[];

      const cards: MemoryCard[] = [];
      for (const row of rows) {
        const mapped = mapRowToMemoryCard(row);
        if (!mapped.ok) {
          return mapped;
        }
        cards.push(mapped.value);
      }
      return ok(cards);
    } catch (cause) {
      return err(new StorageError('SQLITE_ERROR', 'Failed to list contested items', { cause }));
    }
  }

  public listRecentActiveCards(
    filter: RecentActiveCardsFilter,
  ): Result<MemoryCard[], StorageError> {
    const entries = this.listActiveCardsForBootstrap(filter);
    if (!entries.ok) {
      return entries;
    }
    return ok(entries.value.map((entry) => entry.card));
  }

  public listActiveCardsForBootstrap(
    filter: RecentActiveCardsFilter,
  ): Result<BootstrapActiveCard[], StorageError> {
    const limit = filter.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      return err(
        new StorageError(
          'INVALID_QUERY',
          'listRecentActiveCards limit must be an integer between 1 and 200',
          { details: { limit } },
        ),
      );
    }

    const asOf = filter.asOf ?? new Date().toISOString();
    const params: unknown[] = [asOf];
    const scopeTenantClause = buildScopeTenantWhereClause(filter.scopes, filter.tenantId, params);
    if (scopeTenantClause === null) {
      return ok([]);
    }

    const whereClauses: string[] = [
      "m.lifecycle = 'active'",
      '(m.valid_to IS NULL OR m.valid_to > ?)',
      scopeTenantClause,
    ];

    if (filter.projectId !== undefined) {
      if (filter.projectId === null) {
        whereClauses.push('m.project_id IS NULL');
      } else if (filter.includeGlobalPersonal === true) {
        params.push(filter.projectId);
        whereClauses.push(
          "(m.project_id = ? OR (m.scope = 'personal' AND m.project_id IS NULL) OR (m.scope = 'org' AND m.project_id IS NULL))",
        );
      } else {
        params.push(filter.projectId);
        whereClauses.push('m.project_id = ?');
      }
    }

    if (filter.updatedAfter !== undefined) {
      if (filter.updatedAfterId !== undefined) {
        params.push(filter.updatedAfter, filter.updatedAfter, filter.updatedAfterId);
        whereClauses.push('(m.updated_at > ? OR (m.updated_at = ? AND m.id > ?))');
      } else {
        params.push(filter.updatedAfter);
        whereClauses.push('m.updated_at > ?');
      }
    }

    params.push(limit);

    const sql = `
      SELECT
        m.id,
        m.scope,
        m.epistemic_type,
        m.lifecycle,
        m.origin,
        m.title,
        m.summary,
        m.valid_from,
        m.provenance_json,
        m.updated_at
      FROM memory_items AS m
      WHERE ${whereClauses.join(' AND ')}
      ORDER BY
        CASE m.epistemic_type
          WHEN 'constraint' THEN 1
          WHEN 'gotcha' THEN 1
          WHEN 'decision' THEN 2
          WHEN 'proposal' THEN 3
          WHEN 'observation' THEN 3
          ELSE 4
        END ASC,
        m.updated_at DESC,
        CASE m.epistemic_type
          WHEN 'constraint' THEN 1
          WHEN 'gotcha' THEN 2
          WHEN 'decision' THEN 3
          WHEN 'proposal' THEN 4
          WHEN 'observation' THEN 5
          ELSE 6
        END ASC,
        m.id DESC
      LIMIT ?
    `;

    try {
      const rows = this.db.prepare(sql).all(...params) as BootstrapActiveCardRow[];
      const entries: BootstrapActiveCard[] = [];
      for (const row of rows) {
        const mapped = mapRowToMemoryCard(row);
        if (!mapped.ok) {
          return mapped;
        }
        entries.push({
          card: mapped.value,
          updated_at: row.updated_at,
        });
      }
      return ok(entries);
    } catch (cause) {
      return err(new StorageError('SQLITE_ERROR', 'Failed to list recent active cards', { cause }));
    }
  }

  public listInvalidatedItemsByIds(
    filter: InvalidatedItemsFilter,
  ): Result<InvalidatedMemoryRef[], StorageError> {
    const uniqueIds = [...new Set(filter.ids)].filter((id) => id.length > 0);
    if (uniqueIds.length === 0) {
      return ok([]);
    }

    const asOf = filter.asOf ?? new Date().toISOString();
    const params: unknown[] = [asOf];
    const idPlaceholders = uniqueIds.map(() => '?').join(', ');
    params.push(...uniqueIds);
    params.push(asOf);

    const scopeTenantClause = buildScopeTenantWhereClause(filter.scopes, filter.tenantId, params);
    if (scopeTenantClause === null) {
      return ok([]);
    }

    const whereClauses: string[] = [
      `m.id IN (${idPlaceholders})`,
      "(m.lifecycle IN ('superseded', 'expired', 'rejected', 'contested') OR (m.lifecycle = 'active' AND m.valid_to IS NOT NULL AND m.valid_to <= ?))",
      scopeTenantClause,
    ];

    if (filter.projectId !== undefined) {
      if (filter.projectId === null) {
        whereClauses.push('m.project_id IS NULL');
      } else if (filter.includeGlobalPersonal === true) {
        params.push(filter.projectId);
        whereClauses.push(
          "(m.project_id = ? OR (m.scope = 'personal' AND m.project_id IS NULL) OR (m.scope = 'org' AND m.project_id IS NULL))",
        );
      } else {
        params.push(filter.projectId);
        whereClauses.push("(m.project_id = ? OR (m.scope = 'org' AND m.project_id IS NULL))");
      }
    }

    if (filter.updatedAfter !== undefined) {
      let timeClause: string;
      if (filter.updatedAfterId !== undefined) {
        params.push(
          filter.updatedAfter,
          filter.updatedAfter,
          filter.updatedAfterId,
          filter.updatedAfter,
          asOf,
        );
        timeClause =
          "((m.updated_at > ? OR (m.updated_at = ? AND m.id > ?)) OR (m.lifecycle = 'active' AND m.valid_to IS NOT NULL AND m.valid_to > ? AND m.valid_to <= ?))";
      } else {
        params.push(filter.updatedAfter, filter.updatedAfter, asOf);
        timeClause =
          "(m.updated_at > ? OR (m.lifecycle = 'active' AND m.valid_to IS NOT NULL AND m.valid_to > ? AND m.valid_to <= ?))";
      }

      if (filter.alwaysIncludeContested === true) {
        whereClauses.push(`(m.lifecycle = 'contested' OR ${timeClause})`);
      } else {
        whereClauses.push(timeClause);
      }
    }

    const sql = `
      SELECT
        m.id,
        m.scope,
        m.epistemic_type,
        CASE
          WHEN m.lifecycle = 'active' AND m.valid_to IS NOT NULL AND m.valid_to <= ? THEN 'expired'
          ELSE m.lifecycle
        END AS lifecycle,
        m.title,
        m.updated_at,
        (
          SELECT r.id
          FROM memory_items AS r
          WHERE r.replaces_id = m.id
            AND r.lifecycle = 'active'
            AND r.scope = m.scope
            AND ((r.tenant_id IS NULL AND m.tenant_id IS NULL) OR r.tenant_id = m.tenant_id)
          ORDER BY r.updated_at DESC, r.id DESC
          LIMIT 1
        ) AS replaced_by_id
      FROM memory_items AS m
      WHERE ${whereClauses.join(' AND ')}
      ORDER BY
        CASE
          WHEN m.lifecycle = 'contested' THEN 1
          WHEN m.lifecycle = 'superseded' THEN 2
          WHEN m.lifecycle = 'expired' OR (m.lifecycle = 'active' AND m.valid_to IS NOT NULL AND m.valid_to <= ?) THEN 3
          WHEN m.lifecycle = 'rejected' THEN 4
          ELSE 5
        END ASC,
        m.updated_at DESC,
        m.id DESC
    `;

    params.push(asOf);

    try {
      const rows = this.db.prepare(sql).all(...params) as InvalidatedMemoryRow[];
      const refs: InvalidatedMemoryRef[] = rows.map((row) => ({
        id: row.id,
        scope: row.scope as Scope,
        epistemic_type: row.epistemic_type as EpistemicType,
        lifecycle: row.lifecycle as InvalidatedLifecycle,
        title: row.title,
        updated_at: row.updated_at,
        replaced_by_id: row.replaced_by_id,
      }));
      return ok(refs);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', 'Failed to list invalidated items by IDs', { cause }),
      );
    }
  }

  public replacePersonalItemsTransaction(
    entries: readonly IndexedPersonalEntry[],
  ): Result<number, StorageError> {
    try {
      const deletePersonalStmt = this.db.prepare(
        "DELETE FROM memory_items WHERE scope = 'personal'",
      );
      const insertStmt = this.db.prepare(
        `INSERT INTO memory_items (
          id, tenant_id, project_id, scope, epistemic_type, lifecycle, origin,
          title, summary, body_md, valid_from, valid_to, replaces_id,
          authority, anchor, audience_json,
          related_paths_json, commit_sha, provenance_json, file_path,
          version, content_hash, updated_at, fts_doc_tokens
        ) VALUES (
          @id, @tenant_id, @project_id, @scope, @epistemic_type, @lifecycle, @origin,
          @title, @summary, @body_md, @valid_from, @valid_to, @replaces_id,
          @authority, @anchor, @audience_json,
          @related_paths_json, @commit_sha, @provenance_json, @file_path,
          @version, @content_hash, @updated_at, @fts_doc_tokens
        )`,
      );
      const rebuildFtsStmt = this.db.prepare(
        "INSERT INTO memory_items_fts(memory_items_fts) VALUES('rebuild')",
      );

      const runTx = this.db.transaction((items: readonly IndexedPersonalEntry[]): number => {
        deletePersonalStmt.run();
        for (const entry of items) {
          const v = entry.item;
          const relatedPathsJson = JSON.stringify(v.related_paths);
          const ftsDocTokens = countDocumentSearchTokens({
            title: v.title,
            summary: v.summary,
            bodyMd: v.body_md,
            relatedPathsJson,
          });
          insertStmt.run({
            id: v.id,
            tenant_id: v.tenant_id,
            project_id: v.project_id,
            scope: v.scope,
            epistemic_type: v.epistemic_type,
            lifecycle: v.lifecycle,
            origin: v.origin,
            title: v.title,
            summary: v.summary,
            body_md: v.body_md,
            valid_from: v.valid_from,
            valid_to: v.valid_to,
            replaces_id: v.replaces_id ?? v.supersedes ?? null,
            authority: v.authority ?? null,
            anchor: v.anchor ?? null,
            audience_json: v.audience !== undefined ? JSON.stringify(v.audience) : null,
            related_paths_json: relatedPathsJson,
            commit_sha: v.commit_sha,
            provenance_json: JSON.stringify(v.provenance),
            file_path: entry.relativePath,
            version: v.version,
            content_hash: v.content_hash,
            updated_at: v.updated_at,
            fts_doc_tokens: ftsDocTokens,
          });
        }
        rebuildFtsStmt.run();
        return items.length;
      });

      const count = runTx(entries);
      return ok(count);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', 'Failed to rebuild personal items index transactionally', {
          cause,
        }),
      );
    }
  }

  public saveHandoffPacket(packet: HandoffPacket): Result<void, StorageError> {
    const validated = HandoffPacketSchema.safeParse(packet);
    if (!validated.success) {
      return err(
        new StorageError('SQLITE_ERROR', 'Refusing to save invalid HandoffPacket', {
          details: { issues: validated.error.issues },
        }),
      );
    }

    const p = validated.data;
    try {
      this.db
        .prepare(
          `INSERT INTO handoff_packets (
            id, repo_id, agent_from, branch, head_sha, diff_stat,
            modified_files_json, failing_checks_json, summary,
            next_steps_json, open_questions_json, blockers_json,
            checksum, created_at
          ) VALUES (
            @id, @repo_id, @agent_from, @branch, @head_sha, @diff_stat,
            @modified_files_json, @failing_checks_json, @summary,
            @next_steps_json, @open_questions_json, @blockers_json,
            @checksum, @created_at
          )`,
        )
        .run({
          id: p.id,
          repo_id: p.repo_id,
          agent_from: p.agent_from,
          branch: p.branch,
          head_sha: p.head_sha,
          diff_stat: p.diff_stat,
          modified_files_json: JSON.stringify(p.modified_files),
          failing_checks_json: JSON.stringify(p.failing_checks),
          summary: p.summary,
          next_steps_json: JSON.stringify(p.next_steps),
          open_questions_json: JSON.stringify(p.open_questions),
          blockers_json: JSON.stringify(p.blockers),
          checksum: p.checksum,
          created_at: p.created_at,
        });
      return ok(undefined);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to save HandoffPacket "${p.id}"`, { cause }),
      );
    }
  }

  public getHandoffPacketById(id: string): Result<HandoffPacket | null, StorageError> {
    try {
      const row = this.db.prepare('SELECT * FROM handoff_packets WHERE id = ? LIMIT 1').get(id) as
        HandoffPacketRow | undefined;

      if (row === undefined) {
        return ok(null);
      }

      return mapRowToHandoffPacket(row);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to read HandoffPacket "${id}"`, { cause }),
      );
    }
  }

  public getLatestHandoffPacket(repoId: string): Result<HandoffPacket | null, StorageError> {
    try {
      const row = this.db
        .prepare(
          'SELECT * FROM handoff_packets WHERE repo_id = ? ORDER BY created_at DESC, id DESC LIMIT 1',
        )
        .get(repoId) as HandoffPacketRow | undefined;

      if (row === undefined) {
        return ok(null);
      }

      return mapRowToHandoffPacket(row);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to read latest HandoffPacket for "${repoId}"`, {
          cause,
        }),
      );
    }
  }

  public saveMemoryReceipt(receipt: MemoryReceipt): Result<void, StorageError> {
    const validated = MemoryReceiptSchema.safeParse(receipt);
    if (!validated.success) {
      return err(
        new StorageError('SQLITE_ERROR', 'Refusing to save invalid MemoryReceipt', {
          details: { issues: validated.error.issues },
        }),
      );
    }

    const r = validated.data;
    try {
      this.db
        .prepare(
          `INSERT INTO memory_receipts (
            id, session_id, agent, repo_id, handoff_id, injected_item_ids_json,
            token_count, bootstrap_hash, created_at
          ) VALUES (
            @id, @session_id, @agent, @repo_id, @handoff_id, @injected_item_ids_json,
            @token_count, @bootstrap_hash, @created_at
          )`,
        )
        .run({
          id: r.id,
          session_id: r.session_id,
          agent: r.agent,
          repo_id: r.repo_id,
          handoff_id: r.handoff_id,
          injected_item_ids_json: JSON.stringify(r.injected_item_ids),
          token_count: r.token_count,
          bootstrap_hash: r.bootstrap_hash,
          created_at: r.created_at,
        });
      return ok(undefined);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to save MemoryReceipt "${r.id}"`, { cause }),
      );
    }
  }

  public getMemoryReceiptById(id: string): Result<MemoryReceipt | null, StorageError> {
    try {
      const row = this.db.prepare('SELECT * FROM memory_receipts WHERE id = ? LIMIT 1').get(id) as
        MemoryReceiptRow | undefined;

      if (row === undefined) {
        return ok(null);
      }

      return mapRowToMemoryReceipt(row);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to read MemoryReceipt "${id}"`, { cause }),
      );
    }
  }

  public getLatestMemoryReceipt(repoId: string): Result<MemoryReceipt | null, StorageError> {
    try {
      const row = this.db
        .prepare(
          'SELECT * FROM memory_receipts WHERE repo_id = ? ORDER BY created_at DESC, id DESC LIMIT 1',
        )
        .get(repoId) as MemoryReceiptRow | undefined;

      if (row === undefined) {
        return ok(null);
      }

      return mapRowToMemoryReceipt(row);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to read latest MemoryReceipt for "${repoId}"`, {
          cause,
        }),
      );
    }
  }

  public listRecentMemoryReceipts(
    filter: RecentMemoryReceiptsFilter,
  ): Result<MemoryReceipt[], StorageError> {
    const limit = filter.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return err(
        new StorageError(
          'INVALID_QUERY',
          'listRecentMemoryReceipts limit must be an integer between 1 and 100',
          { details: { limit } },
        ),
      );
    }

    const params: unknown[] = [];
    const whereClauses: string[] = [];

    if (filter.repoId !== undefined) {
      params.push(filter.repoId);
      whereClauses.push('repo_id = ?');
    }

    if (filter.allowedRepoIds !== undefined && filter.allowedRepoIds !== null) {
      if (filter.allowedRepoIds.length === 0) {
        return ok([]);
      }
      const placeholders = filter.allowedRepoIds.map(() => '?').join(', ');
      params.push(...filter.allowedRepoIds);
      whereClauses.push(`repo_id IN (${placeholders})`);
    }

    if (filter.agent !== undefined) {
      params.push(filter.agent);
      whereClauses.push('agent = ?');
    }

    if (filter.sessionId !== undefined) {
      params.push(filter.sessionId);
      whereClauses.push('session_id = ?');
    }

    if (filter.excludeReceiptId !== undefined) {
      params.push(filter.excludeReceiptId);
      whereClauses.push('id != ?');
    }

    if (filter.upToCreatedAt !== undefined) {
      if (filter.upToId !== undefined) {
        params.push(filter.upToCreatedAt, filter.upToCreatedAt, filter.upToId);
        whereClauses.push('(created_at < ? OR (created_at = ? AND id <= ?))');
      } else {
        params.push(filter.upToCreatedAt);
        whereClauses.push('created_at <= ?');
      }
    }

    params.push(limit);

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM memory_receipts ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ?`,
        )
        .all(...params) as MemoryReceiptRow[];

      const receipts: MemoryReceipt[] = [];
      for (const row of rows) {
        const mapped = mapRowToMemoryReceipt(row);
        if (!mapped.ok) {
          return mapped;
        }
        receipts.push(mapped.value);
      }

      return ok(receipts);
    } catch (cause) {
      return err(
        new StorageError(
          'SQLITE_ERROR',
          `Failed to list recent MemoryReceipts${filter.repoId !== undefined ? ` for "${filter.repoId}"` : ''}`,
          { cause },
        ),
      );
    }
  }

  public listActiveItemsForLint(
    filter: ActiveItemsForLintFilter,
  ): Result<MemoryItem[], StorageError> {
    const limit = filter.limit ?? 500;
    if (!Number.isInteger(limit) || limit < 1 || limit > 2000) {
      return err(
        new StorageError(
          'INVALID_QUERY',
          'listActiveItemsForLint limit must be an integer between 1 and 2000',
          { details: { limit } },
        ),
      );
    }

    if (filter.scopes.length === 0) {
      return ok([]);
    }

    if (filter.epistemicTypes !== undefined && filter.epistemicTypes.length === 0) {
      return ok([]);
    }

    const params: unknown[] = [];
    const scopeTenantClause = buildScopeTenantWhereClause(filter.scopes, filter.tenantId, params);
    if (scopeTenantClause === null) {
      return ok([]);
    }

    // Invariant 6: Enforce lifecycle='active', scope/tenant, and project ACL strictly in SQL WHERE.
    const whereClauses: string[] = ["m.lifecycle = 'active'", scopeTenantClause];

    if (filter.projectId !== undefined) {
      if (filter.projectId === null) {
        whereClauses.push('m.project_id IS NULL');
      } else if (filter.includeGlobalPersonal === true) {
        params.push(filter.projectId);
        whereClauses.push("(m.project_id = ? OR (m.scope = 'personal' AND m.project_id IS NULL))");
      } else {
        params.push(filter.projectId);
        whereClauses.push('m.project_id = ?');
      }
    }

    if (filter.allowedProjectIds !== undefined && filter.allowedProjectIds !== null) {
      if (filter.allowedProjectIds.length === 0) {
        whereClauses.push('m.project_id IS NULL');
      } else {
        const projPlaceholders = filter.allowedProjectIds.map(() => '?').join(', ');
        params.push(...filter.allowedProjectIds);
        whereClauses.push(`(m.project_id IS NULL OR m.project_id IN (${projPlaceholders}))`);
      }
    }

    if (filter.epistemicTypes !== undefined && filter.epistemicTypes.length > 0) {
      const typePlaceholders = filter.epistemicTypes.map(() => '?').join(', ');
      params.push(...filter.epistemicTypes);
      whereClauses.push(`m.epistemic_type IN (${typePlaceholders})`);
    }

    params.push(limit);

    const sql = `
      SELECT m.*
      FROM memory_items AS m
      WHERE ${whereClauses.join(' AND ')}
      ORDER BY
        CASE m.epistemic_type
          WHEN 'gotcha' THEN 1
          WHEN 'decision' THEN 2
          WHEN 'constraint' THEN 3
          WHEN 'proposal' THEN 4
          ELSE 5
        END ASC,
        m.updated_at DESC,
        m.id DESC
      LIMIT ?
    `;

    try {
      const rows = this.db.prepare(sql).all(...params) as MemoryItemRow[];
      const items: MemoryItem[] = [];
      for (const row of rows) {
        const mapped = mapRowToMemoryItem(row);
        if (!mapped.ok) {
          return mapped;
        }
        items.push(mapped.value);
      }
      return ok(items);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', 'Failed to list active items for commit lint', { cause }),
      );
    }
  }

  /**
   * Lists temporally valid (`valid_from <= asOf AND (valid_to IS NULL OR valid_to > asOf)`)
   * active MemoryItems strictly filtered by SQL-level scope, tenant, and project ACLs for
   * `context.compile()` (SEC-009).
   */
  public listActiveItemsForCompile(
    filter: ActiveItemsForCompileFilter,
  ): Result<MemoryItem[], StorageError> {
    const limit = Math.max(1, Math.min(filter.limit ?? 500, 2000));
    if (filter.scopes.length === 0) {
      return ok([]);
    }

    const params: unknown[] = [];
    const scopeTenantClause = buildScopeTenantWhereClause(filter.scopes, filter.tenantId, params);
    if (scopeTenantClause === null) {
      return ok([]);
    }

    params.push(filter.asOf, filter.asOf);
    const whereClauses: string[] = [
      "m.lifecycle = 'active'",
      scopeTenantClause,
      'm.valid_from <= ?',
      '(m.valid_to IS NULL OR m.valid_to > ?)',
    ];

    if (filter.projectId !== undefined && filter.projectId !== null) {
      params.push(filter.projectId);
      if (filter.includeGlobalPersonal === true) {
        whereClauses.push(
          "(m.project_id = ? OR m.scope = 'org' OR (m.scope = 'personal' AND m.project_id IS NULL))",
        );
      } else {
        whereClauses.push("(m.project_id = ? OR m.scope = 'org')");
      }
    }

    if (filter.allowedProjectIds !== undefined && filter.allowedProjectIds !== null) {
      if (filter.allowedProjectIds.length === 0) {
        whereClauses.push('m.project_id IS NULL');
      } else {
        const projPlaceholders = filter.allowedProjectIds.map(() => '?').join(', ');
        params.push(...filter.allowedProjectIds);
        whereClauses.push(`(m.project_id IS NULL OR m.project_id IN (${projPlaceholders}))`);
      }
    }

    params.push(limit);

    const sql = `
      SELECT m.*
      FROM memory_items AS m
      WHERE ${whereClauses.join(' AND ')}
      ORDER BY
        CASE COALESCE(m.authority, '')
          WHEN 'policy' THEN 1
          WHEN 'decision' THEN 2
          WHEN 'convention' THEN 3
          WHEN 'observation' THEN 4
          ELSE 5
        END ASC,
        CASE m.epistemic_type
          WHEN 'constraint' THEN 1
          WHEN 'decision' THEN 2
          WHEN 'gotcha' THEN 3
          WHEN 'observation' THEN 4
          ELSE 5
        END ASC,
        m.updated_at DESC,
        m.id DESC
      LIMIT ?
    `;

    try {
      const rows = this.db.prepare(sql).all(...params) as MemoryItemRow[];
      const items: MemoryItem[] = [];
      for (const row of rows) {
        const mapped = mapRowToMemoryItem(row);
        if (!mapped.ok) {
          return mapped;
        }
        items.push(mapped.value);
      }
      return ok(items);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', 'Failed to list active items for context.compile()', {
          cause,
        }),
      );
    }
  }

  /**
   * Checks whether any mandatory policy/constraint items (`authority = 'policy'` or
   * `epistemic_type = 'constraint'`) are currently in `contested` state within scope.
   */
  public listContestedMandatoryPolicies(filter: {
    readonly scopes: readonly Scope[];
    readonly tenantId?: string | null;
    readonly projectId?: string | null;
    readonly allowedProjectIds?: readonly string[] | null;
  }): Result<MemoryItem[], StorageError> {
    if (filter.scopes.length === 0) {
      return ok([]);
    }

    const params: unknown[] = [];
    const scopeTenantClause = buildScopeTenantWhereClause(filter.scopes, filter.tenantId, params);
    if (scopeTenantClause === null) {
      return ok([]);
    }

    const whereClauses: string[] = [
      "m.lifecycle = 'contested'",
      scopeTenantClause,
      "(m.authority = 'policy' OR m.epistemic_type = 'constraint')",
    ];

    if (filter.projectId !== undefined && filter.projectId !== null) {
      params.push(filter.projectId);
      whereClauses.push("(m.project_id = ? OR m.scope = 'org')");
    }

    if (filter.allowedProjectIds !== undefined && filter.allowedProjectIds !== null) {
      if (filter.allowedProjectIds.length === 0) {
        whereClauses.push('m.project_id IS NULL');
      } else {
        const projPlaceholders = filter.allowedProjectIds.map(() => '?').join(', ');
        params.push(...filter.allowedProjectIds);
        whereClauses.push(`(m.project_id IS NULL OR m.project_id IN (${projPlaceholders}))`);
      }
    }

    try {
      const rows = this.db
        .prepare(
          `SELECT m.* FROM memory_items AS m WHERE ${whereClauses.join(' AND ')} ORDER BY m.updated_at DESC LIMIT 50`,
        )
        .all(...params) as MemoryItemRow[];
      const items: MemoryItem[] = [];
      for (const row of rows) {
        const mapped = mapRowToMemoryItem(row);
        if (!mapped.ok) return mapped;
        items.push(mapped.value);
      }
      return ok(items);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', 'Failed to list contested mandatory policies', { cause }),
      );
    }
  }

  public getItemsForReceiptAudit(
    ids: readonly string[],
    access: ReceiptAuditAccessFilter,
  ): Result<Map<string, MemoryItem>, StorageError> {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0 || access.scopes.length === 0) {
      return ok(new Map());
    }

    const params: unknown[] = [...uniqueIds];
    const idPlaceholders = uniqueIds.map(() => '?').join(', ');
    const scopeTenantClause = buildScopeTenantWhereClause(access.scopes, access.tenantId, params);
    if (scopeTenantClause === null) {
      return ok(new Map());
    }

    const whereClauses: string[] = [`m.id IN (${idPlaceholders})`, scopeTenantClause];

    if (access.allowedProjectIds !== undefined && access.allowedProjectIds !== null) {
      if (access.allowedProjectIds.length === 0) {
        whereClauses.push('m.project_id IS NULL');
      } else {
        const projPlaceholders = access.allowedProjectIds.map(() => '?').join(', ');
        params.push(...access.allowedProjectIds);
        whereClauses.push(`(m.project_id IS NULL OR m.project_id IN (${projPlaceholders}))`);
      }
    }

    try {
      const rows = this.db
        .prepare(`SELECT m.* FROM memory_items AS m WHERE ${whereClauses.join(' AND ')}`)
        .all(...params) as MemoryItemRow[];

      const result = new Map<string, MemoryItem>();
      for (const row of rows) {
        const mapped = mapRowToMemoryItem(row);
        if (!mapped.ok) {
          return mapped;
        }
        result.set(mapped.value.id, mapped.value);
      }
      return ok(result);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', 'Failed to load memory items for receipt audit', {
          cause,
        }),
      );
    }
  }

  public listReviewQueue(filter: ReviewQueueFilter): Result<ReviewQueueItem[], StorageError> {
    const limit = filter.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      return err(
        new StorageError(
          'INVALID_QUERY',
          'listReviewQueue limit must be an integer between 1 and 200',
          { details: { limit } },
        ),
      );
    }

    const sharedScopes = [...new Set(filter.scopes)].filter(
      (scope): scope is 'project' | 'org' => scope === 'project' || scope === 'org',
    );
    if (sharedScopes.length === 0) {
      return ok([]);
    }

    const statuses: readonly ReviewQueueLifecycle[] =
      filter.statuses !== undefined && filter.statuses.length > 0
        ? [...new Set(filter.statuses)]
        : ['proposed', 'contested'];

    const params: unknown[] = [];
    const scopeTenantClause = buildScopeTenantWhereClause(sharedScopes, filter.tenantId, params);
    if (scopeTenantClause === null) {
      return ok([]);
    }

    const statusPlaceholders = statuses.map(() => '?').join(', ');
    params.push(...statuses);

    const whereClauses: string[] = [scopeTenantClause, `m.lifecycle IN (${statusPlaceholders})`];

    if (filter.projectId !== undefined) {
      if (filter.projectId === null) {
        whereClauses.push('m.project_id IS NULL');
      } else {
        params.push(filter.projectId);
        whereClauses.push('m.project_id = ?');
      }
    }

    if (filter.allowedProjectIds !== undefined && filter.allowedProjectIds !== null) {
      if (filter.allowedProjectIds.length === 0) {
        whereClauses.push('m.project_id IS NULL');
      } else {
        const projPlaceholders = filter.allowedProjectIds.map(() => '?').join(', ');
        params.push(...filter.allowedProjectIds);
        whereClauses.push(`(m.project_id IS NULL OR m.project_id IN (${projPlaceholders}))`);
      }
    }

    params.push(limit);

    const sql = `
      SELECT m.*
      FROM memory_items AS m
      WHERE ${whereClauses.join(' AND ')}
      ORDER BY
        CASE m.lifecycle
          WHEN 'contested' THEN 0
          ELSE 1
        END ASC,
        m.updated_at DESC,
        m.id DESC
      LIMIT ?
    `;

    try {
      const rows = this.db.prepare(sql).all(...params) as MemoryItemRow[];
      const items: ReviewQueueItem[] = [];
      for (const row of rows) {
        const mapped = mapRowToReviewQueueItem(row);
        if (!mapped.ok) {
          return mapped;
        }
        items.push(mapped.value);
      }
      return ok(items);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', 'Failed to list quarantine review queue', { cause }),
      );
    }
  }

  public approveMemoryItem(
    input: ApproveMemoryItemInput,
  ): Result<ApproveMemoryItemResult, StorageError> {
    const actorId = input.actorId.trim();
    if (actorId.length === 0) {
      return err(new StorageError('INVALID_QUERY', 'actorId must be a non-empty string'));
    }

    const reason =
      input.reason !== undefined && input.reason.trim().length > 0 ? input.reason.trim() : null;
    const channel: 'cli' | 'telegram_hitl' = input.channel ?? 'cli';
    const approvedBy =
      input.approvedBy !== undefined &&
      input.approvedBy !== null &&
      input.approvedBy.trim().length > 0
        ? input.approvedBy.trim()
        : actorId;
    const humanMessageId =
      input.humanMessageId !== undefined &&
      input.humanMessageId !== null &&
      input.humanMessageId.trim().length > 0
        ? input.humanMessageId.trim()
        : null;

    const selectByIdStmt = this.db.prepare('SELECT * FROM memory_items WHERE id = ? LIMIT 1');
    const updateLifecycleStmt = this.db.prepare(
      `UPDATE memory_items
       SET lifecycle = @lifecycle,
           valid_to = @valid_to,
           version = @version,
           updated_at = @updated_at
       WHERE id = @id`,
    );
    const insertAuditStmt = this.db.prepare(
      `INSERT INTO memory_review_audit (
        id, item_id, target_item_id, action, actor_id, actor_kind,
        previous_lifecycle, new_lifecycle, reason, channel, approved_by, human_message_id, created_at
      ) VALUES (
        @id, @item_id, @target_item_id, @action, @actor_id, @actor_kind,
        @previous_lifecycle, @new_lifecycle, @reason, @channel, @approved_by, @human_message_id, @created_at
      )`,
    );

    const runTx = this.db.transaction((): Result<ApproveMemoryItemResult, StorageError> => {
      const row = selectByIdStmt.get(input.id) as MemoryItemRow | undefined;
      if (row === undefined) {
        return err(new StorageError('NOT_FOUND', `Memory item "${input.id}" not found`));
      }

      const mappedItem = mapRowToMemoryItem(row);
      if (!mappedItem.ok) {
        return mappedItem;
      }
      const item = mappedItem.value;

      if (item.scope === 'personal') {
        if (!input.scopes.includes('personal')) {
          return err(new StorageError('NOT_FOUND', `Memory item "${input.id}" not found`));
        }
        return err(
          new StorageError(
            'SCOPE_VIOLATION',
            'Personal scope items do not enter quarantine and cannot be approved via review',
            { details: { id: item.id, scope: item.scope } },
          ),
        );
      }

      if (!input.scopes.includes(item.scope)) {
        return err(new StorageError('NOT_FOUND', `Memory item "${input.id}" not found`));
      }

      const expectedTenantId =
        typeof input.tenantId === 'string' && input.tenantId.length > 0 ? input.tenantId : null;
      if (item.tenant_id !== expectedTenantId) {
        return err(new StorageError('NOT_FOUND', `Memory item "${input.id}" not found`));
      }

      if (
        input.allowedProjectIds !== undefined &&
        input.allowedProjectIds !== null &&
        item.project_id !== null &&
        !input.allowedProjectIds.includes(item.project_id)
      ) {
        return err(new StorageError('NOT_FOUND', `Memory item "${input.id}" not found`));
      }

      if (item.lifecycle === 'contested' && input.resolveConflict !== true) {
        return err(
          new StorageError(
            'CONFLICT_RESOLUTION_REQUIRED',
            `Memory item "${item.id}" is in lifecycle "contested"; pass --resolve-conflict to explicitly promote it to "active" or reject it with "mb reject"`,
            { details: { id: item.id, lifecycle: item.lifecycle, replaces_id: item.replaces_id } },
          ),
        );
      }

      if (item.lifecycle !== 'proposed' && item.lifecycle !== 'contested') {
        return err(
          new StorageError(
            'INVALID_LIFECYCLE_TRANSITION',
            `Cannot approve memory item "${item.id}" in lifecycle "${item.lifecycle}"`,
            { details: { id: item.id, lifecycle: item.lifecycle } },
          ),
        );
      }

      // Defense-in-depth secret scan: never promote an item containing credentials to active.
      const secretScan = scanFieldsForSecrets({
        title: item.title,
        summary: item.summary,
        body_md: item.body_md,
        source_ref: item.provenance.source_ref,
        related_paths: item.related_paths.join('\n'),
      });
      if (!secretScan.clean) {
        return err(
          new StorageError('SECRET_DETECTED', formatSecretScanSummary(secretScan.findings), {
            details: {
              id: item.id,
              findings: secretScan.findings,
            },
          }),
        );
      }

      // Inspect replacement target before any writes so errors leave DB completely untouched.
      let target: MemoryItem | null = null;
      if (item.replaces_id !== null) {
        const targetRow = selectByIdStmt.get(item.replaces_id) as MemoryItemRow | undefined;
        if (targetRow !== undefined) {
          const mappedTarget = mapRowToMemoryItem(targetRow);
          if (!mappedTarget.ok) {
            return mappedTarget;
          }
          target = mappedTarget.value;

          if (!isReplacementBoundaryCompatible(item, target, input.allowedProjectIds)) {
            return err(
              new StorageError(
                'SCOPE_VIOLATION',
                `Replacement target "${target.id}" crosses scope, tenant, or project boundary`,
                {
                  details: {
                    item_id: item.id,
                    item_scope: item.scope,
                    item_project_id: item.project_id,
                    target_id: target.id,
                    target_scope: target.scope,
                    target_project_id: target.project_id,
                  },
                },
              ),
            );
          }
        }
      }

      const now = new Date().toISOString();

      // Case 1: Proposed item replacing a non-active or missing target -> conflict (contested).
      if (
        item.lifecycle === 'proposed' &&
        item.replaces_id !== null &&
        (target === null || target.lifecycle !== 'active')
      ) {
        const conflictTransition = transitionLifecycle({
          current: item.lifecycle,
          next: 'contested',
          actor: 'system',
          scope: item.scope,
        });
        if (!conflictTransition.ok) {
          return err(
            new StorageError('INVALID_LIFECYCLE_TRANSITION', conflictTransition.error.message, {
              details: conflictTransition.error.details,
            }),
          );
        }

        const conflictReason =
          target === null
            ? `Replacement target "${item.replaces_id}" was not found (expected "active")`
            : `Replacement target "${target.id}" is in lifecycle "${target.lifecycle}" (expected "active")`;

        const updatedItem: MemoryItem = {
          ...item,
          lifecycle: 'contested',
          version: item.version + 1,
          updated_at: now,
        };

        const auditEvent: ReviewAuditEvent = {
          id: generateUlid(),
          item_id: item.id,
          target_item_id: item.replaces_id,
          action: 'conflict_contested',
          actor_id: actorId,
          actor_kind: 'system',
          previous_lifecycle: item.lifecycle,
          new_lifecycle: 'contested',
          reason: conflictReason,
          channel,
          approved_by: approvedBy,
          human_message_id: humanMessageId,
          created_at: now,
        };

        updateLifecycleStmt.run({
          id: updatedItem.id,
          lifecycle: updatedItem.lifecycle,
          valid_to: updatedItem.valid_to,
          version: updatedItem.version,
          updated_at: updatedItem.updated_at,
        });
        insertAuditStmt.run(auditEvent);

        return ok({
          outcome: 'contested',
          item: updatedItem,
          supersededItem: null,
          conflictReason,
          auditEvent,
        });
      }

      // Case 2: Human approval (proposed -> active, or contested -> active with resolveConflict).
      const promoteTransition = transitionLifecycle({
        current: item.lifecycle,
        next: 'active',
        actor: 'human',
        scope: item.scope,
      });
      if (!promoteTransition.ok) {
        return err(
          new StorageError('INVALID_LIFECYCLE_TRANSITION', promoteTransition.error.message, {
            details: promoteTransition.error.details,
          }),
        );
      }

      let supersededItem: MemoryItem | null = null;
      if (target !== null && target.lifecycle === 'active') {
        const supersedeTransition = transitionLifecycle({
          current: target.lifecycle,
          next: 'superseded',
          actor: 'human',
          scope: target.scope,
        });
        if (!supersedeTransition.ok) {
          return err(
            new StorageError('INVALID_LIFECYCLE_TRANSITION', supersedeTransition.error.message, {
              details: supersedeTransition.error.details,
            }),
          );
        }

        supersededItem = {
          ...target,
          lifecycle: 'superseded',
          valid_to: resolveSupersededValidTo(target.valid_from, now),
          version: target.version + 1,
          updated_at: now,
        };
      }

      const updatedItem: MemoryItem = {
        ...item,
        lifecycle: 'active',
        version: item.version + 1,
        updated_at: now,
      };

      const auditEvent: ReviewAuditEvent = {
        id: generateUlid(),
        item_id: item.id,
        target_item_id: item.replaces_id,
        action: item.lifecycle === 'contested' ? 'resolve_contested' : 'approve',
        actor_id: actorId,
        actor_kind: 'human',
        previous_lifecycle: item.lifecycle,
        new_lifecycle: 'active',
        reason,
        channel,
        approved_by: approvedBy,
        human_message_id: humanMessageId,
        created_at: now,
      };

      if (supersededItem !== null) {
        updateLifecycleStmt.run({
          id: supersededItem.id,
          lifecycle: supersededItem.lifecycle,
          valid_to: supersededItem.valid_to,
          version: supersededItem.version,
          updated_at: supersededItem.updated_at,
        });
      }

      updateLifecycleStmt.run({
        id: updatedItem.id,
        lifecycle: updatedItem.lifecycle,
        valid_to: updatedItem.valid_to,
        version: updatedItem.version,
        updated_at: updatedItem.updated_at,
      });
      insertAuditStmt.run(auditEvent);

      return ok({
        outcome: 'approved',
        item: updatedItem,
        supersededItem,
        conflictReason: null,
        auditEvent,
      });
    });

    try {
      return runTx();
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to approve memory item "${input.id}"`, { cause }),
      );
    }
  }

  public rejectMemoryItem(
    input: RejectMemoryItemInput,
  ): Result<RejectMemoryItemResult, StorageError> {
    const actorId = input.actorId.trim();
    if (actorId.length === 0) {
      return err(new StorageError('INVALID_QUERY', 'actorId must be a non-empty string'));
    }

    const reason =
      input.reason !== undefined && input.reason.trim().length > 0 ? input.reason.trim() : null;
    const channel: 'cli' | 'telegram_hitl' = input.channel ?? 'cli';
    const approvedBy =
      input.approvedBy !== undefined &&
      input.approvedBy !== null &&
      input.approvedBy.trim().length > 0
        ? input.approvedBy.trim()
        : actorId;
    const humanMessageId =
      input.humanMessageId !== undefined &&
      input.humanMessageId !== null &&
      input.humanMessageId.trim().length > 0
        ? input.humanMessageId.trim()
        : null;

    const selectByIdStmt = this.db.prepare('SELECT * FROM memory_items WHERE id = ? LIMIT 1');
    const updateLifecycleStmt = this.db.prepare(
      `UPDATE memory_items
       SET lifecycle = @lifecycle,
           version = @version,
           updated_at = @updated_at
       WHERE id = @id`,
    );
    const insertAuditStmt = this.db.prepare(
      `INSERT INTO memory_review_audit (
        id, item_id, target_item_id, action, actor_id, actor_kind,
        previous_lifecycle, new_lifecycle, reason, channel, approved_by, human_message_id, created_at
      ) VALUES (
        @id, @item_id, @target_item_id, @action, @actor_id, @actor_kind,
        @previous_lifecycle, @new_lifecycle, @reason, @channel, @approved_by, @human_message_id, @created_at
      )`,
    );

    const runTx = this.db.transaction((): Result<RejectMemoryItemResult, StorageError> => {
      const row = selectByIdStmt.get(input.id) as MemoryItemRow | undefined;
      if (row === undefined) {
        return err(new StorageError('NOT_FOUND', `Memory item "${input.id}" not found`));
      }

      const mappedItem = mapRowToMemoryItem(row);
      if (!mappedItem.ok) {
        return mappedItem;
      }
      const item = mappedItem.value;

      if (item.scope === 'personal') {
        if (!input.scopes.includes('personal')) {
          return err(new StorageError('NOT_FOUND', `Memory item "${input.id}" not found`));
        }
        return err(
          new StorageError(
            'SCOPE_VIOLATION',
            'Personal scope items do not enter quarantine and cannot be rejected via review',
            { details: { id: item.id, scope: item.scope } },
          ),
        );
      }

      if (!input.scopes.includes(item.scope)) {
        return err(new StorageError('NOT_FOUND', `Memory item "${input.id}" not found`));
      }

      const expectedTenantId =
        typeof input.tenantId === 'string' && input.tenantId.length > 0 ? input.tenantId : null;
      if (item.tenant_id !== expectedTenantId) {
        return err(new StorageError('NOT_FOUND', `Memory item "${input.id}" not found`));
      }

      if (
        input.allowedProjectIds !== undefined &&
        input.allowedProjectIds !== null &&
        item.project_id !== null &&
        !input.allowedProjectIds.includes(item.project_id)
      ) {
        return err(new StorageError('NOT_FOUND', `Memory item "${input.id}" not found`));
      }

      const transition = transitionLifecycle({
        current: item.lifecycle,
        next: 'rejected',
        actor: 'human',
        scope: item.scope,
      });
      if (!transition.ok) {
        return err(
          new StorageError('INVALID_LIFECYCLE_TRANSITION', transition.error.message, {
            details: transition.error.details,
          }),
        );
      }

      const now = new Date().toISOString();
      const updatedItem: MemoryItem = {
        ...item,
        lifecycle: 'rejected',
        version: item.version + 1,
        updated_at: now,
      };

      const auditEvent: ReviewAuditEvent = {
        id: generateUlid(),
        item_id: item.id,
        target_item_id: item.replaces_id,
        action: 'reject',
        actor_id: actorId,
        actor_kind: 'human',
        previous_lifecycle: item.lifecycle,
        new_lifecycle: 'rejected',
        reason,
        channel,
        approved_by: approvedBy,
        human_message_id: humanMessageId,
        created_at: now,
      };

      updateLifecycleStmt.run({
        id: updatedItem.id,
        lifecycle: updatedItem.lifecycle,
        version: updatedItem.version,
        updated_at: updatedItem.updated_at,
      });
      insertAuditStmt.run(auditEvent);

      return ok({
        item: updatedItem,
        auditEvent,
      });
    });

    try {
      return runTx();
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to reject memory item "${input.id}"`, { cause }),
      );
    }
  }

  public listReviewAuditEvents(itemId: string): Result<ReviewAuditEvent[], StorageError> {
    try {
      const rows = this.db
        .prepare(
          'SELECT * FROM memory_review_audit WHERE item_id = ? ORDER BY created_at DESC, id DESC',
        )
        .all(itemId) as ReviewAuditEventRow[];

      const events: ReviewAuditEvent[] = [];
      for (const row of rows) {
        const mapped = mapRowToReviewAuditEvent(row);
        if (!mapped.ok) {
          return mapped;
        }
        events.push(mapped.value);
      }
      return ok(events);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to list review audit events for "${itemId}"`, {
          cause,
        }),
      );
    }
  }

  public getLeaseState(tenantId: string): Result<LeaseStateRecord | null, StorageError> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }

    try {
      const row = this.db
        .prepare('SELECT * FROM lease_state WHERE tenant_id = ? LIMIT 1')
        .get(validTenant.value) as LeaseStateRow | undefined;

      if (row === undefined) {
        return ok(null);
      }

      return ok({
        tenant_id: row.tenant_id,
        user_id: row.user_id,
        device_id: row.device_id,
        acl_version: Number(row.acl_version),
        sync_cursor: Number(row.sync_cursor),
        lease_issued_at: row.lease_issued_at,
        lease_expires_at: row.lease_expires_at,
        last_seen_utc: row.last_seen_utc,
        lease_signature: row.lease_signature,
        revoked: Number(row.revoked),
      });
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to read lease_state for "${tenantId}"`, {
          cause,
        }),
      );
    }
  }

  public listLeaseStates(): Result<LeaseStateRecord[], StorageError> {
    try {
      const rows = this.db
        .prepare('SELECT * FROM lease_state ORDER BY tenant_id ASC')
        .all() as LeaseStateRow[];
      return ok(
        rows.map((row) => ({
          tenant_id: row.tenant_id,
          user_id: row.user_id,
          device_id: row.device_id,
          acl_version: Number(row.acl_version),
          sync_cursor: Number(row.sync_cursor),
          lease_issued_at: row.lease_issued_at,
          lease_expires_at: row.lease_expires_at,
          last_seen_utc: row.last_seen_utc,
          lease_signature: row.lease_signature,
          revoked: Number(row.revoked),
        })),
      );
    } catch (cause) {
      return err(new StorageError('SQLITE_ERROR', 'Failed to list lease_state rows', { cause }));
    }
  }

  public upsertLeaseState(record: LeaseStateRecord): Result<void, StorageError> {
    const validTenant = validateTenantId(record.tenant_id);
    if (!validTenant.ok) {
      return validTenant;
    }

    try {
      this.db
        .prepare(
          `INSERT INTO lease_state (
            tenant_id, user_id, device_id, acl_version, sync_cursor,
            lease_issued_at, lease_expires_at, last_seen_utc, lease_signature, revoked
          ) VALUES (
            @tenant_id, @user_id, @device_id, @acl_version, @sync_cursor,
            @lease_issued_at, @lease_expires_at, @last_seen_utc, @lease_signature, @revoked
          )
          ON CONFLICT(tenant_id) DO UPDATE SET
            user_id = excluded.user_id,
            device_id = excluded.device_id,
            acl_version = excluded.acl_version,
            sync_cursor = excluded.sync_cursor,
            lease_issued_at = excluded.lease_issued_at,
            lease_expires_at = excluded.lease_expires_at,
            last_seen_utc = excluded.last_seen_utc,
            lease_signature = excluded.lease_signature,
            revoked = excluded.revoked`,
        )
        .run({
          tenant_id: validTenant.value,
          user_id: record.user_id,
          device_id: record.device_id,
          acl_version: record.acl_version,
          sync_cursor: record.sync_cursor,
          lease_issued_at: record.lease_issued_at,
          lease_expires_at: record.lease_expires_at,
          last_seen_utc: record.last_seen_utc,
          lease_signature: record.lease_signature,
          revoked: record.revoked,
        });
      return ok(undefined);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to upsert lease_state for "${record.tenant_id}"`, {
          cause,
        }),
      );
    }
  }

  public updateLeaseLastSeenUtc(tenantId: string, lastSeenUtc: string): Result<void, StorageError> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }

    const newMs = Date.parse(lastSeenUtc);
    if (Number.isNaN(newMs)) {
      return err(
        new StorageError('INVALID_QUERY', 'lastSeenUtc must be a valid ISO-8601 UTC date'),
      );
    }

    try {
      const existing = this.db
        .prepare('SELECT last_seen_utc FROM lease_state WHERE tenant_id = ? LIMIT 1')
        .get(validTenant.value) as { last_seen_utc: string } | undefined;

      if (existing === undefined) {
        return ok(undefined);
      }

      const existingMs = Date.parse(existing.last_seen_utc);
      if (!Number.isNaN(existingMs) && newMs <= existingMs) {
        return ok(undefined);
      }

      this.db
        .prepare('UPDATE lease_state SET last_seen_utc = ? WHERE tenant_id = ?')
        .run(lastSeenUtc, validTenant.value);
      return ok(undefined);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to update last_seen_utc for "${tenantId}"`, {
          cause,
        }),
      );
    }
  }

  public markLeaseRevoked(
    tenantId: string,
    options: PurgeTenantRecordsOptions = {},
  ): Result<boolean, StorageError> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }

    try {
      const updated = this.db
        .prepare('UPDATE lease_state SET revoked = 1, sync_cursor = 0 WHERE tenant_id = ?')
        .run(validTenant.value);

      if (updated.changes > 0) {
        return ok(true);
      }

      const nowIso = options.now ?? new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO lease_state (
            tenant_id, user_id, device_id, acl_version, sync_cursor,
            lease_issued_at, lease_expires_at, last_seen_utc, lease_signature, revoked
          ) VALUES (?, ?, ?, 0, 0, ?, ?, ?, '', 1)`,
        )
        .run(
          validTenant.value,
          options.userId ?? 'unknown',
          options.deviceId ?? 'unknown',
          nowIso,
          nowIso,
          nowIso,
        );
      return ok(true);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to mark lease_state revoked for "${tenantId}"`, {
          cause,
        }),
      );
    }
  }

  public enqueueOutboxOperation(input: EnqueueOutboxInput): Result<SyncOutboxRecord, StorageError> {
    const validTenant = validateTenantId(input.tenant_id);
    if (!validTenant.ok) {
      return validTenant;
    }

    const operationId = input.operation_id ?? generateUlid();
    const nowIso = input.now ?? new Date().toISOString();

    try {
      this.db
        .prepare(
          `INSERT INTO sync_outbox (
            operation_id, tenant_id, entity_id, expected_version, operation_type,
            payload_json, status, attempts, last_error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, NULL, ?, ?)`,
        )
        .run(
          operationId,
          validTenant.value,
          input.entity_id,
          input.expected_version,
          input.operation_type,
          JSON.stringify(input.payload),
          nowIso,
          nowIso,
        );

      return ok({
        operation_id: operationId,
        tenant_id: validTenant.value,
        entity_id: input.entity_id,
        expected_version: input.expected_version,
        operation_type: input.operation_type,
        payload: input.payload,
        status: 'pending',
        attempts: 0,
        last_error: null,
        created_at: nowIso,
        updated_at: nowIso,
      });
    } catch (cause) {
      return err(
        new StorageError(
          'SQLITE_ERROR',
          `Failed to enqueue sync_outbox operation "${operationId}"`,
          {
            cause,
          },
        ),
      );
    }
  }

  private mapOutboxRow(row: SyncOutboxRow): Result<SyncOutboxRecord, StorageError> {
    const parsedPayload = parseJsonColumn(row.payload_json, 'payload_json');
    if (!parsedPayload.ok) {
      return parsedPayload;
    }
    if (
      typeof parsedPayload.value !== 'object' ||
      parsedPayload.value === null ||
      Array.isArray(parsedPayload.value)
    ) {
      return err(
        new StorageError(
          'SQLITE_ERROR',
          `sync_outbox "${row.operation_id}" payload_json must be a JSON object`,
        ),
      );
    }
    return ok({
      operation_id: row.operation_id,
      tenant_id: row.tenant_id,
      entity_id: row.entity_id,
      expected_version: Number(row.expected_version),
      operation_type: row.operation_type as SyncOperationType,
      payload: parsedPayload.value as Record<string, unknown>,
      status: row.status as SyncOutboxStatus,
      attempts: Number(row.attempts),
      last_error: row.last_error,
      created_at: row.created_at,
      updated_at: row.updated_at,
    });
  }

  public listPendingOutboxOperations(
    tenantId: string,
    limit = 200,
  ): Result<SyncOutboxRecord[], StorageError> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }

    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM sync_outbox
           WHERE tenant_id = ?
             AND status IN ('pending', 'sending')
           ORDER BY created_at ASC, operation_id ASC
           LIMIT ?`,
        )
        .all(validTenant.value, limit) as SyncOutboxRow[];

      const records: SyncOutboxRecord[] = [];
      for (const row of rows) {
        const mapped = this.mapOutboxRow(row);
        if (!mapped.ok) {
          return mapped;
        }
        records.push(mapped.value);
      }
      return ok(records);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to list pending sync_outbox for "${tenantId}"`, {
          cause,
        }),
      );
    }
  }

  public listOutboxOperations(tenantId: string): Result<SyncOutboxRecord[], StorageError> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }

    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM sync_outbox
           WHERE tenant_id = ?
           ORDER BY created_at ASC, operation_id ASC`,
        )
        .all(validTenant.value) as SyncOutboxRow[];

      const records: SyncOutboxRecord[] = [];
      for (const row of rows) {
        const mapped = this.mapOutboxRow(row);
        if (!mapped.ok) {
          return mapped;
        }
        records.push(mapped.value);
      }
      return ok(records);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to list sync_outbox for "${tenantId}"`, {
          cause,
        }),
      );
    }
  }

  public updateOutboxStatus(
    operationId: string,
    status: SyncOutboxStatus,
    options: UpdateOutboxStatusOptions = {},
  ): Result<boolean, StorageError> {
    const updatedAt = options.updatedAt ?? new Date().toISOString();
    const incrementAttempts = options.incrementAttempts === true ? 1 : 0;

    try {
      const res = this.db
        .prepare(
          `UPDATE sync_outbox
           SET status = ?,
               attempts = attempts + ?,
               last_error = ?,
               updated_at = ?
           WHERE operation_id = ?`,
        )
        .run(status, incrementAttempts, options.lastError ?? null, updatedAt, operationId);

      return ok(res.changes > 0);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to update sync_outbox "${operationId}"`, {
          cause,
        }),
      );
    }
  }

  /**
   * Atomically purges all corporate SQLite records for `tenantId` (`scope IN ('project', 'org')`),
   * clears its outbox, and marks `lease_state.revoked = 1`.
   * NEVER touches `scope = 'personal'` or `tenant_id IS NULL`.
   */
  public purgeTenantRecords(
    tenantId: string,
    options: PurgeTenantRecordsOptions = {},
  ): Result<PurgeTenantRecordsReport, StorageError> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }

    const nowIso = options.now ?? new Date().toISOString();
    const runTx = this.db.transaction((): PurgeTenantRecordsReport => {
      const auditDel = this.db
        .prepare(
          `DELETE FROM memory_review_audit
           WHERE item_id IN (
             SELECT id FROM memory_items
             WHERE tenant_id = ? AND scope IN ('project', 'org')
           )`,
        )
        .run(validTenant.value);

      const itemsDel = this.db
        .prepare("DELETE FROM memory_items WHERE tenant_id = ? AND scope IN ('project', 'org')")
        .run(validTenant.value);

      const outboxDel = this.db
        .prepare('DELETE FROM sync_outbox WHERE tenant_id = ?')
        .run(validTenant.value);

      const notificationsDel = this.db
        .prepare('DELETE FROM team_notifications WHERE tenant_id = ?')
        .run(validTenant.value);

      const leaseUpdated = this.db
        .prepare('UPDATE lease_state SET revoked = 1, sync_cursor = 0 WHERE tenant_id = ?')
        .run(validTenant.value);

      if (leaseUpdated.changes === 0) {
        this.db
          .prepare(
            `INSERT INTO lease_state (
              tenant_id, user_id, device_id, acl_version, sync_cursor,
              lease_issued_at, lease_expires_at, last_seen_utc, lease_signature, revoked
            ) VALUES (?, ?, ?, 0, 0, ?, ?, ?, '', 1)`,
          )
          .run(
            validTenant.value,
            options.userId ?? 'unknown',
            options.deviceId ?? 'unknown',
            nowIso,
            nowIso,
            nowIso,
          );
      }

      return {
        deletedItems: itemsDel.changes,
        deletedAuditEvents: auditDel.changes,
        deletedOutboxOps: outboxDel.changes,
        deletedNotifications: notificationsDel.changes,
        leaseMarkedRevoked: true,
      };
    });

    try {
      const report = runTx();
      try {
        this.db.pragma('wal_checkpoint(TRUNCATE)');
      } catch {
        // Best-effort WAL truncation; ignore if busy or in-memory.
      }
      return ok(report);
    } catch (cause) {
      return err(
        new StorageError(
          'SQLITE_ERROR',
          `Failed to purge SQLite records for tenant "${tenantId}"`,
          {
            cause,
          },
        ),
      );
    }
  }

  private mapTeamNotificationRow(
    row: TeamNotificationRow,
  ): Result<TeamNotificationRecord, StorageError> {
    const parsed = TeamNotificationRecordSchema.safeParse({
      id: row.id,
      tenant_id: row.tenant_id,
      project_id: row.project_id,
      from_principal_id: row.from_principal_id,
      to_principal_id: row.to_principal_id,
      summary: row.summary,
      ref_memory_id: row.ref_memory_id,
      urgent: row.urgent !== 0,
      acked_at: row.acked_at,
      expires_at: row.expires_at,
      created_at: row.created_at,
      sender_signature: row.sender_signature,
    });
    if (!parsed.success) {
      return err(
        new StorageError(
          'SQLITE_ERROR',
          `Stored team_notifications row "${row.id}" failed schema validation`,
          { details: { issues: parsed.error.issues } },
        ),
      );
    }
    return ok(parsed.data);
  }

  public upsertTeamNotification(record: TeamNotificationRecord): Result<void, StorageError> {
    const validTenant = validateTenantId(record.tenant_id);
    if (!validTenant.ok) {
      return validTenant;
    }

    const validated = TeamNotificationRecordSchema.safeParse(record);
    if (!validated.success) {
      return err(
        new StorageError('INVALID_QUERY', 'Invalid TeamNotificationRecord', {
          details: { issues: validated.error.issues },
        }),
      );
    }

    const v = validated.data;
    try {
      this.db
        .prepare(
          `INSERT INTO team_notifications (
            id, tenant_id, project_id, from_principal_id, to_principal_id,
            summary, ref_memory_id, urgent, acked_at, expires_at, created_at, sender_signature
          ) VALUES (
            @id, @tenant_id, @project_id, @from_principal_id, @to_principal_id,
            @summary, @ref_memory_id, @urgent, @acked_at, @expires_at, @created_at, @sender_signature
          )
          ON CONFLICT(id) DO UPDATE SET
            project_id = excluded.project_id,
            from_principal_id = excluded.from_principal_id,
            to_principal_id = excluded.to_principal_id,
            summary = excluded.summary,
            ref_memory_id = excluded.ref_memory_id,
            urgent = excluded.urgent,
            acked_at = COALESCE(team_notifications.acked_at, excluded.acked_at),
            expires_at = excluded.expires_at,
            created_at = excluded.created_at,
            sender_signature = COALESCE(excluded.sender_signature, team_notifications.sender_signature)
          WHERE team_notifications.tenant_id = excluded.tenant_id`,
        )
        .run({
          id: v.id,
          tenant_id: validTenant.value,
          project_id: v.project_id,
          from_principal_id: v.from_principal_id,
          to_principal_id: v.to_principal_id,
          summary: v.summary,
          ref_memory_id: v.ref_memory_id,
          urgent: v.urgent ? 1 : 0,
          acked_at: v.acked_at,
          expires_at: v.expires_at,
          created_at: v.created_at,
          sender_signature: v.sender_signature,
        });
      return ok(undefined);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to upsert team notification "${v.id}"`, { cause }),
      );
    }
  }

  public markTeamNotificationAcked(
    tenantId: string,
    id: string,
    ackedAt: string,
  ): Result<boolean, StorageError> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }

    try {
      const res = this.db
        .prepare(
          `UPDATE team_notifications
           SET acked_at = COALESCE(acked_at, ?)
           WHERE tenant_id = ? AND id = ?`,
        )
        .run(ackedAt, validTenant.value, id);
      return ok(res.changes > 0);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to mark notification "${id}" as acked`, { cause }),
      );
    }
  }

  public getTeamNotificationById(
    tenantId: string,
    id: string,
  ): Result<TeamNotificationRecord | null, StorageError> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }

    try {
      const row = this.db
        .prepare('SELECT * FROM team_notifications WHERE tenant_id = ? AND id = ? LIMIT 1')
        .get(validTenant.value, id) as TeamNotificationRow | undefined;
      if (row === undefined) {
        return ok(null);
      }
      return this.mapTeamNotificationRow(row);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to read team notification "${id}"`, { cause }),
      );
    }
  }

  public listTeamNotifications(
    filter: TeamNotificationsFilter,
  ): Result<TeamNotificationRecord[], StorageError> {
    const validTenant = validateTenantId(filter.tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }

    const limit = filter.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      return err(
        new StorageError(
          'INVALID_QUERY',
          'listTeamNotifications limit must be an integer between 1 and 200',
          { details: { limit } },
        ),
      );
    }

    const asOf = filter.asOf ?? new Date().toISOString();
    const params: unknown[] = [validTenant.value, filter.toPrincipalId];
    const whereClauses: string[] = ['tenant_id = ?', 'to_principal_id = ?'];

    if (filter.includeAcked !== true) {
      whereClauses.push('acked_at IS NULL');
    }

    if (filter.includeExpired !== true) {
      params.push(asOf);
      whereClauses.push('expires_at > ?');
    }

    if (filter.projectId !== undefined) {
      if (filter.projectId === null) {
        whereClauses.push('project_id IS NULL');
      } else if (filter.includeOrgWide === true) {
        params.push(filter.projectId);
        whereClauses.push('(project_id IS NULL OR project_id = ?)');
      } else {
        params.push(filter.projectId);
        whereClauses.push('project_id = ?');
      }
    }

    params.push(limit);

    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM team_notifications
           WHERE ${whereClauses.join(' AND ')}
           ORDER BY urgent DESC, created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(...params) as TeamNotificationRow[];

      const records: TeamNotificationRecord[] = [];
      for (const row of rows) {
        const mapped = this.mapTeamNotificationRow(row);
        if (!mapped.ok) {
          return mapped;
        }
        records.push(mapped.value);
      }
      return ok(records);
    } catch (cause) {
      return err(new StorageError('SQLITE_ERROR', 'Failed to list team notifications', { cause }));
    }
  }

  public listApprovedItemsInWindow(
    filter: ApprovedItemsInWindowFilter,
  ): Result<ApprovedItemsInWindowResult, StorageError> {
    const limit = filter.limit ?? SUMMARY_DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > SUMMARY_MAX_LIMIT) {
      return err(
        new StorageError(
          'INVALID_QUERY',
          `listApprovedItemsInWindow limit must be an integer between 1 and ${SUMMARY_MAX_LIMIT}`,
          { details: { limit } },
        ),
      );
    }

    if (filter.scopes.length === 0) {
      return ok({ items: [], truncated: false });
    }

    const types = filter.epistemicTypes ?? SUMMARY_APPROVED_EPISTEMIC_TYPES;
    if (types.length === 0) {
      return ok({ items: [], truncated: false });
    }

    const params: unknown[] = [];
    const scopeTenantClause = buildScopeTenantWhereClause(filter.scopes, filter.tenantId, params);
    if (scopeTenantClause === null) {
      return ok({ items: [], truncated: false });
    }

    const whereClauses: string[] = ["m.lifecycle = 'active'", scopeTenantClause];

    const typePlaceholders = types.map(() => '?').join(', ');
    params.push(...types);
    whereClauses.push(`m.epistemic_type IN (${typePlaceholders})`);

    if (filter.projectId !== undefined) {
      if (filter.projectId === null) {
        whereClauses.push('m.project_id IS NULL');
      } else if (filter.includeGlobalPersonal === true) {
        params.push(filter.projectId);
        whereClauses.push("(m.project_id = ? OR (m.scope = 'personal' AND m.project_id IS NULL))");
      } else {
        params.push(filter.projectId);
        whereClauses.push('m.project_id = ?');
      }
    }

    if (filter.allowedProjectIds !== undefined && filter.allowedProjectIds !== null) {
      if (filter.allowedProjectIds.length === 0) {
        whereClauses.push('m.project_id IS NULL');
      } else {
        const projPlaceholders = filter.allowedProjectIds.map(() => '?').join(', ');
        params.push(...filter.allowedProjectIds);
        whereClauses.push(`(m.project_id IS NULL OR m.project_id IN (${projPlaceholders}))`);
      }
    }

    const approvedAtSubquery = `(
      SELECT a.created_at
      FROM memory_review_audit AS a
      WHERE a.item_id = m.id
        AND a.action IN ('approve', 'resolve_contested')
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT 1
    )`;

    const approvedBySubquery = `(
      SELECT a.actor_id
      FROM memory_review_audit AS a
      WHERE a.item_id = m.id
        AND a.action IN ('approve', 'resolve_contested')
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT 1
    )`;

    const effectiveTimestampExpr = `COALESCE(${approvedAtSubquery}, CASE WHEN m.scope = 'personal' THEN m.valid_from ELSE m.updated_at END)`;

    params.push(filter.since, filter.until, limit + 1);

    const sql = `
      SELECT
        m.*,
        ${approvedAtSubquery} AS approved_at,
        ${approvedBySubquery} AS approved_by,
        ${effectiveTimestampExpr} AS effective_at
      FROM memory_items AS m
      WHERE ${whereClauses.join(' AND ')}
        AND ${effectiveTimestampExpr} >= ?
        AND ${effectiveTimestampExpr} <= ?
      ORDER BY effective_at DESC, m.id DESC
      LIMIT ?
    `;

    try {
      const rows = this.db.prepare(sql).all(...params) as Array<
        MemoryItemRow & {
          approved_at: string | null;
          approved_by: string | null;
          effective_at: string;
        }
      >;

      const truncated = rows.length > limit;
      const pageRows = truncated ? rows.slice(0, limit) : rows;
      const items: SummaryApprovedItem[] = [];

      for (const row of pageRows) {
        const mapped = mapRowToMemoryItem(row);
        if (!mapped.ok) {
          return mapped;
        }
        const item = mapped.value;
        if (
          item.lifecycle !== 'active' ||
          (item.epistemic_type !== 'decision' &&
            item.epistemic_type !== 'gotcha' &&
            item.epistemic_type !== 'constraint')
        ) {
          continue;
        }
        items.push({
          id: item.id,
          scope: item.scope,
          project_id: item.project_id,
          epistemic_type: item.epistemic_type,
          lifecycle: 'active',
          origin: item.origin,
          title: item.title,
          summary: item.summary,
          commit_sha: item.commit_sha,
          related_paths: [...item.related_paths],
          valid_from: item.valid_from,
          updated_at: item.updated_at,
          approved_at: row.approved_at ?? null,
          approved_by: row.approved_by ?? null,
          matched_commit_shas: [],
        });
      }

      return ok({ items, truncated });
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', 'Failed to list approved memory items in summary window', {
          cause,
        }),
      );
    }
  }

  public listReviewAuditEventsInWindow(
    filter: ReviewAuditWindowFilter,
  ): Result<ReviewAuditWindowResult, StorageError> {
    const limit = filter.limit ?? SUMMARY_DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > SUMMARY_MAX_LIMIT) {
      return err(
        new StorageError(
          'INVALID_QUERY',
          `listReviewAuditEventsInWindow limit must be an integer between 1 and ${SUMMARY_MAX_LIMIT}`,
          { details: { limit } },
        ),
      );
    }

    const emptyStats: SummaryReviewAuditStats = {
      approved: 0,
      rejected: 0,
      conflict_contested: 0,
      resolve_contested: 0,
      total: 0,
    };

    if (filter.scopes.length === 0) {
      return ok({ stats: emptyStats, events: [] });
    }

    const params: unknown[] = [];
    const scopeTenantClause = buildScopeTenantWhereClause(filter.scopes, filter.tenantId, params);
    if (scopeTenantClause === null) {
      return ok({ stats: emptyStats, events: [] });
    }

    const whereClauses: string[] = [scopeTenantClause, 'a.created_at >= ?', 'a.created_at <= ?'];
    params.push(filter.since, filter.until);

    if (filter.projectId !== undefined) {
      if (filter.projectId === null) {
        whereClauses.push('m.project_id IS NULL');
      } else if (filter.includeGlobalPersonal === true) {
        params.push(filter.projectId);
        whereClauses.push("(m.project_id = ? OR (m.scope = 'personal' AND m.project_id IS NULL))");
      } else {
        params.push(filter.projectId);
        whereClauses.push('m.project_id = ?');
      }
    }

    if (filter.allowedProjectIds !== undefined && filter.allowedProjectIds !== null) {
      if (filter.allowedProjectIds.length === 0) {
        whereClauses.push('m.project_id IS NULL');
      } else {
        const projPlaceholders = filter.allowedProjectIds.map(() => '?').join(', ');
        params.push(...filter.allowedProjectIds);
        whereClauses.push(`(m.project_id IS NULL OR m.project_id IN (${projPlaceholders}))`);
      }
    }

    const whereSql = whereClauses.join(' AND ');

    try {
      const countRows = this.db
        .prepare(
          `SELECT a.action AS action, COUNT(*) AS cnt
           FROM memory_review_audit AS a
           INNER JOIN memory_items AS m ON m.id = a.item_id
           WHERE ${whereSql}
           GROUP BY a.action`,
        )
        .all(...params) as Array<{ action: string; cnt: number }>;

      let approved = 0;
      let rejected = 0;
      let conflictContested = 0;
      let resolveContested = 0;
      for (const row of countRows) {
        const count = Number(row.cnt) || 0;
        if (row.action === 'approve') approved = count;
        else if (row.action === 'reject') rejected = count;
        else if (row.action === 'conflict_contested') conflictContested = count;
        else if (row.action === 'resolve_contested') resolveContested = count;
      }

      const eventRows = this.db
        .prepare(
          `SELECT a.*, m.title AS item_title, m.epistemic_type AS item_epistemic_type
           FROM memory_review_audit AS a
           INNER JOIN memory_items AS m ON m.id = a.item_id
           WHERE ${whereSql}
           ORDER BY a.created_at DESC, a.id DESC
           LIMIT ?`,
        )
        .all(...params, limit) as Array<
        ReviewAuditEventRow & { item_title: string | null; item_epistemic_type: string | null }
      >;

      const events: SummaryReviewAuditEntry[] = [];
      for (const row of eventRows) {
        const mapped = mapRowToReviewAuditEvent(row);
        if (!mapped.ok) {
          return mapped;
        }
        const ev = mapped.value;
        const epistemic =
          row.item_epistemic_type === 'observation' ||
          row.item_epistemic_type === 'proposal' ||
          row.item_epistemic_type === 'decision' ||
          row.item_epistemic_type === 'constraint' ||
          row.item_epistemic_type === 'gotcha'
            ? row.item_epistemic_type
            : null;
        events.push({
          id: ev.id,
          item_id: ev.item_id,
          item_title: row.item_title !== null ? row.item_title.slice(0, 240) : null,
          epistemic_type: epistemic,
          action: ev.action,
          actor_id: ev.actor_id,
          actor_kind: ev.actor_kind,
          previous_lifecycle: ev.previous_lifecycle,
          new_lifecycle: ev.new_lifecycle,
          reason: ev.reason !== null ? ev.reason.slice(0, 400) : null,
          created_at: ev.created_at,
        });
      }

      return ok({
        stats: {
          approved,
          rejected,
          conflict_contested: conflictContested,
          resolve_contested: resolveContested,
          total: approved + rejected + conflictContested + resolveContested,
        },
        events,
      });
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', 'Failed to list review audit events in summary window', {
          cause,
        }),
      );
    }
  }

  public summarizeMemoryReceiptsInWindow(
    filter: ReceiptWindowFilter,
  ): Result<SummaryReceiptStats, StorageError> {
    const empty: SummaryReceiptStats = {
      total_receipts: 0,
      unique_sessions: 0,
      by_agent: {},
      avg_token_count: 0,
      max_token_count: 0,
    };

    const params: unknown[] = [filter.since, filter.until];
    const whereClauses: string[] = ['created_at >= ?', 'created_at <= ?'];

    if (filter.repoId !== undefined) {
      params.push(filter.repoId);
      whereClauses.push('repo_id = ?');
    }

    if (filter.allowedRepoIds !== undefined && filter.allowedRepoIds !== null) {
      if (filter.allowedRepoIds.length === 0) {
        return ok(empty);
      }
      const placeholders = filter.allowedRepoIds.map(() => '?').join(', ');
      params.push(...filter.allowedRepoIds);
      whereClauses.push(`repo_id IN (${placeholders})`);
    }

    const whereSql = whereClauses.join(' AND ');

    try {
      const agg = this.db
        .prepare(
          `SELECT
             COUNT(*) AS total_receipts,
             COUNT(DISTINCT session_id) AS unique_sessions,
             COALESCE(ROUND(AVG(token_count)), 0) AS avg_token_count,
             COALESCE(MAX(token_count), 0) AS max_token_count
           FROM memory_receipts
           WHERE ${whereSql}`,
        )
        .get(...params) as
        | {
            total_receipts: number;
            unique_sessions: number;
            avg_token_count: number;
            max_token_count: number;
          }
        | undefined;

      const agentRows = this.db
        .prepare(
          `SELECT agent, COUNT(*) AS cnt
           FROM memory_receipts
           WHERE ${whereSql}
           GROUP BY agent
           ORDER BY agent ASC`,
        )
        .all(...params) as Array<{ agent: string; cnt: number }>;

      const byAgent: Record<string, number> = {};
      for (const row of agentRows) {
        byAgent[row.agent] = Number(row.cnt) || 0;
      }

      return ok({
        total_receipts: Number(agg?.total_receipts ?? 0),
        unique_sessions: Number(agg?.unique_sessions ?? 0),
        by_agent: byAgent,
        avg_token_count: Math.max(0, Math.round(Number(agg?.avg_token_count ?? 0))),
        max_token_count: Math.max(0, Math.round(Number(agg?.max_token_count ?? 0))),
      });
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', 'Failed to summarize memory receipts in window', {
          cause,
        }),
      );
    }
  }

  public insertTelemetryEvent(input: InsertTelemetryEventInput): Result<void, StorageError> {
    const id = input.id ?? generateUlid();
    const createdAt = input.created_at ?? new Date().toISOString();
    const sanitizedErrorCode = sanitizeTelemetryErrorCode(input.error_code);
    const durationMs =
      input.duration_ms !== undefined && input.duration_ms !== null
        ? Math.max(0, Math.round(input.duration_ms * 100) / 100)
        : null;

    const validated = TelemetryEventRecordSchema.safeParse({
      id,
      event_type: input.event_type,
      method: input.method ?? null,
      client_kind: input.client_kind ?? null,
      agent: input.agent ?? null,
      ok: input.ok,
      error_code: sanitizedErrorCode,
      duration_ms: durationMs,
      token_count: input.token_count ?? null,
      receipt_id: input.receipt_id ?? null,
      session_id: input.session_id ?? null,
      pushed_accepted: input.pushed_accepted ?? null,
      pushed_already_processed: input.pushed_already_processed ?? null,
      pushed_conflicts: input.pushed_conflicts ?? null,
      pushed_failed: input.pushed_failed ?? null,
      pulled_events: input.pulled_events ?? null,
      revoked_code: input.revoked_code ?? null,
      created_at: createdAt,
    });

    if (!validated.success) {
      return err(
        new StorageError('INVALID_QUERY', 'Telemetry event failed schema validation', {
          details: { issues: validated.error.issues },
        }),
      );
    }

    const row = validated.data;
    try {
      this.db
        .prepare(
          `INSERT INTO telemetry_events (
            id, event_type, method, client_kind, agent, ok, error_code,
            duration_ms, token_count, receipt_id, session_id,
            pushed_accepted, pushed_already_processed, pushed_conflicts,
            pushed_failed, pulled_events, revoked_code, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          row.id,
          row.event_type,
          row.method,
          row.client_kind,
          row.agent,
          row.ok ? 1 : 0,
          row.error_code,
          row.duration_ms,
          row.token_count,
          row.receipt_id,
          row.session_id,
          row.pushed_accepted,
          row.pushed_already_processed,
          row.pushed_conflicts,
          row.pushed_failed,
          row.pulled_events,
          row.revoked_code,
          row.created_at,
        );
      return ok(undefined);
    } catch (cause) {
      return err(new StorageError('SQLITE_ERROR', 'Failed to insert telemetry event', { cause }));
    }
  }

  public pruneTelemetryEvents(options: PruneTelemetryEventsOptions): Result<number, StorageError> {
    const maxEvents = Math.max(0, Math.floor(options.maxEvents));
    try {
      const tx = this.db.transaction(() => {
        const deletedByAge = this.db
          .prepare('DELETE FROM telemetry_events WHERE created_at < ?')
          .run(options.cutoffIso).changes;

        const deletedByCap = this.db
          .prepare(
            `DELETE FROM telemetry_events
             WHERE id NOT IN (
               SELECT id FROM telemetry_events
               ORDER BY created_at DESC, id DESC
               LIMIT ?
             )`,
          )
          .run(maxEvents).changes;

        return deletedByAge + deletedByCap;
      });
      return ok(tx());
    } catch (cause) {
      return err(new StorageError('SQLITE_ERROR', 'Failed to prune telemetry events', { cause }));
    }
  }

  public clearTelemetryEvents(): Result<number, StorageError> {
    try {
      const info = this.db.prepare('DELETE FROM telemetry_events').run();
      return ok(info.changes);
    } catch (cause) {
      return err(new StorageError('SQLITE_ERROR', 'Failed to clear telemetry events', { cause }));
    }
  }

  public getTelemetryStorageStats(): Result<TelemetryStorageStats, StorageError> {
    try {
      const row = this.db
        .prepare(
          `SELECT
             COUNT(*) AS cnt,
             MIN(created_at) AS oldest_event_at,
             MAX(created_at) AS newest_event_at
           FROM telemetry_events`,
        )
        .get() as
        | {
            cnt: number;
            oldest_event_at: string | null;
            newest_event_at: string | null;
          }
        | undefined;

      return ok({
        count: Number(row?.cnt ?? 0),
        oldest_event_at: row?.oldest_event_at ?? null,
        newest_event_at: row?.newest_event_at ?? null,
      });
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', 'Failed to query telemetry storage stats', { cause }),
      );
    }
  }

  public listTelemetryEventsInWindow(
    filter: TelemetryWindowFilter,
  ): Result<TelemetryEventRecord[], StorageError> {
    try {
      const rows = this.db
        .prepare(
          `SELECT *
           FROM telemetry_events
           WHERE created_at >= ? AND created_at <= ?
           ORDER BY created_at ASC, id ASC`,
        )
        .all(filter.since, filter.until) as TelemetryEventRow[];

      const events: TelemetryEventRecord[] = [];
      for (const row of rows) {
        const mapped = mapRowToTelemetryEvent(row);
        if (!mapped.ok) {
          return mapped;
        }
        events.push(mapped.value);
      }
      return ok(events);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', 'Failed to list telemetry events in window', { cause }),
      );
    }
  }

  public getMemoryReceiptsByIds(ids: readonly string[]): Result<MemoryReceipt[], StorageError> {
    const uniqueIds = [...new Set(ids.filter((id) => id.trim().length > 0))];
    if (uniqueIds.length === 0) {
      return ok([]);
    }

    const CHUNK_SIZE = 400;
    const receipts: MemoryReceipt[] = [];
    try {
      for (let offset = 0; offset < uniqueIds.length; offset += CHUNK_SIZE) {
        const chunk = uniqueIds.slice(offset, offset + CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(', ');
        const rows = this.db
          .prepare(
            `SELECT *
             FROM memory_receipts
             WHERE id IN (${placeholders})
             ORDER BY created_at ASC, id ASC`,
          )
          .all(...chunk) as MemoryReceiptRow[];

        for (const row of rows) {
          const mapped = mapRowToMemoryReceipt(row);
          if (!mapped.ok) {
            return mapped;
          }
          receipts.push(mapped.value);
        }
      }
      return ok(receipts);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', 'Failed to load memory receipts by IDs', { cause }),
      );
    }
  }

  public close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }
}
