import type { KeyObject } from 'node:crypto';
import {
  TEAM_NOTIFY_DEFAULT_TTL_MS,
  TEAM_NOTIFY_MAX_TTL_MS,
  computeMemoryContentHash,
  formatSecretScanSummary,
  isTerminalLifecycle,
  sanitizeNotificationSummary,
  scanFieldsForSecrets,
  signNotification,
  transitionLifecycle,
  type Lifecycle,
  type SyncPushAcceptedResponse,
  type SyncPushAlreadyProcessedResponse,
  type SyncPushConflictResponse,
  type SyncPushEnvelope,
  type SyncSharedScope,
} from '@memorybox/core';
import type { AuthorizedSession } from '../auth/session.js';
import type { PgPoolClientLike } from '../db/types.js';
import { AccessDeniedError, SyncRequestError } from '../errors.js';

export type SyncPushResult =
  | { readonly statusCode: 200; readonly body: SyncPushAcceptedResponse }
  | { readonly statusCode: 200; readonly body: SyncPushAlreadyProcessedResponse }
  | { readonly statusCode: 409; readonly body: SyncPushConflictResponse };

interface ExistingEventRow {
  server_seq: string | number;
  entity_id: string;
  operation_type: string;
  expected_version: number;
  resulting_version: number;
  payload_json: Record<string, unknown>;
}

interface MemoryItemLockRow {
  id: string;
  project_id: string | null;
  scope: SyncSharedScope;
  lifecycle: Lifecycle;
  version: number;
}

export interface ExecuteSyncPushOptions {
  readonly leasePrivateKey?: KeyObject;
}

interface NotificationLockRow {
  id: string;
  project_id: string | null;
  from_principal_id: string;
  to_principal_id: string;
  acked_at: Date | string | null;
}

interface InsertedEventRow {
  server_seq: string | number;
}

const FIND_EVENT_BY_OPERATION_ID_SQL = `
SELECT server_seq, entity_id, operation_type, expected_version, resulting_version, payload_json
FROM memory_events
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND operation_id = $1
`;

const ADVISORY_LOCK_SQL = `
SELECT pg_advisory_xact_lock(hashtextextended($1, 0))
`;

const LOCK_MEMORY_ITEM_SQL = `
SELECT id, project_id, scope, lifecycle, version
FROM memory_items
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND id = $1
FOR UPDATE
`;

const INSERT_MEMORY_ITEM_SQL = `
INSERT INTO memory_items (
  id, tenant_id, project_id, scope, epistemic_type, lifecycle, origin,
  title, summary, body_md, valid_from, valid_to, replaces_id,
  related_paths, commit_sha, provenance_json, version, content_hash, updated_at
)
VALUES (
  $1, $2, $3, $4, $5, $6, $7,
  $8, $9, $10, $11, $12, $13,
  $14::text[], $15, $16::jsonb, $17, $18, $19
)
`;

const UPDATE_PROPOSED_MEMORY_ITEM_SQL = `
UPDATE memory_items
SET project_id = $2,
    scope = $3,
    epistemic_type = $4,
    lifecycle = 'proposed',
    origin = $5,
    title = $6,
    summary = $7,
    body_md = $8,
    valid_from = $9,
    valid_to = $10,
    related_paths = $11::text[],
    commit_sha = $12,
    provenance_json = $13::jsonb,
    approved_by = NULL,
    approved_at = NULL,
    version = $14,
    content_hash = $15,
    updated_at = $16
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND id = $1
`;

const BUMP_TARGET_VERSION_SQL = `
UPDATE memory_items
SET version = $2,
    updated_at = $3
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND id = $1
`;

const MARK_ITEM_CONTESTED_SQL = `
UPDATE memory_items
SET lifecycle = 'contested',
    version = $2,
    updated_at = $3
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND id = $1
`;

const MARK_COMPETING_REPLACEMENTS_CONTESTED_SQL = `
UPDATE memory_items
SET lifecycle = 'contested',
    version = version + 1,
    updated_at = $2
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND replaces_id = $1
  AND lifecycle = 'proposed'
`;

const INSERT_MEMORY_EVENT_SQL = `
INSERT INTO memory_events (
  operation_id, tenant_id, project_id, entity_id, actor_id, device_id,
  operation_type, expected_version, resulting_version, payload_json, provenance_json, created_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12)
RETURNING server_seq
`;

const CHECK_ACTIVE_MEMBER_SQL = `
SELECT 1 AS ok
FROM memberships
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND principal_id = $1
  AND revoked_at IS NULL
`;

const LOCK_NOTIFICATION_SQL = `
SELECT id, project_id, from_principal_id, to_principal_id, acked_at
FROM team_notifications
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND id = $1
FOR UPDATE
`;

const INSERT_NOTIFICATION_SQL = `
INSERT INTO team_notifications (
  id, tenant_id, project_id, from_principal_id, to_principal_id,
  summary, ref_memory_id, urgent, expires_at, created_at, sender_signature
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
`;

const ACK_NOTIFICATION_SQL = `
UPDATE team_notifications
SET acked_at = $2
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND id = $1
`;

function parseSafePositiveInt(raw: string | number, field: string): number {
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${field} is not a positive safe integer.`);
  }
  return value;
}

function isPgForeignKeyViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '23503'
  );
}

function scanEnvelopeForSecrets(envelope: SyncPushEnvelope): void {
  if (envelope.operation_type === 'PROPOSE_ITEM' || envelope.operation_type === 'SUPERSEDE_ITEM') {
    const { payload } = envelope;
    const scan = scanFieldsForSecrets({
      title: payload.title,
      summary: payload.summary,
      body_md: payload.body_md,
      source_ref: payload.source_ref,
      related_paths: payload.related_paths.join('\n'),
    });
    if (!scan.clean) {
      throw new SyncRequestError('SECRET_DETECTED', 422, formatSecretScanSummary(scan.findings), {
        findings: scan.findings,
      });
    }
    return;
  }

  if (envelope.operation_type === 'SEND_NOTIFY') {
    const sanitized = sanitizeNotificationSummary(envelope.payload.summary);
    const fields: Record<string, string> = {
      summary: sanitized.ok ? sanitized.value : envelope.payload.summary,
    };
    const scan = scanFieldsForSecrets(fields);
    if (!scan.clean) {
      throw new SyncRequestError('SECRET_DETECTED', 422, formatSecretScanSummary(scan.findings), {
        findings: scan.findings,
      });
    }
    if (sanitized.ok && sanitized.value !== envelope.payload.summary) {
      const rawScan = scanFieldsForSecrets({ summary: envelope.payload.summary });
      if (!rawScan.clean) {
        throw new SyncRequestError(
          'SECRET_DETECTED',
          422,
          formatSecretScanSummary(rawScan.findings),
          { findings: rawScan.findings },
        );
      }
    }
  }
}

async function lookupExistingOperation(
  client: PgPoolClientLike,
  envelope: SyncPushEnvelope,
): Promise<SyncPushResult | null> {
  const existing = await client.query<ExistingEventRow>(FIND_EVENT_BY_OPERATION_ID_SQL, [
    envelope.operation_id,
  ]);
  const row = existing.rows[0];
  if (row === undefined) {
    return null;
  }

  const serverSeq = parseSafePositiveInt(row.server_seq, 'memory_events.server_seq');
  const resultingVersion = parseSafePositiveInt(
    row.resulting_version,
    'memory_events.resulting_version',
  );

  if (row.operation_type === 'CONFLICT_CONTESTED') {
    const targetKind = row.payload_json['target_kind'];
    return {
      statusCode: 409,
      body: {
        status: 'CONFLICT_CONTESTED',
        code: 'CONFLICT_CONTESTED',
        operation_id: envelope.operation_id,
        entity_id: row.entity_id,
        server_seq: serverSeq,
        expected_version: row.expected_version,
        current_version: resultingVersion,
        ...(targetKind === 'team_notification' ? {} : { lifecycle: 'contested' as const }),
        message: 'Version conflict detected; entity marked as contested for human resolution.',
      },
    };
  }

  return {
    statusCode: 200,
    body: {
      status: 'ALREADY_PROCESSED',
      operation_id: envelope.operation_id,
      entity_id: row.entity_id,
      server_seq: serverSeq,
      resulting_version: resultingVersion,
    },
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

async function recordMemoryItemConflict(
  client: PgPoolClientLike,
  session: AuthorizedSession,
  envelope: SyncPushEnvelope,
  existing: MemoryItemLockRow,
  now: Date,
  reason: string,
  markCompetingReplacements: boolean,
): Promise<SyncPushResult> {
  let newVersion = existing.version;
  const nowIso = now.toISOString();

  if (existing.lifecycle === 'contested') {
    newVersion = existing.version + 1;
    await client.query(MARK_ITEM_CONTESTED_SQL, [existing.id, newVersion, nowIso]);
  } else if (!isTerminalLifecycle(existing.lifecycle)) {
    const transition = transitionLifecycle({
      current: existing.lifecycle,
      next: 'contested',
      actor: 'system',
      scope: existing.scope,
    });
    if (!transition.ok) {
      throw transition.error;
    }
    newVersion = existing.version + 1;
    await client.query(MARK_ITEM_CONTESTED_SQL, [existing.id, newVersion, nowIso]);
  }

  if (markCompetingReplacements) {
    await client.query(MARK_COMPETING_REPLACEMENTS_CONTESTED_SQL, [existing.id, nowIso]);
  }

  const serverSeq = await insertEvent(client, {
    operationId: envelope.operation_id,
    tenantId: session.tenantId,
    projectId: existing.project_id,
    entityId: existing.id,
    actorId: session.principalId,
    deviceId: session.deviceId,
    operationType: 'CONFLICT_CONTESTED',
    expectedVersion: envelope.expected_version,
    resultingVersion: newVersion,
    payload: {
      target_kind: 'memory_item',
      requested_operation_type: envelope.operation_type,
      previous_lifecycle: existing.lifecycle,
      current_version_before_conflict: existing.version,
      incoming_payload: envelope.payload,
      conflict_reason: reason,
    },
    provenance: {
      author_id: session.principalId,
      policy_version_seen: envelope.policy_version_seen,
    },
    now,
  });

  return {
    statusCode: 409,
    body: {
      status: 'CONFLICT_CONTESTED',
      code: 'CONFLICT_CONTESTED',
      operation_id: envelope.operation_id,
      entity_id: existing.id,
      server_seq: serverSeq,
      expected_version: envelope.expected_version,
      current_version: newVersion,
      lifecycle: 'contested',
      message: 'Version conflict detected; entity marked as contested for human resolution.',
    },
  };
}

async function handleProposeItem(
  client: PgPoolClientLike,
  session: AuthorizedSession,
  envelope: Extract<SyncPushEnvelope, { operation_type: 'PROPOSE_ITEM' }>,
  now: Date,
): Promise<SyncPushResult> {
  const { payload } = envelope;
  const nowIso = now.toISOString();
  const validFrom = payload.valid_from ?? nowIso;
  const contentHash = computeMemoryContentHash({
    title: payload.title,
    summary: payload.summary,
    body_md: payload.body_md,
  });
  const provenance: Record<string, unknown> = {
    author_id: session.principalId,
    source_ref: payload.source_ref,
    ...(payload.session_id !== null ? { session_id: payload.session_id } : {}),
    policy_version_seen: envelope.policy_version_seen,
  };

  const lockResult = await client.query<MemoryItemLockRow>(LOCK_MEMORY_ITEM_SQL, [
    envelope.entity_id,
  ]);
  const existing = lockResult.rows[0];

  if (envelope.expected_version === 0) {
    if (existing !== undefined) {
      return recordMemoryItemConflict(
        client,
        session,
        envelope,
        existing,
        now,
        'Entity already exists for expected_version=0.',
        false,
      );
    }

    // Invariant 4: every PROPOSE_ITEM in project/org scope starts in quarantine (`proposed`).
    await client.query(INSERT_MEMORY_ITEM_SQL, [
      envelope.entity_id,
      session.tenantId,
      payload.project_id,
      payload.scope,
      payload.epistemic_type,
      'proposed',
      payload.origin,
      payload.title,
      payload.summary,
      payload.body_md,
      validFrom,
      payload.valid_to,
      null,
      payload.related_paths,
      payload.commit_sha,
      JSON.stringify(provenance),
      1,
      contentHash,
      nowIso,
    ]);

    const serverSeq = await insertEvent(client, {
      operationId: envelope.operation_id,
      tenantId: session.tenantId,
      projectId: payload.project_id,
      entityId: envelope.entity_id,
      actorId: session.principalId,
      deviceId: session.deviceId,
      operationType: 'PROPOSE_ITEM',
      expectedVersion: 0,
      resultingVersion: 1,
      payload: {
        ...payload,
        lifecycle: 'proposed',
        valid_from: validFrom,
        content_hash: contentHash,
      },
      provenance,
      now,
    });

    return {
      statusCode: 200,
      body: {
        status: 'ACCEPTED',
        operation_id: envelope.operation_id,
        entity_id: envelope.entity_id,
        server_seq: serverSeq,
        resulting_version: 1,
        lifecycle: 'proposed',
      },
    };
  }

  if (existing === undefined) {
    throw new SyncRequestError('ENTITY_NOT_FOUND', 404, 'Target memory item was not found.');
  }

  if (
    existing.version !== envelope.expected_version ||
    existing.lifecycle === 'contested' ||
    isTerminalLifecycle(existing.lifecycle)
  ) {
    return recordMemoryItemConflict(
      client,
      session,
      envelope,
      existing,
      now,
      'Expected version diverged or entity is not updatable.',
      false,
    );
  }

  const nextVersion = envelope.expected_version + 1;
  await client.query(UPDATE_PROPOSED_MEMORY_ITEM_SQL, [
    envelope.entity_id,
    payload.project_id,
    payload.scope,
    payload.epistemic_type,
    payload.origin,
    payload.title,
    payload.summary,
    payload.body_md,
    validFrom,
    payload.valid_to,
    payload.related_paths,
    payload.commit_sha,
    JSON.stringify(provenance),
    nextVersion,
    contentHash,
    nowIso,
  ]);

  const serverSeq = await insertEvent(client, {
    operationId: envelope.operation_id,
    tenantId: session.tenantId,
    projectId: payload.project_id,
    entityId: envelope.entity_id,
    actorId: session.principalId,
    deviceId: session.deviceId,
    operationType: 'PROPOSE_ITEM',
    expectedVersion: envelope.expected_version,
    resultingVersion: nextVersion,
    payload: {
      ...payload,
      lifecycle: 'proposed',
      valid_from: validFrom,
      content_hash: contentHash,
    },
    provenance,
    now,
  });

  return {
    statusCode: 200,
    body: {
      status: 'ACCEPTED',
      operation_id: envelope.operation_id,
      entity_id: envelope.entity_id,
      server_seq: serverSeq,
      resulting_version: nextVersion,
      lifecycle: 'proposed',
    },
  };
}

async function handleSupersedeItem(
  client: PgPoolClientLike,
  session: AuthorizedSession,
  envelope: Extract<SyncPushEnvelope, { operation_type: 'SUPERSEDE_ITEM' }>,
  now: Date,
): Promise<SyncPushResult> {
  const { payload } = envelope;
  const nowIso = now.toISOString();
  const validFrom = payload.valid_from ?? nowIso;
  const contentHash = computeMemoryContentHash({
    title: payload.title,
    summary: payload.summary,
    body_md: payload.body_md,
  });
  const provenance: Record<string, unknown> = {
    author_id: session.principalId,
    source_ref: payload.source_ref,
    ...(payload.session_id !== null ? { session_id: payload.session_id } : {}),
    policy_version_seen: envelope.policy_version_seen,
  };

  const targetLock = await client.query<MemoryItemLockRow>(LOCK_MEMORY_ITEM_SQL, [
    envelope.entity_id,
  ]);
  const target = targetLock.rows[0];
  if (target === undefined) {
    throw new SyncRequestError('ENTITY_NOT_FOUND', 404, 'Target memory item was not found.');
  }

  const replacementLock = await client.query<MemoryItemLockRow>(LOCK_MEMORY_ITEM_SQL, [
    payload.replacement_id,
  ]);
  const existingReplacement = replacementLock.rows[0];

  if (
    existingReplacement !== undefined ||
    target.version !== envelope.expected_version ||
    target.lifecycle === 'contested' ||
    isTerminalLifecycle(target.lifecycle)
  ) {
    return recordMemoryItemConflict(
      client,
      session,
      envelope,
      target,
      now,
      existingReplacement !== undefined
        ? 'Replacement item ID already exists.'
        : 'Target item version diverged before supersede.',
      true,
    );
  }

  const nextTargetVersion = envelope.expected_version + 1;

  // Replacement enters quarantine (`proposed`) with replaces_id = target.id.
  // Target retains its current lifecycle (`active` stays searchable until human approval in 3.5)
  // while bumping version so concurrent supersedes detect conflict deterministically.
  await client.query(INSERT_MEMORY_ITEM_SQL, [
    payload.replacement_id,
    session.tenantId,
    payload.project_id,
    payload.scope,
    payload.epistemic_type,
    'proposed',
    payload.origin,
    payload.title,
    payload.summary,
    payload.body_md,
    validFrom,
    payload.valid_to,
    envelope.entity_id,
    payload.related_paths,
    payload.commit_sha,
    JSON.stringify(provenance),
    1,
    contentHash,
    nowIso,
  ]);

  await client.query(BUMP_TARGET_VERSION_SQL, [envelope.entity_id, nextTargetVersion, nowIso]);

  const serverSeq = await insertEvent(client, {
    operationId: envelope.operation_id,
    tenantId: session.tenantId,
    projectId: payload.project_id,
    entityId: envelope.entity_id,
    actorId: session.principalId,
    deviceId: session.deviceId,
    operationType: 'SUPERSEDE_ITEM',
    expectedVersion: envelope.expected_version,
    resultingVersion: nextTargetVersion,
    payload: {
      ...payload,
      replaces_id: envelope.entity_id,
      lifecycle: 'proposed',
      valid_from: validFrom,
      content_hash: contentHash,
    },
    provenance,
    now,
  });

  return {
    statusCode: 200,
    body: {
      status: 'ACCEPTED',
      operation_id: envelope.operation_id,
      entity_id: envelope.entity_id,
      server_seq: serverSeq,
      resulting_version: nextTargetVersion,
      lifecycle: 'proposed',
      replacement_id: payload.replacement_id,
    },
  };
}

async function handleSendNotify(
  client: PgPoolClientLike,
  session: AuthorizedSession,
  envelope: Extract<SyncPushEnvelope, { operation_type: 'SEND_NOTIFY' }>,
  now: Date,
  leasePrivateKey?: KeyObject,
): Promise<SyncPushResult> {
  const { payload } = envelope;
  const sanitized = sanitizeNotificationSummary(payload.summary);
  if (!sanitized.ok) {
    throw new SyncRequestError('INVALID_REQUEST', 400, sanitized.error);
  }
  const cleanSummary = sanitized.value;

  const nowMs = now.getTime();
  const expiresAtDate =
    payload.expires_at !== undefined
      ? new Date(payload.expires_at)
      : new Date(nowMs + TEAM_NOTIFY_DEFAULT_TTL_MS);

  if (
    expiresAtDate.getTime() <= nowMs ||
    expiresAtDate.getTime() - nowMs > TEAM_NOTIFY_MAX_TTL_MS
  ) {
    throw new SyncRequestError(
      'INVALID_REQUEST',
      400,
      'Notification expires_at must be in the future and at most 30 days ahead.',
    );
  }

  const recipient = await client.query<{ ok: number }>(CHECK_ACTIVE_MEMBER_SQL, [
    payload.to_principal_id,
  ]);
  if (recipient.rows[0]?.ok !== 1) {
    throw new SyncRequestError(
      'INVALID_REFERENCE',
      422,
      'Referenced recipient is not an active member of this tenant.',
    );
  }

  const existing = await client.query<NotificationLockRow>(LOCK_NOTIFICATION_SQL, [
    envelope.entity_id,
  ]);
  if (existing.rows[0] !== undefined) {
    const serverSeq = await insertEvent(client, {
      operationId: envelope.operation_id,
      tenantId: session.tenantId,
      projectId: existing.rows[0].project_id,
      entityId: envelope.entity_id,
      actorId: session.principalId,
      deviceId: session.deviceId,
      operationType: 'CONFLICT_CONTESTED',
      expectedVersion: 0,
      resultingVersion: 1,
      payload: {
        target_kind: 'team_notification',
        requested_operation_type: 'SEND_NOTIFY',
        conflict_reason: 'Notification ID already exists.',
      },
      provenance: {
        author_id: session.principalId,
        policy_version_seen: envelope.policy_version_seen,
      },
      now,
    });

    return {
      statusCode: 409,
      body: {
        status: 'CONFLICT_CONTESTED',
        code: 'CONFLICT_CONTESTED',
        operation_id: envelope.operation_id,
        entity_id: envelope.entity_id,
        server_seq: serverSeq,
        expected_version: 0,
        current_version: 1,
        message: 'Notification already exists with a different operation.',
      },
    };
  }

  const nowIso = now.toISOString();
  const expiresAtIso = expiresAtDate.toISOString();
  const senderSignature =
    leasePrivateKey !== undefined
      ? signNotification(
          {
            id: envelope.entity_id,
            tenant_id: session.tenantId,
            project_id: payload.project_id,
            from_principal_id: session.principalId,
            to_principal_id: payload.to_principal_id,
            summary: cleanSummary,
            ref_memory_id: payload.ref_memory_id,
            urgent: payload.urgent,
            created_at: nowIso,
            expires_at: expiresAtIso,
          },
          leasePrivateKey,
        )
      : null;

  await client.query(INSERT_NOTIFICATION_SQL, [
    envelope.entity_id,
    session.tenantId,
    payload.project_id,
    session.principalId,
    payload.to_principal_id,
    cleanSummary,
    payload.ref_memory_id,
    payload.urgent,
    expiresAtIso,
    nowIso,
    senderSignature,
  ]);

  const serverSeq = await insertEvent(client, {
    operationId: envelope.operation_id,
    tenantId: session.tenantId,
    projectId: payload.project_id,
    entityId: envelope.entity_id,
    actorId: session.principalId,
    deviceId: session.deviceId,
    operationType: 'SEND_NOTIFY',
    expectedVersion: 0,
    resultingVersion: 1,
    payload: {
      from_principal_id: session.principalId,
      to_principal_id: payload.to_principal_id,
      summary: cleanSummary,
      project_id: payload.project_id,
      ref_memory_id: payload.ref_memory_id,
      urgent: payload.urgent,
      created_at: nowIso,
      expires_at: expiresAtIso,
      sender_signature: senderSignature,
    },
    provenance: {
      author_id: session.principalId,
      policy_version_seen: envelope.policy_version_seen,
    },
    now,
  });

  return {
    statusCode: 200,
    body: {
      status: 'ACCEPTED',
      operation_id: envelope.operation_id,
      entity_id: envelope.entity_id,
      server_seq: serverSeq,
      resulting_version: 1,
    },
  };
}

async function handleAckNotify(
  client: PgPoolClientLike,
  session: AuthorizedSession,
  envelope: Extract<SyncPushEnvelope, { operation_type: 'ACK_NOTIFY' }>,
  now: Date,
): Promise<SyncPushResult> {
  const lockResult = await client.query<NotificationLockRow>(LOCK_NOTIFICATION_SQL, [
    envelope.entity_id,
  ]);
  const notification = lockResult.rows[0];
  if (notification === undefined) {
    throw new SyncRequestError('ENTITY_NOT_FOUND', 404, 'Target notification was not found.');
  }

  if (notification.to_principal_id !== session.principalId) {
    throw new AccessDeniedError(
      'FORBIDDEN_ROLE',
      'Only the notification recipient can acknowledge it.',
    );
  }

  if (notification.acked_at !== null) {
    const serverSeq = await insertEvent(client, {
      operationId: envelope.operation_id,
      tenantId: session.tenantId,
      projectId: notification.project_id,
      entityId: envelope.entity_id,
      actorId: session.principalId,
      deviceId: session.deviceId,
      operationType: 'CONFLICT_CONTESTED',
      expectedVersion: 1,
      resultingVersion: 2,
      payload: {
        target_kind: 'team_notification',
        requested_operation_type: 'ACK_NOTIFY',
        conflict_reason: 'Notification was already acknowledged.',
      },
      provenance: {
        author_id: session.principalId,
        policy_version_seen: envelope.policy_version_seen,
      },
      now,
    });

    return {
      statusCode: 409,
      body: {
        status: 'CONFLICT_CONTESTED',
        code: 'CONFLICT_CONTESTED',
        operation_id: envelope.operation_id,
        entity_id: envelope.entity_id,
        server_seq: serverSeq,
        expected_version: 1,
        current_version: 2,
        message: 'Notification was already acknowledged.',
      },
    };
  }

  const nowIso = now.toISOString();
  await client.query(ACK_NOTIFICATION_SQL, [envelope.entity_id, nowIso]);

  const serverSeq = await insertEvent(client, {
    operationId: envelope.operation_id,
    tenantId: session.tenantId,
    projectId: notification.project_id,
    entityId: envelope.entity_id,
    actorId: session.principalId,
    deviceId: session.deviceId,
    operationType: 'ACK_NOTIFY',
    expectedVersion: 1,
    resultingVersion: 2,
    payload: {
      acked_at: nowIso,
      from_principal_id: notification.from_principal_id,
      to_principal_id: notification.to_principal_id,
    },
    provenance: {
      author_id: session.principalId,
      policy_version_seen: envelope.policy_version_seen,
    },
    now,
  });

  return {
    statusCode: 200,
    body: {
      status: 'ACCEPTED',
      operation_id: envelope.operation_id,
      entity_id: envelope.entity_id,
      server_seq: serverSeq,
      resulting_version: 2,
    },
  };
}

/**
 * Authoritative Sync Hub sequencer for `POST /v1/sync/push`.
 * Must run inside an authenticated, policy-checked tenant transaction (`withTenantTx`).
 */
export async function executeSyncPush(
  client: PgPoolClientLike,
  session: AuthorizedSession,
  envelope: SyncPushEnvelope,
  now: Date,
  options?: ExecuteSyncPushOptions,
): Promise<SyncPushResult> {
  // Fast-path idempotency check before secret scanning or locking
  const alreadyProcessed = await lookupExistingOperation(client, envelope);
  if (alreadyProcessed !== null) {
    return alreadyProcessed;
  }

  // Never allow secrets to touch locks or the immutable event log
  scanEnvelopeForSecrets(envelope);

  // Serialize concurrent operations touching the same entity (including expected_version=0 inserts)
  const lockIds =
    envelope.operation_type === 'SUPERSEDE_ITEM'
      ? [envelope.entity_id, envelope.payload.replacement_id]
      : [envelope.entity_id];
  await acquireEntityLocks(client, session.tenantId, lockIds);

  // Re-check idempotency after acquiring lock in case an identical operation_id raced in parallel
  const racedProcessed = await lookupExistingOperation(client, envelope);
  if (racedProcessed !== null) {
    return racedProcessed;
  }

  try {
    switch (envelope.operation_type) {
      case 'PROPOSE_ITEM':
        return await handleProposeItem(client, session, envelope, now);
      case 'SUPERSEDE_ITEM':
        return await handleSupersedeItem(client, session, envelope, now);
      case 'SEND_NOTIFY':
        return await handleSendNotify(client, session, envelope, now, options?.leasePrivateKey);
      case 'ACK_NOTIFY':
        return await handleAckNotify(client, session, envelope, now);
    }
  } catch (error) {
    if (isPgForeignKeyViolation(error)) {
      throw new SyncRequestError(
        'INVALID_REFERENCE',
        422,
        'Referenced project or memory item does not exist in this tenant.',
      );
    }
    throw error;
  }
}
