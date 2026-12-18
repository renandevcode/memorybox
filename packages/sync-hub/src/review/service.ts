import {
  TEAM_REVIEW_MAX_CONFLICTS_PER_ITEM,
  computeMemoryContentHash,
  formatSecretScanSummary,
  generateUlid,
  scanFieldsForSecrets,
  transitionLifecycle,
  type ConflictResolutionStrategy,
  type EpistemicType,
  type Lifecycle,
  type Origin,
  type SyncPushConflictResponse,
  type SyncSharedScope,
  type TeamReviewApproveBody,
  type TeamReviewApproveResponse,
  type TeamReviewConflictEvent,
  type TeamReviewItemSnapshot,
  type TeamReviewQueueItem,
  type TeamReviewQueueQuery,
  type TeamReviewQueueResponse,
  type TeamReviewRejectBody,
  type TeamReviewRejectResponse,
} from '@memorybox/core';
import type { AuthorizedSession } from '../auth/session.js';
import type { PgPoolClientLike } from '../db/types.js';
import { SyncRequestError } from '../errors.js';

export type TeamReviewApproveResult =
  | { readonly statusCode: 200; readonly body: TeamReviewApproveResponse }
  | { readonly statusCode: 409; readonly body: SyncPushConflictResponse };

export interface TeamReviewRejectResult {
  readonly statusCode: 200;
  readonly body: TeamReviewRejectResponse;
}

interface MemoryItemRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  scope: SyncSharedScope;
  epistemic_type: EpistemicType;
  lifecycle: Lifecycle;
  origin: Origin;
  title: string;
  summary: string;
  body_md: string;
  valid_from: Date | string;
  valid_to: Date | string | null;
  replaces_id: string | null;
  related_paths: readonly string[] | null;
  commit_sha: string | null;
  provenance_json: Record<string, unknown> | null;
  approved_by: string | null;
  approved_at: Date | string | null;
  version: number;
  content_hash: string;
  updated_at: Date | string;
}

interface ConflictEventRow {
  server_seq: string | number;
  operation_id: string;
  entity_id: string;
  actor_id: string;
  device_id: string;
  expected_version: number;
  resulting_version: number;
  payload_json: Record<string, unknown> | null;
  created_at: Date | string;
}

interface ExistingEventRow {
  server_seq: string | number;
  entity_id: string;
  operation_type: string;
  expected_version: number;
  resulting_version: number;
  payload_json: Record<string, unknown> | null;
}

interface InsertedEventRow {
  server_seq: string | number;
}

const ITEM_COLUMNS = `
  id, tenant_id, project_id, scope, epistemic_type, lifecycle, origin,
  title, summary, body_md, valid_from, valid_to, replaces_id,
  related_paths, commit_sha, provenance_json, approved_by, approved_at,
  version, content_hash, updated_at
`;

const ADVISORY_LOCK_SQL = `
SELECT pg_advisory_xact_lock(hashtextextended($1, 0))
`;

const PEEK_REPLACES_ID_SQL = `
SELECT replaces_id
FROM memory_items
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND id = $1
`;

const LOCK_MEMORY_ITEM_FULL_SQL = `
SELECT ${ITEM_COLUMNS}
FROM memory_items
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND id = $1
FOR UPDATE
`;

const SELECT_MEMORY_ITEM_FULL_SQL = `
SELECT ${ITEM_COLUMNS}
FROM memory_items
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND id = $1
`;

const FIND_EVENT_BY_OPERATION_ID_SQL = `
SELECT server_seq, entity_id, operation_type, expected_version, resulting_version, payload_json
FROM memory_events
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND operation_id = $1
`;

const SELECT_CONFLICT_EVENTS_FOR_ENTITIES_SQL = `
SELECT
  server_seq, operation_id, entity_id, actor_id, device_id,
  expected_version, resulting_version, payload_json, created_at
FROM memory_events
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND operation_type = 'CONFLICT_CONTESTED'
  AND entity_id = ANY($1::text[])
ORDER BY server_seq DESC
`;

const SELECT_CONFLICT_EVENT_BY_SEQ_SQL = `
SELECT
  server_seq, operation_id, entity_id, actor_id, device_id,
  expected_version, resulting_version, payload_json, created_at
FROM memory_events
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND operation_type = 'CONFLICT_CONTESTED'
  AND server_seq = $1
`;

const UPDATE_APPROVE_ITEM_SQL = `
UPDATE memory_items
SET lifecycle = 'active',
    title = $2,
    summary = $3,
    body_md = $4,
    valid_to = $5,
    related_paths = $6::text[],
    commit_sha = $7,
    approved_by = $8,
    approved_at = $9,
    version = $10,
    content_hash = $11,
    updated_at = $12
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND id = $1
RETURNING ${ITEM_COLUMNS}
`;

const UPDATE_SUPERSEDE_TARGET_SQL = `
UPDATE memory_items
SET lifecycle = 'superseded',
    valid_to = $2,
    version = $3,
    updated_at = $4
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND id = $1
RETURNING ${ITEM_COLUMNS}
`;

const UPDATE_MARK_ITEM_CONTESTED_SQL = `
UPDATE memory_items
SET lifecycle = 'contested',
    version = $2,
    updated_at = $3
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND id = $1
`;

const UPDATE_REJECT_ITEM_SQL = `
UPDATE memory_items
SET lifecycle = 'rejected',
    version = $2,
    updated_at = $3
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND id = $1
RETURNING ${ITEM_COLUMNS}
`;

const INSERT_MEMORY_EVENT_SQL = `
INSERT INTO memory_events (
  operation_id, tenant_id, project_id, entity_id, actor_id, device_id,
  operation_type, expected_version, resulting_version, payload_json, provenance_json, created_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12)
RETURNING server_seq
`;

function parseSafePositiveInt(raw: string | number, field: string): number {
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${field} is not a positive safe integer.`);
  }
  return value;
}

function toIsoString(raw: Date | string): string {
  return raw instanceof Date ? raw.toISOString() : new Date(raw).toISOString();
}

function toNullableIsoString(raw: Date | string | null): string | null {
  return raw === null ? null : toIsoString(raw);
}

function resolveSupersededValidTo(validFromIso: string, nowIso: string): string {
  const fromMs = Date.parse(validFromIso);
  const nowMs = Date.parse(nowIso);
  if (!Number.isNaN(fromMs) && !Number.isNaN(nowMs) && nowMs < fromMs) {
    return validFromIso;
  }
  return nowIso;
}

function mapItemRow(row: MemoryItemRow): TeamReviewItemSnapshot {
  return {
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
    valid_from: toIsoString(row.valid_from),
    valid_to: toNullableIsoString(row.valid_to),
    replaces_id: row.replaces_id,
    related_paths: Array.isArray(row.related_paths) ? [...row.related_paths] : [],
    commit_sha: row.commit_sha,
    provenance:
      row.provenance_json !== null && typeof row.provenance_json === 'object'
        ? row.provenance_json
        : {},
    approved_by: row.approved_by,
    approved_at: toNullableIsoString(row.approved_at),
    version: row.version,
    content_hash: row.content_hash,
    updated_at: toIsoString(row.updated_at),
  };
}

function readOptionalString(record: Record<string, unknown> | null, key: string): string | null {
  if (record === null) {
    return null;
  }
  const value = record[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function mapConflictRow(row: ConflictEventRow): TeamReviewConflictEvent {
  const payload =
    row.payload_json !== null && typeof row.payload_json === 'object' ? row.payload_json : null;
  const incomingRaw = payload?.['incoming_payload'];
  const incoming =
    incomingRaw !== null && typeof incomingRaw === 'object' && !Array.isArray(incomingRaw)
      ? (incomingRaw as Record<string, unknown>)
      : null;

  const rawPrevLifecycle = readOptionalString(payload, 'previous_lifecycle');
  const previousLifecycle: Lifecycle | null =
    rawPrevLifecycle === 'proposed' ||
    rawPrevLifecycle === 'active' ||
    rawPrevLifecycle === 'superseded' ||
    rawPrevLifecycle === 'expired' ||
    rawPrevLifecycle === 'contested' ||
    rawPrevLifecycle === 'rejected'
      ? rawPrevLifecycle
      : null;

  return {
    server_seq: parseSafePositiveInt(row.server_seq, 'memory_events.server_seq'),
    operation_id: row.operation_id,
    entity_id: row.entity_id,
    actor_id: row.actor_id,
    device_id: row.device_id,
    expected_version: row.expected_version,
    resulting_version: row.resulting_version,
    requested_operation_type: readOptionalString(payload, 'requested_operation_type'),
    previous_lifecycle: previousLifecycle,
    conflict_reason: readOptionalString(payload, 'conflict_reason'),
    incoming_title: readOptionalString(incoming, 'title'),
    incoming_summary: readOptionalString(incoming, 'summary'),
    incoming_replacement_id: readOptionalString(incoming, 'replacement_id'),
    created_at: toIsoString(row.created_at),
  };
}

async function acquireEntityLocks(
  client: PgPoolClientLike,
  tenantId: string,
  entityIds: readonly string[],
): Promise<void> {
  const uniqueSorted = [...new Set(entityIds)].sort();
  for (const entityId of uniqueSorted) {
    await client.query(ADVISORY_LOCK_SQL, [`${tenantId}:${entityId}`]);
  }
}

async function insertEvent(
  client: PgPoolClientLike,
  input: {
    readonly operationId: string;
    readonly tenantId: string;
    readonly projectId: string | null;
    readonly entityId: string;
    readonly actorId: string;
    readonly deviceId: string;
    readonly operationType: string;
    readonly expectedVersion: number;
    readonly resultingVersion: number;
    readonly payload: Record<string, unknown>;
    readonly provenance: Record<string, unknown>;
    readonly now: Date;
  },
): Promise<number> {
  const result = await client.query<InsertedEventRow>(INSERT_MEMORY_EVENT_SQL, [
    input.operationId,
    input.tenantId,
    input.projectId,
    input.entityId,
    input.actorId,
    input.deviceId,
    input.operationType,
    input.expectedVersion,
    input.resultingVersion,
    JSON.stringify(input.payload),
    JSON.stringify(input.provenance),
    input.now.toISOString(),
  ]);
  const inserted = result.rows[0];
  if (inserted === undefined) {
    throw new Error('Failed to insert memory_events row.');
  }
  return parseSafePositiveInt(inserted.server_seq, 'memory_events.server_seq');
}

function isBoundaryCompatible(
  item: TeamReviewItemSnapshot,
  target: TeamReviewItemSnapshot,
): boolean {
  if (target.tenant_id !== item.tenant_id) {
    return false;
  }
  if (target.scope !== item.scope) {
    return false;
  }
  if (item.scope === 'project' && target.project_id !== item.project_id) {
    return false;
  }
  return true;
}

function scanPromotedContent(content: {
  readonly title: string;
  readonly summary: string;
  readonly body_md: string;
  readonly related_paths: readonly string[];
  readonly provenance: Record<string, unknown>;
}): void {
  const sourceRef =
    typeof content.provenance['source_ref'] === 'string' ? content.provenance['source_ref'] : '';
  const scan = scanFieldsForSecrets({
    title: content.title,
    summary: content.summary,
    body_md: content.body_md,
    source_ref: sourceRef,
    related_paths: content.related_paths.join('\n'),
  });
  if (!scan.clean) {
    throw new SyncRequestError('SECRET_DETECTED', 422, formatSecretScanSummary(scan.findings), {
      findings: scan.findings,
    });
  }
}

function buildGovernanceItemEventPayload(
  item: TeamReviewItemSnapshot,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  return {
    scope: item.scope,
    project_id: item.project_id,
    epistemic_type: item.epistemic_type,
    lifecycle: item.lifecycle,
    origin: item.origin,
    title: item.title,
    summary: item.summary,
    body_md: item.body_md,
    valid_from: item.valid_from,
    valid_to: item.valid_to,
    replaces_id: item.replaces_id,
    related_paths: item.related_paths,
    commit_sha: item.commit_sha,
    content_hash: item.content_hash,
    approved_by: item.approved_by,
    approved_at: item.approved_at,
    ...extra,
  };
}

interface EffectivePromotedContent {
  readonly title: string;
  readonly summary: string;
  readonly body_md: string;
  readonly valid_to: string | null;
  readonly related_paths: readonly string[];
  readonly commit_sha: string | null;
  readonly content_hash: string;
}

async function resolveContestedContent(
  client: PgPoolClientLike,
  item: TeamReviewItemSnapshot,
  body: TeamReviewApproveBody,
): Promise<EffectivePromotedContent> {
  const strategy = body.resolution_strategy;
  if (strategy === 'keep_current') {
    return {
      title: item.title,
      summary: item.summary,
      body_md: item.body_md,
      valid_to: item.valid_to,
      related_paths: item.related_paths,
      commit_sha: item.commit_sha,
      content_hash: item.content_hash,
    };
  }

  if (strategy === 'replace_content') {
    const override = body.override;
    if (override === undefined) {
      throw new SyncRequestError(
        'INVALID_REQUEST',
        400,
        'override is required when resolution_strategy is replace_content.',
      );
    }
    const nextValidTo = override.valid_to !== undefined ? override.valid_to : item.valid_to;
    if (nextValidTo !== null && Date.parse(nextValidTo) < Date.parse(item.valid_from)) {
      throw new SyncRequestError(
        'INVALID_REQUEST',
        400,
        'override.valid_to must be greater than or equal to valid_from.',
      );
    }
    return {
      title: override.title,
      summary: override.summary,
      body_md: override.body_md,
      valid_to: nextValidTo,
      related_paths: override.related_paths ?? item.related_paths,
      commit_sha: item.commit_sha,
      content_hash: computeMemoryContentHash({
        title: override.title,
        summary: override.summary,
        body_md: override.body_md,
      }),
    };
  }

  if (strategy === 'apply_conflict_event') {
    const seq = body.conflict_event_seq;
    if (seq === undefined) {
      throw new SyncRequestError(
        'INVALID_REQUEST',
        400,
        'conflict_event_seq is required when resolution_strategy is apply_conflict_event.',
      );
    }
    const conflictResult = await client.query<ConflictEventRow>(SELECT_CONFLICT_EVENT_BY_SEQ_SQL, [
      seq,
    ]);
    const conflictRow = conflictResult.rows[0];
    if (conflictRow === undefined) {
      throw new SyncRequestError(
        'INVALID_REFERENCE',
        422,
        `Conflict event seq=${seq} was not found for this tenant.`,
      );
    }
    if (
      conflictRow.entity_id !== item.id &&
      (item.replaces_id === null || conflictRow.entity_id !== item.replaces_id)
    ) {
      throw new SyncRequestError(
        'INVALID_REFERENCE',
        422,
        `Conflict event seq=${seq} does not belong to memory item "${item.id}".`,
      );
    }

    const payload =
      conflictRow.payload_json !== null && typeof conflictRow.payload_json === 'object'
        ? conflictRow.payload_json
        : null;
    const incomingRaw = payload?.['incoming_payload'];
    const incoming =
      incomingRaw !== null && typeof incomingRaw === 'object' && !Array.isArray(incomingRaw)
        ? (incomingRaw as Record<string, unknown>)
        : null;

    const title = typeof incoming?.['title'] === 'string' ? incoming['title'].trim() : '';
    const summary = typeof incoming?.['summary'] === 'string' ? incoming['summary'].trim() : '';
    const bodyMd = typeof incoming?.['body_md'] === 'string' ? incoming['body_md'] : '';

    if (
      title.length === 0 ||
      title.length > 200 ||
      summary.length === 0 ||
      summary.length > 280 ||
      bodyMd.length === 0
    ) {
      throw new SyncRequestError(
        'INVALID_REFERENCE',
        422,
        `Conflict event seq=${seq} does not contain an applicable memory item payload.`,
      );
    }

    const rawPaths = incoming?.['related_paths'];
    const relatedPaths = Array.isArray(rawPaths)
      ? rawPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      : item.related_paths;

    const rawValidTo = incoming?.['valid_to'];
    const nextValidTo =
      rawValidTo === null
        ? null
        : typeof rawValidTo === 'string' && !Number.isNaN(Date.parse(rawValidTo))
          ? new Date(rawValidTo).toISOString()
          : item.valid_to;
    if (nextValidTo !== null && Date.parse(nextValidTo) < Date.parse(item.valid_from)) {
      throw new SyncRequestError(
        'INVALID_REFERENCE',
        422,
        'Conflict event valid_to precedes item valid_from.',
      );
    }

    const rawCommitSha = incoming?.['commit_sha'];
    const nextCommitSha =
      rawCommitSha === null
        ? null
        : typeof rawCommitSha === 'string' && rawCommitSha.trim().length > 0
          ? rawCommitSha.trim()
          : item.commit_sha;

    return {
      title,
      summary,
      body_md: bodyMd,
      valid_to: nextValidTo,
      related_paths: relatedPaths,
      commit_sha: nextCommitSha,
      content_hash: computeMemoryContentHash({
        title,
        summary,
        body_md: bodyMd,
      }),
    };
  }

  throw new SyncRequestError(
    'INVALID_REQUEST',
    400,
    'resolution_strategy is required when resolving a contested item.',
  );
}

/**
 * Lists tenant memory items awaiting human governance (`proposed` and `contested`),
 * attaching recent `CONFLICT_CONTESTED` event history to contested items.
 * Must run inside a READ ONLY tenant transaction authorized for `READ`.
 */
export async function executeListReviewQueue(
  client: PgPoolClientLike,
  session: AuthorizedSession,
  query: TeamReviewQueueQuery,
  now: Date,
): Promise<TeamReviewQueueResponse> {
  const params: unknown[] = [];
  const clauses: string[] = ["tenant_id = nullif(current_setting('app.tenant_id', true), '')"];

  if (query.status === 'all') {
    clauses.push("lifecycle IN ('proposed', 'contested')");
  } else {
    params.push(query.status);
    clauses.push(`lifecycle = $${params.length}`);
  }

  if (query.scope !== 'all') {
    params.push(query.scope);
    clauses.push(`scope = $${params.length}`);
  }

  if (query.project_id !== undefined) {
    params.push(query.project_id);
    clauses.push(`project_id = $${params.length}`);
  }

  params.push(query.limit + 1);
  const limitParam = `$${params.length}`;

  const sql = `
SELECT ${ITEM_COLUMNS}
FROM memory_items
WHERE ${clauses.join('\n  AND ')}
ORDER BY CASE WHEN lifecycle = 'contested' THEN 0 ELSE 1 END ASC, updated_at DESC, id DESC
LIMIT ${limitParam}
`;

  const itemsResult = await client.query<MemoryItemRow>(sql, params);
  const hasMore = itemsResult.rows.length > query.limit;
  const pageRows = hasMore ? itemsResult.rows.slice(0, query.limit) : itemsResult.rows;
  const snapshots = pageRows.map(mapItemRow);

  // Collect entity IDs for contested items (including replaces_id so competing supersede
  // replacements also surface the CONFLICT_CONTESTED event logged against the target).
  const contestedEntityIds = new Set<string>();
  for (const item of snapshots) {
    if (item.lifecycle === 'contested') {
      contestedEntityIds.add(item.id);
      if (item.replaces_id !== null) {
        contestedEntityIds.add(item.replaces_id);
      }
    }
  }

  const conflictsByEntity = new Map<string, TeamReviewConflictEvent[]>();
  if (contestedEntityIds.size > 0) {
    const conflictsResult = await client.query<ConflictEventRow>(
      SELECT_CONFLICT_EVENTS_FOR_ENTITIES_SQL,
      [[...contestedEntityIds]],
    );
    for (const row of conflictsResult.rows) {
      const mapped = mapConflictRow(row);
      const bucket = conflictsByEntity.get(mapped.entity_id);
      if (bucket === undefined) {
        conflictsByEntity.set(mapped.entity_id, [mapped]);
      } else if (bucket.length < TEAM_REVIEW_MAX_CONFLICTS_PER_ITEM) {
        bucket.push(mapped);
      }
    }
  }

  const items: TeamReviewQueueItem[] = snapshots.map((snapshot) => {
    let conflicts: TeamReviewConflictEvent[] = [];
    if (snapshot.lifecycle === 'contested') {
      const direct = conflictsByEntity.get(snapshot.id) ?? [];
      const targetConflicts =
        snapshot.replaces_id !== null ? (conflictsByEntity.get(snapshot.replaces_id) ?? []) : [];
      if (targetConflicts.length === 0) {
        conflicts = direct;
      } else {
        const seenSeq = new Set<number>();
        const merged: TeamReviewConflictEvent[] = [];
        for (const ev of [...direct, ...targetConflicts]) {
          if (!seenSeq.has(ev.server_seq)) {
            seenSeq.add(ev.server_seq);
            merged.push(ev);
          }
        }
        merged.sort((a, b) => b.server_seq - a.server_seq);
        conflicts = merged.slice(0, TEAM_REVIEW_MAX_CONFLICTS_PER_ITEM);
      }
    }

    return {
      ...snapshot,
      lifecycle: snapshot.lifecycle as 'proposed' | 'contested',
      conflicts,
    };
  });

  return {
    as_of: now.toISOString(),
    tenant_id: session.tenantId,
    items,
    has_more: hasMore,
  };
}

async function lookupIdempotentApprove(
  client: PgPoolClientLike,
  operationId: string,
  itemId: string,
  nowIso: string,
): Promise<TeamReviewApproveResult | null> {
  const existingResult = await client.query<ExistingEventRow>(FIND_EVENT_BY_OPERATION_ID_SQL, [
    operationId,
  ]);
  const row = existingResult.rows[0];
  if (row === undefined) {
    return null;
  }

  if (
    row.entity_id !== itemId ||
    (row.operation_type !== 'APPROVE_ITEM' && row.operation_type !== 'RESOLVE_CONTESTED')
  ) {
    throw new SyncRequestError(
      'VERSION_CONFLICT',
      409,
      'operation_id has already been used for a different entity or governance action.',
    );
  }

  const itemResult = await client.query<MemoryItemRow>(SELECT_MEMORY_ITEM_FULL_SQL, [itemId]);
  const itemRow = itemResult.rows[0];
  if (itemRow === undefined) {
    throw new SyncRequestError('ENTITY_NOT_FOUND', 404, 'Memory item was not found.');
  }

  let supersededItem: TeamReviewItemSnapshot | null = null;
  const supersededMeta = row.payload_json?.['superseded_item'];
  if (
    supersededMeta !== null &&
    typeof supersededMeta === 'object' &&
    !Array.isArray(supersededMeta) &&
    typeof (supersededMeta as Record<string, unknown>)['id'] === 'string'
  ) {
    const supersededId = (supersededMeta as Record<string, unknown>)['id'] as string;
    const supResult = await client.query<MemoryItemRow>(SELECT_MEMORY_ITEM_FULL_SQL, [
      supersededId,
    ]);
    if (supResult.rows[0] !== undefined) {
      supersededItem = mapItemRow(supResult.rows[0]);
    }
  }

  const rawStrategy = row.payload_json?.['resolution_strategy'];
  const resolutionStrategy: ConflictResolutionStrategy | undefined =
    rawStrategy === 'keep_current' ||
    rawStrategy === 'apply_conflict_event' ||
    rawStrategy === 'replace_content'
      ? rawStrategy
      : undefined;

  return {
    statusCode: 200,
    body: {
      as_of: nowIso,
      status: 'ALREADY_PROCESSED',
      action: row.operation_type,
      server_seq: parseSafePositiveInt(row.server_seq, 'memory_events.server_seq'),
      operation_id: operationId,
      item: mapItemRow(itemRow),
      superseded_item: supersededItem,
      ...(resolutionStrategy !== undefined ? { resolution_strategy: resolutionStrategy } : {}),
    },
  };
}

/**
 * Authoritative team approval / conflict resolution (`POST /v1/review/items/:id/approve`).
 * Must run inside a tenant transaction authorized for `APPROVE_ITEM` or `RESOLVE_CONTESTED`
 * (owner/admin active only).
 */
export async function executeApproveReviewItem(
  client: PgPoolClientLike,
  session: AuthorizedSession,
  itemId: string,
  body: TeamReviewApproveBody,
  now: Date,
): Promise<TeamReviewApproveResult> {
  const nowIso = now.toISOString();
  const operationId = body.operation_id ?? generateUlid();

  if (body.operation_id !== undefined) {
    const idempotent = await lookupIdempotentApprove(client, body.operation_id, itemId, nowIso);
    if (idempotent !== null) {
      return idempotent;
    }
  }

  // Peek replaces_id before acquiring locks so we always lock [itemId, replacesId] in
  // deterministic sorted order (deadlock-free with SUPERSEDE_ITEM in push.ts).
  const peekResult = await client.query<{ replaces_id: string | null }>(PEEK_REPLACES_ID_SQL, [
    itemId,
  ]);
  const peeked = peekResult.rows[0];
  if (peeked === undefined) {
    throw new SyncRequestError('ENTITY_NOT_FOUND', 404, 'Memory item was not found.');
  }

  const lockIds =
    peeked.replaces_id !== null && peeked.replaces_id !== itemId
      ? [itemId, peeked.replaces_id].sort()
      : [itemId];
  await acquireEntityLocks(client, session.tenantId, lockIds);

  if (body.operation_id !== undefined) {
    const raced = await lookupIdempotentApprove(client, body.operation_id, itemId, nowIso);
    if (raced !== null) {
      return raced;
    }
  }

  // Lock rows in the exact same deterministic order as advisory locks.
  const lockedRows = new Map<string, MemoryItemRow>();
  for (const id of lockIds) {
    const res = await client.query<MemoryItemRow>(LOCK_MEMORY_ITEM_FULL_SQL, [id]);
    if (res.rows[0] !== undefined) {
      lockedRows.set(id, res.rows[0]);
    }
  }

  const itemRow = lockedRows.get(itemId);
  if (itemRow === undefined) {
    throw new SyncRequestError('ENTITY_NOT_FOUND', 404, 'Memory item was not found.');
  }
  const item = mapItemRow(itemRow);

  // If replaces_id changed between peek and lock (shouldn't happen in normal flows), lock it too.
  if (item.replaces_id !== null && !lockedRows.has(item.replaces_id)) {
    await acquireEntityLocks(client, session.tenantId, [item.replaces_id]);
    const extraRes = await client.query<MemoryItemRow>(LOCK_MEMORY_ITEM_FULL_SQL, [
      item.replaces_id,
    ]);
    if (extraRes.rows[0] !== undefined) {
      lockedRows.set(item.replaces_id, extraRes.rows[0]);
    }
  }

  if (item.version !== body.expected_version) {
    throw new SyncRequestError(
      'VERSION_CONFLICT',
      409,
      `Expected version ${body.expected_version}, but item "${item.id}" is currently at version ${item.version} (${item.lifecycle}). Refresh the review queue before approving.`,
      {
        details: {
          current_version: item.version,
          current_lifecycle: item.lifecycle,
        },
      },
    );
  }

  if (item.lifecycle === 'contested') {
    if (!body.resolve_conflict) {
      throw new SyncRequestError(
        'CONFLICT_RESOLUTION_REQUIRED',
        409,
        `Item "${item.id}" is in lifecycle "contested". Set resolve_conflict=true with an explicit resolution_strategy (keep_current | apply_conflict_event | replace_content).`,
        {
          details: {
            current_version: item.version,
            current_lifecycle: item.lifecycle,
          },
        },
      );
    }
  } else if (item.lifecycle === 'proposed') {
    if (body.resolve_conflict) {
      throw new SyncRequestError(
        'INVALID_LIFECYCLE_TRANSITION',
        409,
        `Item "${item.id}" is in lifecycle "proposed", not "contested"; omit resolve_conflict when approving a proposed item.`,
        {
          details: {
            current_version: item.version,
            current_lifecycle: item.lifecycle,
          },
        },
      );
    }
  } else {
    throw new SyncRequestError(
      'INVALID_LIFECYCLE_TRANSITION',
      409,
      `Cannot approve memory item "${item.id}" in lifecycle "${item.lifecycle}".`,
      {
        details: {
          current_version: item.version,
          current_lifecycle: item.lifecycle,
        },
      },
    );
  }

  const promoteTransition = transitionLifecycle({
    current: item.lifecycle,
    next: 'active',
    actor: 'human',
    scope: item.scope,
  });
  if (!promoteTransition.ok) {
    throw new SyncRequestError(
      'INVALID_LIFECYCLE_TRANSITION',
      409,
      promoteTransition.error.message,
    );
  }

  const isConflictResolution = item.lifecycle === 'contested';
  const effectiveContent: EffectivePromotedContent = isConflictResolution
    ? await resolveContestedContent(client, item, body)
    : {
        title: item.title,
        summary: item.summary,
        body_md: item.body_md,
        valid_to: item.valid_to,
        related_paths: item.related_paths,
        commit_sha: item.commit_sha,
        content_hash: item.content_hash,
      };

  // Defense-in-depth: ALWAYS scan final resulting content before promoting to active.
  scanPromotedContent({
    title: effectiveContent.title,
    summary: effectiveContent.summary,
    body_md: effectiveContent.body_md,
    related_paths: effectiveContent.related_paths,
    provenance: item.provenance,
  });

  // Handle atomic replaces_id superseding (or conflict transition when target is no longer active).
  let supersededItem: TeamReviewItemSnapshot | null = null;
  if (item.replaces_id !== null) {
    const targetRow = lockedRows.get(item.replaces_id);
    const target = targetRow !== undefined ? mapItemRow(targetRow) : null;

    if (target !== null && !isBoundaryCompatible(item, target)) {
      throw new SyncRequestError(
        'INVALID_REFERENCE',
        422,
        `Replacement target "${target.id}" crosses scope or project boundary.`,
      );
    }

    if (!isConflictResolution) {
      if (target === null || target.lifecycle !== 'active') {
        const conflictTransition = transitionLifecycle({
          current: item.lifecycle,
          next: 'contested',
          actor: 'system',
          scope: item.scope,
        });
        if (!conflictTransition.ok) {
          throw new SyncRequestError(
            'INVALID_LIFECYCLE_TRANSITION',
            409,
            conflictTransition.error.message,
          );
        }

        const conflictReason =
          target === null
            ? `Replacement target "${item.replaces_id}" was not found (expected "active").`
            : `Replacement target "${target.id}" is in lifecycle "${target.lifecycle}" (expected "active").`;
        const nextVersion = item.version + 1;

        await client.query(UPDATE_MARK_ITEM_CONTESTED_SQL, [item.id, nextVersion, nowIso]);
        const conflictSeq = await insertEvent(client, {
          operationId,
          tenantId: session.tenantId,
          projectId: item.project_id,
          entityId: item.id,
          actorId: session.principalId,
          deviceId: session.deviceId,
          operationType: 'CONFLICT_CONTESTED',
          expectedVersion: item.version,
          resultingVersion: nextVersion,
          payload: {
            target_kind: 'memory_item',
            requested_operation_type: 'APPROVE_ITEM',
            previous_lifecycle: item.lifecycle,
            current_version_before_conflict: item.version,
            replaces_id: item.replaces_id,
            conflict_reason: conflictReason,
          },
          provenance: {
            author_id: session.principalId,
            role: session.role,
          },
          now,
        });

        return {
          statusCode: 409,
          body: {
            status: 'CONFLICT_CONTESTED',
            code: 'CONFLICT_CONTESTED',
            operation_id: operationId,
            entity_id: item.id,
            server_seq: conflictSeq,
            expected_version: body.expected_version,
            current_version: nextVersion,
            lifecycle: 'contested',
            message: conflictReason,
          },
        };
      }

      const supersedeTransition = transitionLifecycle({
        current: target.lifecycle,
        next: 'superseded',
        actor: 'human',
        scope: target.scope,
      });
      if (!supersedeTransition.ok) {
        throw new SyncRequestError(
          'INVALID_LIFECYCLE_TRANSITION',
          409,
          supersedeTransition.error.message,
        );
      }

      const targetValidTo = resolveSupersededValidTo(target.valid_from, nowIso);
      const supRes = await client.query<MemoryItemRow>(UPDATE_SUPERSEDE_TARGET_SQL, [
        target.id,
        targetValidTo,
        target.version + 1,
        nowIso,
      ]);
      const updatedTargetRow = supRes.rows[0];
      if (updatedTargetRow === undefined) {
        throw new Error('Failed to supersede replacement target memory_items row.');
      }
      supersededItem = mapItemRow(updatedTargetRow);
    } else if (
      target !== null &&
      (target.lifecycle === 'active' || target.lifecycle === 'contested')
    ) {
      const supersedeTransition = transitionLifecycle({
        current: target.lifecycle,
        next: 'superseded',
        actor: 'human',
        scope: target.scope,
      });
      if (!supersedeTransition.ok) {
        throw new SyncRequestError(
          'INVALID_LIFECYCLE_TRANSITION',
          409,
          supersedeTransition.error.message,
        );
      }

      const targetValidTo = resolveSupersededValidTo(target.valid_from, nowIso);
      const supRes = await client.query<MemoryItemRow>(UPDATE_SUPERSEDE_TARGET_SQL, [
        target.id,
        targetValidTo,
        target.version + 1,
        nowIso,
      ]);
      const updatedTargetRow = supRes.rows[0];
      if (updatedTargetRow === undefined) {
        throw new Error('Failed to supersede replacement target memory_items row.');
      }
      supersededItem = mapItemRow(updatedTargetRow);
    }
  }

  const nextVersion = item.version + 1;
  const approvedRes = await client.query<MemoryItemRow>(UPDATE_APPROVE_ITEM_SQL, [
    item.id,
    effectiveContent.title,
    effectiveContent.summary,
    effectiveContent.body_md,
    effectiveContent.valid_to,
    effectiveContent.related_paths,
    effectiveContent.commit_sha,
    session.principalId,
    nowIso,
    nextVersion,
    effectiveContent.content_hash,
    nowIso,
  ]);
  const approvedRow = approvedRes.rows[0];
  if (approvedRow === undefined) {
    throw new Error('Failed to update approved memory_items row.');
  }
  const approvedItem = mapItemRow(approvedRow);

  const eventType = isConflictResolution ? 'RESOLVE_CONTESTED' : 'APPROVE_ITEM';
  const serverSeq = await insertEvent(client, {
    operationId,
    tenantId: session.tenantId,
    projectId: approvedItem.project_id,
    entityId: approvedItem.id,
    actorId: session.principalId,
    deviceId: session.deviceId,
    operationType: eventType,
    expectedVersion: item.version,
    resultingVersion: nextVersion,
    payload: buildGovernanceItemEventPayload(approvedItem, {
      previous_lifecycle: item.lifecycle,
      reason: body.reason ?? null,
      ...(isConflictResolution && body.resolution_strategy !== undefined
        ? { resolution_strategy: body.resolution_strategy }
        : {}),
      ...(body.conflict_event_seq !== undefined
        ? { conflict_event_seq: body.conflict_event_seq }
        : {}),
      superseded_item:
        supersededItem !== null
          ? {
              id: supersededItem.id,
              version: supersededItem.version,
              lifecycle: 'superseded',
              valid_to: supersededItem.valid_to,
            }
          : null,
    }),
    provenance: {
      author_id: session.principalId,
      role: session.role,
      action: eventType,
    },
    now,
  });

  return {
    statusCode: 200,
    body: {
      as_of: nowIso,
      status: 'APPROVED',
      action: eventType,
      server_seq: serverSeq,
      operation_id: operationId,
      item: approvedItem,
      superseded_item: supersededItem,
      ...(isConflictResolution && body.resolution_strategy !== undefined
        ? { resolution_strategy: body.resolution_strategy }
        : {}),
    },
  };
}

async function lookupIdempotentReject(
  client: PgPoolClientLike,
  operationId: string,
  itemId: string,
  nowIso: string,
): Promise<TeamReviewRejectResult | null> {
  const existingResult = await client.query<ExistingEventRow>(FIND_EVENT_BY_OPERATION_ID_SQL, [
    operationId,
  ]);
  const row = existingResult.rows[0];
  if (row === undefined) {
    return null;
  }

  if (row.entity_id !== itemId || row.operation_type !== 'REJECT_ITEM') {
    throw new SyncRequestError(
      'VERSION_CONFLICT',
      409,
      'operation_id has already been used for a different entity or governance action.',
    );
  }

  const itemResult = await client.query<MemoryItemRow>(SELECT_MEMORY_ITEM_FULL_SQL, [itemId]);
  const itemRow = itemResult.rows[0];
  if (itemRow === undefined) {
    throw new SyncRequestError('ENTITY_NOT_FOUND', 404, 'Memory item was not found.');
  }

  const reasonRaw = row.payload_json?.['reason'];
  const reason = typeof reasonRaw === 'string' && reasonRaw.length > 0 ? reasonRaw : null;

  return {
    statusCode: 200,
    body: {
      as_of: nowIso,
      status: 'ALREADY_PROCESSED',
      action: 'REJECT_ITEM',
      server_seq: parseSafePositiveInt(row.server_seq, 'memory_events.server_seq'),
      operation_id: operationId,
      item: mapItemRow(itemRow),
      reason,
    },
  };
}

/**
 * Authoritative team rejection (`POST /v1/review/items/:id/reject`).
 * Transitions `proposed | contested -> rejected` and appends a `REJECT_ITEM` event.
 * Must run inside a tenant transaction authorized for `REJECT_ITEM` (owner/admin active only).
 */
export async function executeRejectReviewItem(
  client: PgPoolClientLike,
  session: AuthorizedSession,
  itemId: string,
  body: TeamReviewRejectBody,
  now: Date,
): Promise<TeamReviewRejectResult> {
  const nowIso = now.toISOString();
  const operationId = body.operation_id ?? generateUlid();

  if (body.operation_id !== undefined) {
    const idempotent = await lookupIdempotentReject(client, body.operation_id, itemId, nowIso);
    if (idempotent !== null) {
      return idempotent;
    }
  }

  await acquireEntityLocks(client, session.tenantId, [itemId]);

  if (body.operation_id !== undefined) {
    const raced = await lookupIdempotentReject(client, body.operation_id, itemId, nowIso);
    if (raced !== null) {
      return raced;
    }
  }

  const lockResult = await client.query<MemoryItemRow>(LOCK_MEMORY_ITEM_FULL_SQL, [itemId]);
  const itemRow = lockResult.rows[0];
  if (itemRow === undefined) {
    throw new SyncRequestError('ENTITY_NOT_FOUND', 404, 'Memory item was not found.');
  }
  const item = mapItemRow(itemRow);

  if (item.version !== body.expected_version) {
    throw new SyncRequestError(
      'VERSION_CONFLICT',
      409,
      `Expected version ${body.expected_version}, but item "${item.id}" is currently at version ${item.version} (${item.lifecycle}). Refresh the review queue before rejecting.`,
      {
        details: {
          current_version: item.version,
          current_lifecycle: item.lifecycle,
        },
      },
    );
  }

  if (item.lifecycle !== 'proposed' && item.lifecycle !== 'contested') {
    throw new SyncRequestError(
      'INVALID_LIFECYCLE_TRANSITION',
      409,
      `Cannot reject memory item "${item.id}" in lifecycle "${item.lifecycle}".`,
      {
        details: {
          current_version: item.version,
          current_lifecycle: item.lifecycle,
        },
      },
    );
  }

  const transition = transitionLifecycle({
    current: item.lifecycle,
    next: 'rejected',
    actor: 'human',
    scope: item.scope,
  });
  if (!transition.ok) {
    throw new SyncRequestError('INVALID_LIFECYCLE_TRANSITION', 409, transition.error.message);
  }

  const nextVersion = item.version + 1;
  const rejectedRes = await client.query<MemoryItemRow>(UPDATE_REJECT_ITEM_SQL, [
    item.id,
    nextVersion,
    nowIso,
  ]);
  const rejectedRow = rejectedRes.rows[0];
  if (rejectedRow === undefined) {
    throw new Error('Failed to update rejected memory_items row.');
  }
  const rejectedItem = mapItemRow(rejectedRow);
  const reason = body.reason ?? null;

  const serverSeq = await insertEvent(client, {
    operationId,
    tenantId: session.tenantId,
    projectId: rejectedItem.project_id,
    entityId: rejectedItem.id,
    actorId: session.principalId,
    deviceId: session.deviceId,
    operationType: 'REJECT_ITEM',
    expectedVersion: item.version,
    resultingVersion: nextVersion,
    payload: buildGovernanceItemEventPayload(rejectedItem, {
      previous_lifecycle: item.lifecycle,
      rejected_by: session.principalId,
      rejected_at: nowIso,
      reason,
    }),
    provenance: {
      author_id: session.principalId,
      role: session.role,
      action: 'REJECT_ITEM',
    },
    now,
  });

  return {
    statusCode: 200,
    body: {
      as_of: nowIso,
      status: 'REJECTED',
      action: 'REJECT_ITEM',
      server_seq: serverSeq,
      operation_id: operationId,
      item: rejectedItem,
      reason,
    },
  };
}
