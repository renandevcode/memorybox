import type { KeyObject } from 'node:crypto';
import {
  EpistemicTypeSchema,
  LifecycleSchema,
  MemoryItemSchema,
  OriginSchema,
  SYNC_PULL_DEFAULT_LIMIT,
  SYNC_PULL_MAX_LIMIT,
  SyncPullResponseSchema,
  SyncPushAcceptedResponseSchema,
  SyncPushAlreadyProcessedResponseSchema,
  SyncPushConflictResponseSchema,
  SyncPushEnvelopeSchema,
  SyncSharedScopeSchema,
  TeamNotificationRecordSchema,
  computeMemoryContentHash,
  err,
  ok,
  parseEd25519PublicKey,
  sanitizeNotificationSummary,
  verifyLeaseSignature,
  verifyNotificationSignature,
  type MemoryItem,
  type Result,
  type SyncPullEvent,
  type SyncRunOutput,
  type TeamNotificationRecord,
} from '@memorybox/core';
import {
  purgeTenantCache,
  validateTenantId,
  type CorporateCache,
  type LocalStorage,
} from '@memorybox/storage-local';
import { DaemonError } from '../errors.js';
import { validateSyncHubUrl } from './config.js';

export type SyncFetchFn = typeof fetch;

const DEFAULT_MAX_PULL_PAGES = 50;
const REVOKED_CODES = new Set(['LEASE_REVOKED', 'UNAUTHORIZED_REVOKED']);

export interface SyncClientOptions {
  readonly storage: LocalStorage;
  readonly corporateCache: CorporateCache;
  readonly hubUrl?: string | null;
  readonly hubPublicKey?: string | KeyObject | null;
  readonly fetchFn?: SyncFetchFn;
  readonly now?: () => Date;
}

export interface SyncRunRequest {
  readonly tenantId: string;
  readonly userId: string;
  readonly deviceId: string;
  readonly authToken: string;
  readonly hubUrl?: string;
  readonly pullLimit?: number;
  readonly maxPullPages?: number;
}

function extractRevokedCode(body: unknown): 'LEASE_REVOKED' | 'UNAUTHORIZED_REVOKED' | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return null;
  }
  const rec = body as Record<string, unknown>;
  const code = rec['code'];
  if (typeof code === 'string' && REVOKED_CODES.has(code)) {
    return code as 'LEASE_REVOKED' | 'UNAUTHORIZED_REVOKED';
  }
  const status = rec['status'];
  if (typeof status === 'string' && REVOKED_CODES.has(status)) {
    return status as 'LEASE_REVOKED' | 'UNAUTHORIZED_REVOKED';
  }
  return null;
}

function extractErrorMessage(body: unknown, fallback: string): string {
  if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
    const msg = (body as Record<string, unknown>)['message'];
    if (typeof msg === 'string' && msg.trim().length > 0) {
      return msg.trim().slice(0, 300);
    }
  }
  return fallback;
}

async function safeReadJson(response: Response): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch {
    return null;
  }
}

function maxIsoTimestamp(a: string | null | undefined, b: string): string {
  if (a === null || a === undefined) {
    return b;
  }
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (Number.isNaN(aMs)) {
    return b;
  }
  if (Number.isNaN(bMs)) {
    return a;
  }
  return aMs >= bMs ? a : b;
}

function parseRelatedPaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

function buildItemFromEventPayload(
  event: SyncPullEvent,
  itemId: string,
  replacesId: string | null,
  version: number,
): MemoryItem | null {
  const payload = event.payload;
  const scopeParsed = SyncSharedScopeSchema.safeParse(payload['scope']);
  const epistemicParsed = EpistemicTypeSchema.safeParse(payload['epistemic_type']);
  const originParsed = OriginSchema.safeParse(payload['origin'] ?? 'agent');
  const lifecycleParsed = LifecycleSchema.safeParse(payload['lifecycle'] ?? 'proposed');

  const title = typeof payload['title'] === 'string' ? payload['title'] : '';
  const summary = typeof payload['summary'] === 'string' ? payload['summary'] : '';
  const bodyMd = typeof payload['body_md'] === 'string' ? payload['body_md'] : '';

  if (
    !scopeParsed.success ||
    !epistemicParsed.success ||
    !originParsed.success ||
    !lifecycleParsed.success ||
    title.length === 0 ||
    summary.length === 0 ||
    bodyMd.length === 0
  ) {
    return null;
  }

  const validFrom =
    typeof payload['valid_from'] === 'string' ? payload['valid_from'] : event.created_at;
  const validTo = typeof payload['valid_to'] === 'string' ? payload['valid_to'] : null;
  const commitSha = typeof payload['commit_sha'] === 'string' ? payload['commit_sha'] : null;
  const contentHash =
    typeof payload['content_hash'] === 'string'
      ? payload['content_hash']
      : computeMemoryContentHash({ title, summary, body_md: bodyMd });

  const provRaw = event.provenance;
  const authorId =
    typeof provRaw['author_id'] === 'string' && provRaw['author_id'].trim().length > 0
      ? provRaw['author_id']
      : event.actor_id;
  const sourceRef =
    typeof provRaw['source_ref'] === 'string' && provRaw['source_ref'].trim().length > 0
      ? provRaw['source_ref']
      : typeof payload['source_ref'] === 'string' && payload['source_ref'].trim().length > 0
        ? payload['source_ref']
        : `sync:${event.operation_id}`;
  const sessionId =
    typeof provRaw['session_id'] === 'string' && provRaw['session_id'].trim().length > 0
      ? provRaw['session_id']
      : typeof payload['session_id'] === 'string' && payload['session_id'].trim().length > 0
        ? payload['session_id']
        : undefined;

  const projectId =
    scopeParsed.data === 'org'
      ? null
      : typeof payload['project_id'] === 'string'
        ? payload['project_id']
        : event.project_id;

  const candidate = {
    id: itemId,
    tenant_id: event.tenant_id,
    project_id: projectId,
    scope: scopeParsed.data,
    epistemic_type: epistemicParsed.data,
    lifecycle: lifecycleParsed.data,
    origin: originParsed.data,
    title,
    summary,
    body_md: bodyMd,
    valid_from: validFrom,
    valid_to: validTo,
    replaces_id: replacesId,
    related_paths: parseRelatedPaths(payload['related_paths']),
    commit_sha: commitSha,
    provenance: {
      author_id: authorId,
      source_ref: sourceRef,
      ...(sessionId !== undefined ? { session_id: sessionId } : {}),
    },
    version,
    content_hash: contentHash,
    updated_at: event.created_at,
  };

  const validated = MemoryItemSchema.safeParse(candidate);
  return validated.success ? validated.data : null;
}

/**
 * Daemon Sync Client:
 * 1. Drains `sync_outbox` to `POST /v1/sync/push` with idempotent `operation_id`s;
 * 2. Pulls incremental events from `GET /v1/sync/pull` and verifies Ed25519 7-day leases;
 * 3. Encrypts corporate items into `~/.memorybox/cache/<tenant_id>/` (AES-256-GCM + AAD)
 *    and updates local SQLite projection + `lease_state`;
 * 4. Immediately executes `purgeTenantCache` on `403 LEASE_REVOKED` or `403 UNAUTHORIZED_REVOKED`
 *    while preserving 100% of the personal vault.
 */
export class SyncClient {
  private readonly storage: LocalStorage;
  private readonly corporateCache: CorporateCache;
  private readonly defaultHubUrl: string | null;
  private readonly hubPublicKey: KeyObject | null;
  private readonly fetchFn: SyncFetchFn;
  private readonly now: () => Date;

  public constructor(options: SyncClientOptions) {
    this.storage = options.storage;
    this.corporateCache = options.corporateCache;
    this.defaultHubUrl = options.hubUrl ?? null;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.now = options.now ?? (() => new Date());

    if (options.hubPublicKey !== undefined && options.hubPublicKey !== null) {
      this.hubPublicKey = parseEd25519PublicKey(options.hubPublicKey);
    } else {
      this.hubPublicKey = null;
    }
  }

  public async sync(request: SyncRunRequest): Promise<Result<SyncRunOutput, DaemonError>> {
    const validTenant = validateTenantId(request.tenantId);
    if (!validTenant.ok) {
      return err(new DaemonError('INVALID_REQUEST', validTenant.error.message));
    }
    const tenantId = validTenant.value;

    const rawHubUrl = request.hubUrl ?? this.defaultHubUrl;
    if (rawHubUrl === null || rawHubUrl.trim().length === 0) {
      return err(
        new DaemonError(
          'SYNC_CONFIG_ERROR',
          'Sync Hub URL is not configured (set MEMORYBOX_SYNC_HUB_URL, ~/.memorybox/sync.json, or --hub-url)',
        ),
      );
    }

    const validatedUrl = validateSyncHubUrl(rawHubUrl);
    if (!validatedUrl.ok) {
      return validatedUrl;
    }
    const hubUrl = validatedUrl.value;

    if (this.hubPublicKey === null) {
      return err(
        new DaemonError(
          'SYNC_CONFIG_ERROR',
          'Sync Hub Ed25519 public key is not configured (fail-closed); set MEMORYBOX_HUB_PUBLIC_KEY or ~/.memorybox/sync.json',
        ),
      );
    }

    const authToken = request.authToken.trim();
    if (authToken.length === 0) {
      return err(
        new DaemonError(
          'SYNC_CONFIG_ERROR',
          'Sync Hub session bearer token is required (provide --hub-token-file, MEMORYBOX_HUB_TOKEN_FILE, or MEMORYBOX_HUB_TOKEN)',
        ),
      );
    }

    const pullLimit = Math.min(
      Math.max(1, request.pullLimit ?? SYNC_PULL_DEFAULT_LIMIT),
      SYNC_PULL_MAX_LIMIT,
    );
    const maxPullPages = Math.max(1, request.maxPullPages ?? DEFAULT_MAX_PULL_PAGES);

    let pushedAccepted = 0;
    let pushedAlreadyProcessed = 0;
    let pushedConflicts = 0;
    let pushedFailed = 0;
    let pulledEvents = 0;

    const initialLeaseResult = this.storage.getLeaseState(tenantId);
    if (!initialLeaseResult.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', initialLeaseResult.error.message, {
          cause: initialLeaseResult.error,
        }),
      );
    }
    const initialLease = initialLeaseResult.value;
    const policyVersionSeen = Math.max(1, initialLease?.acl_version ?? 1);

    // 1. Drain sync_outbox -> POST /v1/sync/push
    const pendingResult = this.storage.listPendingOutboxOperations(tenantId);
    if (!pendingResult.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', pendingResult.error.message, {
          cause: pendingResult.error,
        }),
      );
    }

    for (const op of pendingResult.value) {
      const nowIso = this.now().toISOString();
      const envelopeParsed = SyncPushEnvelopeSchema.safeParse({
        operation_id: op.operation_id,
        tenant_id: tenantId,
        device_id: request.deviceId,
        entity_id: op.entity_id,
        expected_version: op.expected_version,
        operation_type: op.operation_type,
        policy_version_seen: policyVersionSeen,
        payload: op.payload,
      });

      if (!envelopeParsed.success) {
        this.storage.updateOutboxStatus(op.operation_id, 'failed_unauthorized', {
          incrementAttempts: true,
          lastError: 'Local outbox entry failed SyncPushEnvelopeSchema validation',
          updatedAt: nowIso,
        });
        pushedFailed += 1;
        continue;
      }

      this.storage.updateOutboxStatus(op.operation_id, 'sending', {
        incrementAttempts: true,
        lastError: null,
        updatedAt: nowIso,
      });

      let response: Response;
      try {
        response = await this.fetchFn(`${hubUrl}/v1/sync/push`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${authToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(envelopeParsed.data),
        });
      } catch (cause) {
        this.storage.updateOutboxStatus(op.operation_id, 'pending', {
          lastError: 'Network error communicating with Sync Hub',
          updatedAt: this.now().toISOString(),
        });
        return err(
          new DaemonError(
            'SYNC_NETWORK_ERROR',
            `Failed to reach Sync Hub during push: ${cause instanceof Error ? cause.message : String(cause)}`,
            { cause },
          ),
        );
      }

      const body = await safeReadJson(response);

      if (response.status === 403) {
        const revokedCode = extractRevokedCode(body);
        if (revokedCode !== null) {
          return this.handleRevocation({
            tenantId,
            userId: request.userId,
            deviceId: request.deviceId,
            revokedCode,
            pushedAccepted,
            pushedAlreadyProcessed,
            pushedConflicts,
            pushedFailed,
            pulledEvents,
          });
        }

        this.storage.updateOutboxStatus(op.operation_id, 'failed_unauthorized', {
          lastError: extractErrorMessage(body, 'Forbidden by Sync Hub policy engine'),
          updatedAt: this.now().toISOString(),
        });
        pushedFailed += 1;
        continue;
      }

      if (response.status === 200) {
        const accepted = SyncPushAcceptedResponseSchema.safeParse(body);
        if (accepted.success) {
          this.storage.updateOutboxStatus(op.operation_id, 'acked', {
            lastError: null,
            updatedAt: this.now().toISOString(),
          });
          pushedAccepted += 1;
          continue;
        }

        const already = SyncPushAlreadyProcessedResponseSchema.safeParse(body);
        if (already.success) {
          this.storage.updateOutboxStatus(op.operation_id, 'acked', {
            lastError: null,
            updatedAt: this.now().toISOString(),
          });
          pushedAlreadyProcessed += 1;
          continue;
        }

        return err(
          new DaemonError(
            'SYNC_PROTOCOL_ERROR',
            'Sync Hub returned 200 for push with an unrecognized response payload',
          ),
        );
      }

      if (response.status === 409) {
        const conflict = SyncPushConflictResponseSchema.safeParse(body);
        const conflictMessage = conflict.success
          ? conflict.data.message
          : extractErrorMessage(body, 'Version conflict detected; entity marked contested');

        this.storage.updateOutboxStatus(op.operation_id, 'failed_conflict', {
          lastError: conflictMessage,
          updatedAt: this.now().toISOString(),
        });
        pushedConflicts += 1;

        if (conflict.success && conflict.data.lifecycle === 'contested') {
          await this.markLocalItemContested(
            tenantId,
            conflict.data.entity_id,
            conflict.data.current_version,
            this.now().toISOString(),
          );
        }
        continue;
      }

      if (response.status >= 500 || response.status === 429) {
        const message = extractErrorMessage(
          body,
          `Sync Hub transient error (HTTP ${response.status})`,
        );
        this.storage.updateOutboxStatus(op.operation_id, 'pending', {
          lastError: message,
          updatedAt: this.now().toISOString(),
        });
        return err(new DaemonError('SYNC_NETWORK_ERROR', message));
      }

      // Other permanent 4xx (e.g., 422 SECRET_DETECTED, 400 INVALID_REQUEST, 404 ENTITY_NOT_FOUND)
      this.storage.updateOutboxStatus(op.operation_id, 'failed_unauthorized', {
        lastError: extractErrorMessage(
          body,
          `Sync Hub rejected operation (HTTP ${response.status})`,
        ),
        updatedAt: this.now().toISOString(),
      });
      pushedFailed += 1;
    }

    // 2. Incremental Pull -> GET /v1/sync/pull + Ed25519 Lease Verification
    let cursor = initialLease !== null && initialLease.revoked === 0 ? initialLease.sync_cursor : 0;
    let aclVersion =
      initialLease !== null && initialLease.revoked === 0 ? initialLease.acl_version : 0;
    let latestLeaseExpiresAt: string | null = null;
    let watermarkUtc: string | null = initialLease?.last_seen_utc ?? null;

    for (let page = 0; page < maxPullPages; page += 1) {
      const searchParams = new URLSearchParams({
        since_seq: String(cursor),
        limit: String(pullLimit),
      });
      if (aclVersion > 0) {
        searchParams.set('acl_version', String(aclVersion));
      }

      let response: Response;
      try {
        response = await this.fetchFn(`${hubUrl}/v1/sync/pull?${searchParams.toString()}`, {
          method: 'GET',
          headers: {
            authorization: `Bearer ${authToken}`,
          },
        });
      } catch (cause) {
        return err(
          new DaemonError(
            'SYNC_NETWORK_ERROR',
            `Failed to reach Sync Hub during pull: ${cause instanceof Error ? cause.message : String(cause)}`,
            { cause },
          ),
        );
      }

      const body = await safeReadJson(response);

      if (response.status === 403) {
        const revokedCode = extractRevokedCode(body);
        if (revokedCode !== null) {
          return this.handleRevocation({
            tenantId,
            userId: request.userId,
            deviceId: request.deviceId,
            revokedCode,
            pushedAccepted,
            pushedAlreadyProcessed,
            pushedConflicts,
            pushedFailed,
            pulledEvents,
          });
        }
        return err(
          new DaemonError(
            'FORBIDDEN',
            extractErrorMessage(body, 'Sync Hub denied pull request (HTTP 403)'),
          ),
        );
      }

      if (response.status === 401) {
        return err(
          new DaemonError(
            'UNAUTHORIZED',
            extractErrorMessage(body, 'Sync Hub rejected session bearer token (HTTP 401)'),
          ),
        );
      }

      if (response.status !== 200) {
        return err(
          new DaemonError(
            response.status >= 500 ? 'SYNC_NETWORK_ERROR' : 'SYNC_PROTOCOL_ERROR',
            extractErrorMessage(body, `Sync Hub pull failed (HTTP ${response.status})`),
          ),
        );
      }

      const parsedPull = SyncPullResponseSchema.safeParse(body);
      if (!parsedPull.success) {
        return err(
          new DaemonError(
            'SYNC_PROTOCOL_ERROR',
            'Sync Hub pull response failed SyncPullResponseSchema validation',
            { details: { issues: parsedPull.error.issues } },
          ),
        );
      }

      const pullData = parsedPull.data;

      // Verify Ed25519 lease signature BEFORE trusting or persisting pulled data!
      const signatureValid = verifyLeaseSignature(pullData.lease, this.hubPublicKey);
      if (
        !signatureValid ||
        pullData.lease.tenant_id !== tenantId ||
        pullData.lease.user_id !== request.userId
      ) {
        return err(
          new DaemonError(
            'SYNC_PROTOCOL_ERROR',
            'Sync Hub returned a lease whose Ed25519 signature or identity failed verification',
          ),
        );
      }

      // Ensure tenant DEK is provisioned in OS KeyStore before encrypting pulled corporate items.
      const dekReady = await this.corporateCache.ensureDek(tenantId);
      if (!dekReady.ok) {
        return err(
          new DaemonError('STORAGE_ERROR', dekReady.error.message, { cause: dekReady.error }),
        );
      }
      dekReady.value.fill(0);

      for (const event of pullData.events) {
        if (event.tenant_id !== tenantId) {
          return err(
            new DaemonError(
              'SYNC_PROTOCOL_ERROR',
              `Refusing cross-tenant event seq=${event.server_seq} from Sync Hub`,
            ),
          );
        }
        const applied = await this.applyPulledEvent(tenantId, event);
        if (!applied.ok) {
          return applied;
        }
        pulledEvents += 1;
      }

      const nowIso = this.now().toISOString();
      watermarkUtc = maxIsoTimestamp(watermarkUtc, nowIso);
      cursor = pullData.next_cursor;
      aclVersion = pullData.acl_version;
      latestLeaseExpiresAt = pullData.lease.expires_at;

      const savedLease = this.storage.upsertLeaseState({
        tenant_id: tenantId,
        user_id: pullData.lease.user_id,
        device_id: pullData.lease.device_id,
        acl_version: pullData.acl_version,
        sync_cursor: cursor,
        lease_issued_at: pullData.lease.issued_at,
        lease_expires_at: pullData.lease.expires_at,
        last_seen_utc: watermarkUtc,
        lease_signature: pullData.lease.signature,
        revoked: 0,
      });
      if (!savedLease.ok) {
        return err(
          new DaemonError('STORAGE_ERROR', savedLease.error.message, { cause: savedLease.error }),
        );
      }

      if (!pullData.has_more || pullData.events.length === 0) {
        break;
      }
    }

    const asOf = this.now().toISOString();
    return ok({
      as_of: asOf,
      status: 'synced',
      tenant_id: tenantId,
      pushed_accepted: pushedAccepted,
      pushed_already_processed: pushedAlreadyProcessed,
      pushed_conflicts: pushedConflicts,
      pushed_failed: pushedFailed,
      pulled_events: pulledEvents,
      next_cursor: cursor,
      acl_version: aclVersion,
      lease_expires_at: latestLeaseExpiresAt,
      purged: false,
      message: `Synced tenant "${tenantId}" (pushed=${pushedAccepted} accepted/${pushedAlreadyProcessed} duplicate/${pushedConflicts} conflict, pulled=${pulledEvents}, cursor=${cursor}, acl_v=${aclVersion})`,
    });
  }

  private async handleRevocation(input: {
    readonly tenantId: string;
    readonly userId: string;
    readonly deviceId: string;
    readonly revokedCode: 'LEASE_REVOKED' | 'UNAUTHORIZED_REVOKED';
    readonly pushedAccepted: number;
    readonly pushedAlreadyProcessed: number;
    readonly pushedConflicts: number;
    readonly pushedFailed: number;
    readonly pulledEvents: number;
  }): Promise<Result<SyncRunOutput, DaemonError>> {
    const nowIso = this.now().toISOString();
    const purged = await purgeTenantCache({
      tenantId: input.tenantId,
      corporateCache: this.corporateCache,
      storage: this.storage,
      userId: input.userId,
      deviceId: input.deviceId,
      now: nowIso,
    });
    if (!purged.ok) {
      return err(new DaemonError('STORAGE_ERROR', purged.error.message, { cause: purged.error }));
    }

    return ok({
      as_of: nowIso,
      status: 'revoked',
      tenant_id: input.tenantId,
      pushed_accepted: input.pushedAccepted,
      pushed_already_processed: input.pushedAlreadyProcessed,
      pushed_conflicts: input.pushedConflicts,
      pushed_failed: input.pushedFailed,
      pulled_events: input.pulledEvents,
      next_cursor: 0,
      acl_version: 0,
      lease_expires_at: null,
      purged: true,
      revoked_code: input.revokedCode,
      message: `Sync Hub returned ${input.revokedCode} for tenant "${input.tenantId}". DEK removed and corporate cache purged; personal vault remains intact.`,
    });
  }

  private async markLocalItemContested(
    tenantId: string,
    entityId: string,
    currentVersion: number,
    updatedAt: string,
  ): Promise<void> {
    const existingResult = this.storage.getById(entityId, {
      scopes: ['project', 'org'],
      tenantId,
      includeInactive: true,
    });
    if (!existingResult.ok || existingResult.value === null) {
      return;
    }

    const updatedItem: MemoryItem = {
      ...existingResult.value,
      lifecycle: 'contested',
      version: Math.max(existingResult.value.version, currentVersion),
      updated_at: updatedAt,
    };

    await this.corporateCache.writeItem(tenantId, updatedItem);
    this.storage.upsertIndexedItem(updatedItem, null);
  }

  private async applyPulledEvent(
    tenantId: string,
    event: SyncPullEvent,
  ): Promise<Result<void, DaemonError>> {
    if (event.operation_type === 'PROPOSE_ITEM') {
      const item = buildItemFromEventPayload(event, event.entity_id, null, event.resulting_version);
      if (item === null) {
        return ok(undefined);
      }
      const written = await this.corporateCache.writeItem(tenantId, item);
      if (!written.ok) {
        return err(
          new DaemonError('STORAGE_ERROR', written.error.message, { cause: written.error }),
        );
      }
      const indexed = this.storage.upsertIndexedItem(item, null);
      if (!indexed.ok) {
        return err(
          new DaemonError('STORAGE_ERROR', indexed.error.message, { cause: indexed.error }),
        );
      }
      return ok(undefined);
    }

    if (event.operation_type === 'SUPERSEDE_ITEM') {
      const replacementId = event.payload['replacement_id'];
      if (typeof replacementId === 'string' && replacementId.length > 0) {
        const replacement = buildItemFromEventPayload(event, replacementId, event.entity_id, 1);
        if (replacement !== null) {
          const written = await this.corporateCache.writeItem(tenantId, replacement);
          if (!written.ok) {
            return err(
              new DaemonError('STORAGE_ERROR', written.error.message, { cause: written.error }),
            );
          }
          const indexed = this.storage.upsertIndexedItem(replacement, null);
          if (!indexed.ok) {
            return err(
              new DaemonError('STORAGE_ERROR', indexed.error.message, { cause: indexed.error }),
            );
          }
        }
      }

      const targetResult = this.storage.getById(event.entity_id, {
        scopes: ['project', 'org'],
        tenantId,
        includeInactive: true,
      });
      if (targetResult.ok && targetResult.value !== null) {
        const bumped: MemoryItem = {
          ...targetResult.value,
          version: Math.max(targetResult.value.version, event.resulting_version),
          updated_at: event.created_at,
        };
        const written = await this.corporateCache.writeItem(tenantId, bumped);
        if (!written.ok) {
          return err(
            new DaemonError('STORAGE_ERROR', written.error.message, { cause: written.error }),
          );
        }
        const indexed = this.storage.upsertIndexedItem(bumped, null);
        if (!indexed.ok) {
          return err(
            new DaemonError('STORAGE_ERROR', indexed.error.message, { cause: indexed.error }),
          );
        }
      }
      return ok(undefined);
    }

    if (event.operation_type === 'CONFLICT_CONTESTED') {
      if (event.payload['target_kind'] !== 'team_notification') {
        await this.markLocalItemContested(
          tenantId,
          event.entity_id,
          event.resulting_version,
          event.created_at,
        );
      }
      return ok(undefined);
    }

    if (event.operation_type === 'SEND_NOTIFY') {
      return this.applySendNotifyEvent(tenantId, event);
    }

    if (event.operation_type === 'ACK_NOTIFY') {
      return this.applyAckNotifyEvent(tenantId, event);
    }

    if (
      event.operation_type === 'APPROVE_ITEM' ||
      event.operation_type === 'RESOLVE_CONTESTED' ||
      event.operation_type === 'REJECT_ITEM'
    ) {
      return this.applyGovernanceEvent(tenantId, event);
    }

    // Forward-compatible handling for future lifecycle events
    const nextLifecycle = LifecycleSchema.safeParse(event.payload['lifecycle']);
    if (nextLifecycle.success) {
      const existingResult = this.storage.getById(event.entity_id, {
        scopes: ['project', 'org'],
        tenantId,
        includeInactive: true,
      });
      if (existingResult.ok && existingResult.value !== null) {
        const updated: MemoryItem = {
          ...existingResult.value,
          lifecycle: nextLifecycle.data,
          version: Math.max(existingResult.value.version, event.resulting_version),
          updated_at: event.created_at,
        };
        const written = await this.corporateCache.writeItem(tenantId, updated);
        if (!written.ok) {
          return err(
            new DaemonError('STORAGE_ERROR', written.error.message, { cause: written.error }),
          );
        }
        const indexed = this.storage.upsertIndexedItem(updated, null);
        if (!indexed.ok) {
          return err(
            new DaemonError('STORAGE_ERROR', indexed.error.message, { cause: indexed.error }),
          );
        }
      }
    }

    return ok(undefined);
  }

  private async applyGovernanceEvent(
    tenantId: string,
    event: SyncPullEvent,
  ): Promise<Result<void, DaemonError>> {
    const targetLifecycle = event.operation_type === 'REJECT_ITEM' ? 'rejected' : 'active';
    const replacesId =
      typeof event.payload['replaces_id'] === 'string' && event.payload['replaces_id'].length > 0
        ? event.payload['replaces_id']
        : null;

    const existingResult = this.storage.getById(event.entity_id, {
      scopes: ['project', 'org'],
      tenantId,
      includeInactive: true,
    });
    const existing = existingResult.ok ? existingResult.value : null;

    let nextItem: MemoryItem | null = null;
    if (existing !== null) {
      const nextTitle =
        typeof event.payload['title'] === 'string' && event.payload['title'].trim().length > 0
          ? event.payload['title'].trim()
          : existing.title;
      const nextSummary =
        typeof event.payload['summary'] === 'string' && event.payload['summary'].trim().length > 0
          ? event.payload['summary'].trim()
          : existing.summary;
      const nextBodyMd =
        typeof event.payload['body_md'] === 'string' && event.payload['body_md'].length > 0
          ? event.payload['body_md']
          : existing.body_md;
      const nextRelatedPaths = Array.isArray(event.payload['related_paths'])
        ? parseRelatedPaths(event.payload['related_paths'])
        : existing.related_paths;
      const nextValidTo =
        event.payload['valid_to'] === null
          ? null
          : typeof event.payload['valid_to'] === 'string'
            ? event.payload['valid_to']
            : existing.valid_to;
      const nextCommitSha =
        event.payload['commit_sha'] === null
          ? null
          : typeof event.payload['commit_sha'] === 'string'
            ? event.payload['commit_sha']
            : existing.commit_sha;
      const nextContentHash =
        typeof event.payload['content_hash'] === 'string' &&
        event.payload['content_hash'].startsWith('sha256:')
          ? event.payload['content_hash']
          : computeMemoryContentHash({
              title: nextTitle,
              summary: nextSummary,
              body_md: nextBodyMd,
            });

      const merged: MemoryItem = {
        ...existing,
        lifecycle: targetLifecycle,
        title: nextTitle,
        summary: nextSummary,
        body_md: nextBodyMd,
        related_paths: nextRelatedPaths,
        valid_to: nextValidTo,
        commit_sha: nextCommitSha,
        replaces_id: replacesId ?? existing.replaces_id,
        version: Math.max(existing.version, event.resulting_version),
        content_hash: nextContentHash,
        updated_at: event.created_at,
      };
      const validated = MemoryItemSchema.safeParse(merged);
      nextItem = validated.success ? validated.data : null;
    } else {
      const rebuilt = buildItemFromEventPayload(
        {
          ...event,
          payload: {
            ...event.payload,
            lifecycle: targetLifecycle,
          },
        },
        event.entity_id,
        replacesId,
        event.resulting_version,
      );
      nextItem = rebuilt;
    }

    if (nextItem !== null) {
      const written = await this.corporateCache.writeItem(tenantId, nextItem);
      if (!written.ok) {
        return err(
          new DaemonError('STORAGE_ERROR', written.error.message, { cause: written.error }),
        );
      }
      const indexed = this.storage.upsertIndexedItem(nextItem, null);
      if (!indexed.ok) {
        return err(
          new DaemonError('STORAGE_ERROR', indexed.error.message, { cause: indexed.error }),
        );
      }
    }

    // If this approval/resolution superseded a prior item, mark it superseded locally too.
    const supersededRaw = event.payload['superseded_item'];
    if (
      supersededRaw !== null &&
      typeof supersededRaw === 'object' &&
      !Array.isArray(supersededRaw)
    ) {
      const supRec = supersededRaw as Record<string, unknown>;
      const supId = typeof supRec['id'] === 'string' ? supRec['id'] : null;
      if (supId !== null && supId.length > 0) {
        const supExisting = this.storage.getById(supId, {
          scopes: ['project', 'org'],
          tenantId,
          includeInactive: true,
        });
        if (supExisting.ok && supExisting.value !== null) {
          const supVersion =
            typeof supRec['version'] === 'number' && Number.isInteger(supRec['version'])
              ? Math.max(supExisting.value.version, supRec['version'])
              : supExisting.value.version + 1;
          const supValidTo =
            typeof supRec['valid_to'] === 'string' ? supRec['valid_to'] : event.created_at;
          const updatedTarget: MemoryItem = {
            ...supExisting.value,
            lifecycle: 'superseded',
            valid_to: supValidTo,
            version: supVersion,
            updated_at: event.created_at,
          };
          const writtenTarget = await this.corporateCache.writeItem(tenantId, updatedTarget);
          if (!writtenTarget.ok) {
            return err(
              new DaemonError('STORAGE_ERROR', writtenTarget.error.message, {
                cause: writtenTarget.error,
              }),
            );
          }
          const indexedTarget = this.storage.upsertIndexedItem(updatedTarget, null);
          if (!indexedTarget.ok) {
            return err(
              new DaemonError('STORAGE_ERROR', indexedTarget.error.message, {
                cause: indexedTarget.error,
              }),
            );
          }
        }
      }
    }

    return ok(undefined);
  }

  private async applySendNotifyEvent(
    tenantId: string,
    event: SyncPullEvent,
  ): Promise<Result<void, DaemonError>> {
    const payload = event.payload;
    const fromPrincipalId =
      typeof payload['from_principal_id'] === 'string' &&
      payload['from_principal_id'].trim().length > 0
        ? payload['from_principal_id'].trim()
        : event.actor_id;
    const toPrincipalId =
      typeof payload['to_principal_id'] === 'string' ? payload['to_principal_id'].trim() : '';
    const rawSummary = typeof payload['summary'] === 'string' ? payload['summary'] : '';
    const expiresAt = typeof payload['expires_at'] === 'string' ? payload['expires_at'] : '';
    const createdAt =
      typeof payload['created_at'] === 'string' ? payload['created_at'] : event.created_at;
    const projectId =
      typeof payload['project_id'] === 'string' && payload['project_id'].trim().length > 0
        ? payload['project_id'].trim()
        : event.project_id;
    const refMemoryId =
      typeof payload['ref_memory_id'] === 'string' && payload['ref_memory_id'].trim().length > 0
        ? payload['ref_memory_id'].trim()
        : null;
    const urgent = payload['urgent'] === true;
    const senderSignature =
      typeof payload['sender_signature'] === 'string' &&
      payload['sender_signature'].trim().length > 0
        ? payload['sender_signature'].trim()
        : null;

    const sanitized = sanitizeNotificationSummary(rawSummary);
    if (!sanitized.ok || toPrincipalId.length === 0 || expiresAt.length === 0) {
      return err(
        new DaemonError(
          'SYNC_PROTOCOL_ERROR',
          `Pulled SEND_NOTIFY event seq=${event.server_seq} failed sanitization or schema check`,
        ),
      );
    }

    if (this.hubPublicKey !== null) {
      const signatureValid =
        senderSignature !== null &&
        verifyNotificationSignature(
          {
            id: event.entity_id,
            tenant_id: tenantId,
            project_id: projectId,
            from_principal_id: fromPrincipalId,
            to_principal_id: toPrincipalId,
            summary: sanitized.value,
            ref_memory_id: refMemoryId,
            urgent,
            created_at: createdAt,
            expires_at: expiresAt,
          },
          senderSignature,
          this.hubPublicKey,
        );
      if (!signatureValid) {
        return err(
          new DaemonError(
            'SYNC_PROTOCOL_ERROR',
            `Pulled SEND_NOTIFY event seq=${event.server_seq} failed Ed25519 sender signature verification`,
          ),
        );
      }
    }

    const candidate: TeamNotificationRecord = {
      id: event.entity_id,
      tenant_id: tenantId,
      project_id: projectId,
      from_principal_id: fromPrincipalId,
      to_principal_id: toPrincipalId,
      summary: sanitized.value,
      ref_memory_id: refMemoryId,
      urgent,
      acked_at: null,
      expires_at: expiresAt,
      created_at: createdAt,
      sender_signature: senderSignature,
    };

    const validated = TeamNotificationRecordSchema.safeParse(candidate);
    if (!validated.success) {
      return err(
        new DaemonError(
          'SYNC_PROTOCOL_ERROR',
          `Pulled SEND_NOTIFY event seq=${event.server_seq} failed TeamNotificationRecordSchema validation`,
        ),
      );
    }

    const written = await this.corporateCache.writeNotificationBlob(tenantId, event.entity_id, {
      ...validated.data,
      operation_type: 'SEND_NOTIFY',
    });
    if (!written.ok) {
      return err(new DaemonError('STORAGE_ERROR', written.error.message, { cause: written.error }));
    }

    const upserted = this.storage.upsertTeamNotification(validated.data);
    if (!upserted.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', upserted.error.message, { cause: upserted.error }),
      );
    }

    return ok(undefined);
  }

  private async applyAckNotifyEvent(
    tenantId: string,
    event: SyncPullEvent,
  ): Promise<Result<void, DaemonError>> {
    const ackedAt =
      typeof event.payload['acked_at'] === 'string' ? event.payload['acked_at'] : event.created_at;

    const existing = this.storage.getTeamNotificationById(tenantId, event.entity_id);
    if (existing.ok && existing.value !== null) {
      const updatedRecord: TeamNotificationRecord = {
        ...existing.value,
        acked_at: existing.value.acked_at ?? ackedAt,
      };
      const written = await this.corporateCache.writeNotificationBlob(tenantId, event.entity_id, {
        ...updatedRecord,
        operation_type: 'ACK_NOTIFY',
      });
      if (!written.ok) {
        return err(
          new DaemonError('STORAGE_ERROR', written.error.message, { cause: written.error }),
        );
      }
    } else {
      const written = await this.corporateCache.writeNotificationBlob(tenantId, event.entity_id, {
        ...event.payload,
        acked_at: ackedAt,
        operation_type: 'ACK_NOTIFY',
        created_at: event.created_at,
      });
      if (!written.ok) {
        return err(
          new DaemonError('STORAGE_ERROR', written.error.message, { cause: written.error }),
        );
      }
    }

    const acked = this.storage.markTeamNotificationAcked(tenantId, event.entity_id, ackedAt);
    if (!acked.ok) {
      return err(new DaemonError('STORAGE_ERROR', acked.error.message, { cause: acked.error }));
    }

    return ok(undefined);
  }
}
