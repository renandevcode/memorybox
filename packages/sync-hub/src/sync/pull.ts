import type { KeyObject } from 'node:crypto';
import {
  createLeasePayload,
  signLease,
  type SyncPullEvent,
  type SyncPullQuery,
  type SyncPullResponse,
} from '@memorybox/core';
import type { AuthorizedSession } from '../auth/session.js';
import type { PgPoolClientLike } from '../db/types.js';

interface EventRow {
  server_seq: string | number;
  operation_id: string;
  tenant_id: string;
  project_id: string | null;
  entity_id: string;
  actor_id: string;
  device_id: string;
  operation_type: string;
  expected_version: number;
  resulting_version: number;
  payload_json: Record<string, unknown>;
  provenance_json: Record<string, unknown>;
  created_at: Date | string;
}

// Explicit tenant_id predicate is redundant with RLS on purpose (defense in depth).
// SEND_NOTIFY / ACK_NOTIFY events are scoped strictly to sender/recipient so direct
// colleague notices never leak to unrelated teammates over the pull wire.
const PULL_EVENTS_SQL = `
SELECT
  server_seq, operation_id, tenant_id, project_id, entity_id,
  actor_id, device_id, operation_type, expected_version, resulting_version,
  payload_json, provenance_json, created_at
FROM memory_events
WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND server_seq > $1
  AND (
    operation_type NOT IN ('SEND_NOTIFY', 'ACK_NOTIFY')
    OR actor_id = nullif(current_setting('app.principal_id', true), '')
    OR payload_json->>'to_principal_id' = nullif(current_setting('app.principal_id', true), '')
    OR payload_json->>'from_principal_id' = nullif(current_setting('app.principal_id', true), '')
  )
ORDER BY server_seq ASC
LIMIT $2
`;

function parseServerSeq(raw: string | number): number {
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error('memory_events.server_seq is not a positive safe integer.');
  }
  return value;
}

function toIsoString(raw: Date | string): string {
  return raw instanceof Date ? raw.toISOString() : new Date(raw).toISOString();
}

function mapEventRow(row: EventRow): SyncPullEvent {
  return {
    server_seq: parseServerSeq(row.server_seq),
    operation_id: row.operation_id,
    tenant_id: row.tenant_id,
    project_id: row.project_id,
    entity_id: row.entity_id,
    actor_id: row.actor_id,
    device_id: row.device_id,
    operation_type: row.operation_type,
    expected_version: row.expected_version,
    resulting_version: row.resulting_version,
    payload: row.payload_json,
    provenance: row.provenance_json,
    created_at: toIsoString(row.created_at),
  };
}

/**
 * Incremental tenant-scoped event pull + Ed25519 7-day lease issuance.
 * Must run inside a READ ONLY tenant transaction authorized for `PULL`.
 */
export async function executeSyncPull(
  client: PgPoolClientLike,
  session: AuthorizedSession,
  query: SyncPullQuery,
  leasePrivateKey: KeyObject,
  now: Date,
): Promise<SyncPullResponse> {
  const result = await client.query<EventRow>(PULL_EVENTS_SQL, [query.since_seq, query.limit + 1]);
  const hasMore = result.rows.length > query.limit;
  const pageRows = hasMore ? result.rows.slice(0, query.limit) : result.rows;
  const events = pageRows.map(mapEventRow);
  const lastEvent = events[events.length - 1];
  const nextCursor = lastEvent !== undefined ? lastEvent.server_seq : query.since_seq;

  const leasePayload = createLeasePayload({
    tenant_id: session.tenantId,
    user_id: session.principalId,
    device_id: session.deviceId,
    acl_version: session.aclVersion,
    issued_at: now,
  });
  const lease = signLease(leasePayload, leasePrivateKey);

  return {
    events,
    next_cursor: nextCursor,
    has_more: hasMore,
    acl_version: session.aclVersion,
    lease,
  };
}
