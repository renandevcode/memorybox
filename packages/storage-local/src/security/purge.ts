import { err, ok, type Result } from '@memorybox/core';
import type { StorageError } from '../errors.js';
import type { LocalStorage } from '../local-storage.js';
import type { CorporateCache } from './corporate-cache.js';
import { validateTenantId } from './dek-keystore.js';

export interface PurgeTenantCacheOptions {
  readonly tenantId: string;
  readonly corporateCache: CorporateCache;
  readonly storage: LocalStorage;
  readonly userId?: string;
  readonly deviceId?: string;
  readonly now?: string;
}

export interface PurgeTenantCacheReport {
  readonly tenantId: string;
  readonly dekDeleted: boolean;
  readonly cacheDirRemoved: boolean;
  readonly deletedItems: number;
  readonly deletedAuditEvents: number;
  readonly deletedOutboxOps: number;
  readonly deletedNotifications: number;
  readonly leaseMarkedRevoked: boolean;
}

/**
 * Crypto-shredding purge for a single corporate tenant:
 * 1. Immediately deletes the tenant DEK from the OS KeyStore;
 * 2. Recursively removes `~/.memorybox/cache/<tenant_id>/`;
 * 3. Deletes corporate SQLite projections (`memory_items` + FTS5 triggers + `memory_review_audit` + `sync_outbox`)
 *    and sets `revoked = 1` in `lease_state`;
 * 4. Preserves 100% of the personal vault (`~/.memorybox/personal/` and `scope = 'personal'` rows).
 *
 * Always attempts all three purge layers even if an earlier layer fails so corporate data
 * is never left readable on disk after revocation.
 */
export async function purgeTenantCache(
  options: PurgeTenantCacheOptions,
): Promise<Result<PurgeTenantCacheReport, StorageError>> {
  const validTenant = validateTenantId(options.tenantId);
  if (!validTenant.ok) {
    return validTenant;
  }

  const tenantId = validTenant.value;
  let firstError: StorageError | null = null;

  let dekDeleted = false;
  const dekResult = await options.corporateCache.keyStore.deleteDek(tenantId);
  if (dekResult.ok) {
    dekDeleted = dekResult.value;
  } else {
    firstError = dekResult.error;
  }

  let cacheDirRemoved = false;
  const dirResult = await options.corporateCache.destroyTenantFiles(tenantId);
  if (dirResult.ok) {
    cacheDirRemoved = true;
  } else if (firstError === null) {
    firstError = dirResult.error;
  }

  const dbResult = options.storage.purgeTenantRecords(tenantId, {
    userId: options.userId,
    deviceId: options.deviceId,
    now: options.now,
  });
  if (!dbResult.ok) {
    if (firstError === null) {
      firstError = dbResult.error;
    }
    return err(firstError);
  }

  if (firstError !== null) {
    return err(firstError);
  }

  return ok({
    tenantId,
    dekDeleted,
    cacheDirRemoved,
    deletedItems: dbResult.value.deletedItems,
    deletedAuditEvents: dbResult.value.deletedAuditEvents,
    deletedOutboxOps: dbResult.value.deletedOutboxOps,
    deletedNotifications: dbResult.value.deletedNotifications,
    leaseMarkedRevoked: dbResult.value.leaseMarkedRevoked,
  });
}
