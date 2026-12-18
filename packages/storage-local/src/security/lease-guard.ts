import type { KeyObject } from 'node:crypto';
import {
  parseEd25519PublicKey,
  verifyLeaseSignature,
  type LeaseHealthState,
  type LeaseStatusSummary,
  type Result,
} from '@memorybox/core';
import type { StorageError } from '../errors.js';

/** DATA_AND_SYNC_SPEC.md §5: clock rollback tolerance = 5 minutes. */
export const CLOCK_ROLLBACK_TOLERANCE_MS = 5 * 60 * 1000;

/** Warn threshold in `mb doctor` when an active lease has < 24 hours remaining. */
export const LEASE_EXPIRING_SOON_MS = 24 * 60 * 60 * 1000;

export type LeaseBlockedReason =
  'lease_expired' | 'lease_revoked' | 'clock_rollback' | 'lease_invalid';

export interface LeaseStateRecord {
  readonly tenant_id: string;
  readonly user_id: string;
  readonly device_id: string;
  readonly acl_version: number;
  readonly sync_cursor: number;
  readonly lease_issued_at: string;
  readonly lease_expires_at: string;
  readonly last_seen_utc: string;
  readonly lease_signature: string;
  readonly revoked: number;
}

export type LeaseDecision =
  | {
      readonly allowed: true;
      readonly state: LeaseStateRecord;
      readonly remainingMs: number;
    }
  | {
      readonly allowed: false;
      readonly reason: LeaseBlockedReason;
      readonly message: string;
      readonly state: LeaseStateRecord | null;
    };

export interface EvaluateLeaseOptions {
  readonly hubPublicKey: string | KeyObject | null | undefined;
  readonly expectedTenantId?: string;
  readonly expectedUserId?: string;
  readonly now?: Date;
}

export interface LeaseStateRepository {
  getLeaseState(tenantId: string): Result<LeaseStateRecord | null, StorageError>;
  listLeaseStates(): Result<LeaseStateRecord[], StorageError>;
  updateLeaseLastSeenUtc(tenantId: string, lastSeenUtc: string): Result<void, StorageError>;
}

function tryParsePublicKey(input: string | KeyObject | null | undefined): KeyObject | null {
  if (input === null || input === undefined) {
    return null;
  }
  try {
    return parseEd25519PublicKey(input);
  } catch {
    return null;
  }
}

/**
 * Pure offline lease verifier implementing DATA_AND_SYNC_SPEC.md §5:
 * 1. Check `revoked === 0` (revoked always fails closed as `lease_revoked`).
 * 2. Verify Ed25519 signature against the Hub's pinned public key (and tenant/user identity).
 * 3. Check anti-clock-rollback: `now_utc >= last_seen_utc - 5 minutes`.
 * 4. Check expiration: `now_utc <= lease_expires_at`.
 */
export function evaluateLeaseState(
  record: LeaseStateRecord | null,
  options: EvaluateLeaseOptions,
): LeaseDecision {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();

  if (record === null) {
    return {
      allowed: false,
      reason: 'lease_invalid',
      message:
        'No corporate lease found for this tenant. Run "mb sync" to fetch a valid 7-day lease.',
      state: null,
    };
  }

  // Revocation is sticky and always reported explicitly even if key material was purged.
  if (record.revoked !== 0) {
    return {
      allowed: false,
      reason: 'lease_revoked',
      message:
        'Corporate access was revoked by the Sync Hub (corporate cache purged). Run "mb sync" after access is restored.',
      state: record,
    };
  }

  if (options.expectedTenantId !== undefined && record.tenant_id !== options.expectedTenantId) {
    return {
      allowed: false,
      reason: 'lease_invalid',
      message:
        'Corporate lease tenant_id does not match the active session. Run "mb sync" to refresh.',
      state: record,
    };
  }

  if (options.expectedUserId !== undefined && record.user_id !== options.expectedUserId) {
    return {
      allowed: false,
      reason: 'lease_invalid',
      message:
        'Corporate lease user_id does not match the active session. Run "mb sync" to refresh.',
      state: record,
    };
  }

  const publicKey = tryParsePublicKey(options.hubPublicKey);
  if (publicKey === null) {
    return {
      allowed: false,
      reason: 'lease_invalid',
      message:
        'Sync Hub Ed25519 public key is not configured or invalid; corporate cache blocked fail-closed. Configure the pinned Hub public key and run "mb sync".',
      state: record,
    };
  }

  const signatureValid = verifyLeaseSignature(
    {
      tenant_id: record.tenant_id,
      user_id: record.user_id,
      device_id: record.device_id,
      acl_version: record.acl_version,
      issued_at: record.lease_issued_at,
      expires_at: record.lease_expires_at,
      signature: record.lease_signature,
    },
    publicKey,
  );
  if (!signatureValid) {
    return {
      allowed: false,
      reason: 'lease_invalid',
      message:
        'Corporate lease Ed25519 signature verification failed. Run "mb sync" to obtain a valid lease.',
      state: record,
    };
  }

  const lastSeenMs = Date.parse(record.last_seen_utc);
  const expiresAtMs = Date.parse(record.lease_expires_at);
  if (Number.isNaN(lastSeenMs) || Number.isNaN(expiresAtMs)) {
    return {
      allowed: false,
      reason: 'lease_invalid',
      message: 'Corporate lease timestamps are corrupted. Run "mb sync" to renew.',
      state: record,
    };
  }

  // Step 3: Anti-clock-rollback guard (`now_utc >= last_seen_utc - 5 minutes`)
  if (nowMs < lastSeenMs - CLOCK_ROLLBACK_TOLERANCE_MS) {
    return {
      allowed: false,
      reason: 'clock_rollback',
      message:
        'System clock rollback detected (clock is more than 5 minutes behind last seen UTC). Restore system time and run "mb sync".',
      state: record,
    };
  }

  // Step 4: 7-day lease expiration guard (`now_utc <= lease_expires_at`)
  if (nowMs > expiresAtMs) {
    return {
      allowed: false,
      reason: 'lease_expired',
      message:
        'Corporate 7-day offline lease has expired. Run "mb sync" to renew corporate cache access.',
      state: record,
    };
  }

  return {
    allowed: true,
    state: record,
    remainingMs: Math.max(0, expiresAtMs - nowMs),
  };
}

export function summarizeLeaseState(
  record: LeaseStateRecord,
  options: {
    readonly hubPublicKey: string | KeyObject | null | undefined;
    readonly now?: Date;
  },
): LeaseStatusSummary {
  const decision = evaluateLeaseState(record, {
    hubPublicKey: options.hubPublicKey,
    now: options.now,
  });

  if (decision.allowed) {
    const state: LeaseHealthState =
      decision.remainingMs < LEASE_EXPIRING_SOON_MS ? 'expiring_soon' : 'active';
    const remainingDays = (decision.remainingMs / (24 * 60 * 60 * 1000)).toFixed(1);
    const remainingHours = Math.max(1, Math.floor(decision.remainingMs / (60 * 60 * 1000)));
    const message =
      state === 'expiring_soon'
        ? `Active but expiring soon (${remainingHours}h remaining, expires ${record.lease_expires_at}); run "mb sync"`
        : `Active (${remainingDays} day(s) remaining, expires ${record.lease_expires_at}, acl_v=${record.acl_version}, cursor=${record.sync_cursor})`;

    return {
      tenant_id: record.tenant_id,
      user_id: record.user_id,
      device_id: record.device_id,
      state,
      acl_version: record.acl_version,
      sync_cursor: record.sync_cursor,
      lease_issued_at: record.lease_issued_at,
      lease_expires_at: record.lease_expires_at,
      last_seen_utc: record.last_seen_utc,
      remaining_ms: Math.floor(decision.remainingMs),
      revoked: false,
      message,
    };
  }

  return {
    tenant_id: record.tenant_id,
    user_id: record.user_id,
    device_id: record.device_id,
    state: decision.reason,
    acl_version: record.acl_version,
    sync_cursor: record.sync_cursor,
    lease_issued_at: record.lease_issued_at,
    lease_expires_at: record.lease_expires_at,
    last_seen_utc: record.last_seen_utc,
    remaining_ms: null,
    revoked: record.revoked !== 0,
    message: decision.message,
  };
}

export interface LeaseGuardOptions {
  readonly repository: LeaseStateRepository;
  readonly hubPublicKey?: string | KeyObject | null;
  readonly now?: () => Date;
}

export interface CheckCorporateAccessInput {
  readonly tenantId: string;
  readonly userId?: string;
  readonly now?: Date;
}

/**
 * Runtime offline lease gate enforcing DATA_AND_SYNC_SPEC.md §5 and monotonically
 * advancing `last_seen_utc = max(last_seen_utc, now_utc)` on every authorized access.
 */
export class LeaseGuard {
  private readonly repository: LeaseStateRepository;
  private readonly hubPublicKey: KeyObject | null;
  private readonly now: () => Date;

  public constructor(options: LeaseGuardOptions) {
    this.repository = options.repository;
    this.hubPublicKey = tryParsePublicKey(options.hubPublicKey);
    this.now = options.now ?? (() => new Date());
  }

  public hasPinnedPublicKey(): boolean {
    return this.hubPublicKey !== null;
  }

  public checkCorporateAccess(input: CheckCorporateAccessInput): LeaseDecision {
    const loaded = this.repository.getLeaseState(input.tenantId);
    if (!loaded.ok) {
      return {
        allowed: false,
        reason: 'lease_invalid',
        message: `Failed to read corporate lease state (${loaded.error.message}). Run "mb sync".`,
        state: null,
      };
    }

    const now = input.now ?? this.now();
    const decision = evaluateLeaseState(loaded.value, {
      hubPublicKey: this.hubPublicKey,
      expectedTenantId: input.tenantId,
      expectedUserId: input.userId,
      now,
    });

    if (!decision.allowed) {
      return decision;
    }

    // Step 5: Monotonic update `last_seen_utc = max(last_seen_utc, now_utc)`
    const nowIso = now.toISOString();
    const lastSeenMs = Date.parse(decision.state.last_seen_utc);
    if (Number.isNaN(lastSeenMs) || now.getTime() > lastSeenMs) {
      const updated = this.repository.updateLeaseLastSeenUtc(input.tenantId, nowIso);
      if (!updated.ok) {
        return {
          allowed: false,
          reason: 'lease_invalid',
          message: `Failed to update monotonic lease watermark (${updated.error.message}).`,
          state: decision.state,
        };
      }
      return {
        allowed: true,
        state: {
          ...decision.state,
          last_seen_utc: nowIso,
        },
        remainingMs: decision.remainingMs,
      };
    }

    return decision;
  }

  public inspectAllLeases(now?: Date): LeaseStatusSummary[] {
    const listed = this.repository.listLeaseStates();
    if (!listed.ok) {
      return [];
    }
    const effectiveNow = now ?? this.now();
    return listed.value.map((record) =>
      summarizeLeaseState(record, {
        hubPublicKey: this.hubPublicKey,
        now: effectiveNow,
      }),
    );
  }
}
