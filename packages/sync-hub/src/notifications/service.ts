import type { KeyObject } from 'node:crypto';
import {
  TEAM_NOTIFY_DEFAULT_TTL_MS,
  generateUlid,
  type AckNotificationBody,
  type AckNotificationResponse,
  type ListNotificationsQuery,
  type ListNotificationsResponse,
  type SendNotificationBody,
  type SendNotificationResponse,
  type SyncPushEnvelope,
  type TeamNotificationRecord,
} from '@memorybox/core';
import type { AuthorizedSession } from '../auth/session.js';
import type { PgPoolClientLike } from '../db/types.js';
import { SyncRequestError } from '../errors.js';
import { executeSyncPush } from '../sync/push.js';

interface TeamNotificationRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  from_principal_id: string;
  to_principal_id: string;
  summary: string;
  ref_memory_id: string | null;
  urgent: boolean;
  acked_at: Date | string | null;
  expires_at: Date | string;
  created_at: Date | string;
  sender_signature: string | null;
}

const SELECT_NOTIFICATION_BY_ID_SQL = `
SELECT
  id, tenant_id, project_id, from_principal_id, to_principal_id,
  summary, ref_memory_id, urgent, acked_at, expires_at, created_at, sender_signature
FROM team_notifications
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND id = $1
LIMIT 1
`;

function toIsoString(raw: Date | string): string {
  return raw instanceof Date ? raw.toISOString() : new Date(raw).toISOString();
}

function mapNotificationRow(row: TeamNotificationRow): TeamNotificationRecord {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    project_id: row.project_id,
    from_principal_id: row.from_principal_id,
    to_principal_id: row.to_principal_id,
    summary: row.summary,
    ref_memory_id: row.ref_memory_id,
    urgent: Boolean(row.urgent),
    acked_at: row.acked_at !== null ? toIsoString(row.acked_at) : null,
    expires_at: toIsoString(row.expires_at),
    created_at: toIsoString(row.created_at),
    sender_signature: row.sender_signature ?? null,
  };
}

/**
 * Lists notifications addressed to the authenticated principal in the active tenant.
 * By default (`include_acked=false`, `include_expired=false`) returns only active pending notices.
 */
export async function executeListNotifications(
  client: PgPoolClientLike,
  session: AuthorizedSession,
  query: ListNotificationsQuery,
  now: Date,
): Promise<ListNotificationsResponse> {
  const nowIso = now.toISOString();
  const params: unknown[] = [session.principalId];
  const whereClauses: string[] = [
    "tenant_id = nullif(current_setting('app.tenant_id', true), '')",
    'to_principal_id = $1',
  ];

  if (!query.include_acked) {
    whereClauses.push('acked_at IS NULL');
  }

  if (!query.include_expired) {
    params.push(nowIso);
    whereClauses.push(`expires_at > $${params.length}`);
  }

  if (query.project_id !== undefined) {
    params.push(query.project_id);
    whereClauses.push(`(project_id IS NULL OR project_id = $${params.length})`);
  }

  params.push(query.limit + 1);
  const limitParam = `$${params.length}`;

  const sql = `
SELECT
  id, tenant_id, project_id, from_principal_id, to_principal_id,
  summary, ref_memory_id, urgent, acked_at, expires_at, created_at, sender_signature
FROM team_notifications
WHERE ${whereClauses.join(' AND ')}
ORDER BY urgent DESC, created_at DESC, id DESC
LIMIT ${limitParam}
`;

  const result = await client.query<TeamNotificationRow>(sql, params);
  const hasMore = result.rows.length > query.limit;
  const pageRows = hasMore ? result.rows.slice(0, query.limit) : result.rows;

  return {
    as_of: nowIso,
    tenant_id: session.tenantId,
    notifications: pageRows.map(mapNotificationRow),
    has_more: hasMore,
  };
}

export interface SendNotificationResult {
  readonly statusCode: 201 | 200 | 409;
  readonly body: SendNotificationResponse | Record<string, unknown>;
}

/**
 * Thin REST facade over `executeSyncPush` (`SEND_NOTIFY`), inheriting
 * idempotency, secret scanning, sanitization, sender JWT enforcement, and Ed25519 signing.
 */
export async function executeSendNotification(
  client: PgPoolClientLike,
  session: AuthorizedSession,
  body: SendNotificationBody,
  leasePrivateKey: KeyObject,
  now: Date,
): Promise<SendNotificationResult> {
  const operationId = body.idempotency_key ?? generateUlid();
  const entityId = generateUlid();
  const expiresAtIso =
    body.expires_at !== undefined
      ? body.expires_at
      : new Date(
          now.getTime() +
            (body.ttl_hours !== undefined
              ? body.ttl_hours * 60 * 60 * 1000
              : TEAM_NOTIFY_DEFAULT_TTL_MS),
        ).toISOString();

  const envelope: Extract<SyncPushEnvelope, { operation_type: 'SEND_NOTIFY' }> = {
    operation_id: operationId,
    tenant_id: session.tenantId,
    device_id: session.deviceId,
    entity_id: entityId,
    expected_version: 0,
    policy_version_seen: session.aclVersion,
    operation_type: 'SEND_NOTIFY',
    payload: {
      to_principal_id: body.to_principal_id,
      summary: body.summary,
      project_id: body.project_id,
      ref_memory_id: body.ref_memory_id,
      urgent: body.urgent,
      expires_at: expiresAtIso,
    },
  };

  const pushResult = await executeSyncPush(client, session, envelope, now, { leasePrivateKey });
  if (pushResult.body.status === 'CONFLICT_CONTESTED') {
    return { statusCode: 409, body: pushResult.body };
  }

  const loaded = await client.query<TeamNotificationRow>(SELECT_NOTIFICATION_BY_ID_SQL, [
    pushResult.body.entity_id,
  ]);
  const row = loaded.rows[0];
  if (row === undefined) {
    throw new SyncRequestError(
      'ENTITY_NOT_FOUND',
      404,
      'Persisted notification could not be loaded.',
    );
  }

  return {
    statusCode: pushResult.body.status === 'ACCEPTED' ? 201 : 200,
    body: {
      status: pushResult.body.status,
      id: pushResult.body.entity_id,
      operation_id: pushResult.body.operation_id,
      server_seq: pushResult.body.server_seq,
      notification: mapNotificationRow(row),
    },
  };
}

export interface AckNotificationResult {
  readonly statusCode: 200 | 409;
  readonly body: AckNotificationResponse | Record<string, unknown>;
}

/**
 * Thin REST facade over `executeSyncPush` (`ACK_NOTIFY`), inheriting
 * recipient-only enforcement (`403 FORBIDDEN_ROLE`), idempotency, and event log auditing.
 */
export async function executeAckNotification(
  client: PgPoolClientLike,
  session: AuthorizedSession,
  notificationId: string,
  body: AckNotificationBody,
  now: Date,
): Promise<AckNotificationResult> {
  const operationId = body.idempotency_key ?? generateUlid();

  const envelope: Extract<SyncPushEnvelope, { operation_type: 'ACK_NOTIFY' }> = {
    operation_id: operationId,
    tenant_id: session.tenantId,
    device_id: session.deviceId,
    entity_id: notificationId,
    expected_version: 1,
    policy_version_seen: session.aclVersion,
    operation_type: 'ACK_NOTIFY',
    payload: {},
  };

  const pushResult = await executeSyncPush(client, session, envelope, now);
  if (pushResult.body.status === 'CONFLICT_CONTESTED') {
    return { statusCode: 409, body: pushResult.body };
  }

  const loaded = await client.query<{ acked_at: Date | string | null }>(
    `SELECT acked_at FROM team_notifications
     WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
       AND id = $1
     LIMIT 1`,
    [pushResult.body.entity_id],
  );
  const ackedAtRaw = loaded.rows[0]?.acked_at;
  const ackedAtIso = ackedAtRaw != null ? toIsoString(ackedAtRaw) : now.toISOString();

  return {
    statusCode: 200,
    body: {
      status: pushResult.body.status,
      id: pushResult.body.entity_id,
      operation_id: pushResult.body.operation_id,
      server_seq: pushResult.body.server_seq,
      acked_at: ackedAtIso,
    },
  };
}
