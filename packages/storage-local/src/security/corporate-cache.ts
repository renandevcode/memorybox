import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { MemoryItemSchema, err, ok, type MemoryItem, type Result } from '@memorybox/core';
import { StorageError } from '../errors.js';
import {
  DEK_BYTE_LENGTH,
  validateDekBuffer,
  validateTenantId,
  type DekKeyStore,
} from './dek-keystore.js';

export const CORPORATE_CACHE_ENVELOPE_VERSION = 1;
export const CORPORATE_CACHE_ALGORITHM = 'aes-256-gcm';
export const CORPORATE_CACHE_IV_BYTES = 12;
export const CORPORATE_CACHE_AUTH_TAG_BYTES = 16;
export const CORPORATE_CACHE_AAD_DOMAIN = 'memorybox-cache-v1';

const SAFE_ENTITY_ID_REGEX = /^[A-Za-z0-9._-]{1,128}$/;

export type CorporateBlobKind = 'item' | 'notification';

export interface CorporateBlobAad {
  readonly tenantId: string;
  readonly entityId: string;
  readonly kind?: CorporateBlobKind;
}

export interface EncryptedCacheEnvelope {
  readonly v: 1;
  readonly alg: 'aes-256-gcm';
  readonly iv: string;
  readonly tag: string;
  readonly ct: string;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

function validateEntityId(entityId: string): Result<string, StorageError> {
  if (
    typeof entityId !== 'string' ||
    entityId === '.' ||
    entityId === '..' ||
    !SAFE_ENTITY_ID_REGEX.test(entityId)
  ) {
    return err(
      new StorageError(
        'PATH_TRAVERSAL',
        'Entity identifier must match [A-Za-z0-9._-]{1,128} and cannot be "." or ".."',
      ),
    );
  }
  return ok(entityId);
}

export function generateDek(): Buffer {
  return randomBytes(DEK_BYTE_LENGTH);
}

export function buildCorporateCacheAad(aad: CorporateBlobAad): Result<Buffer, StorageError> {
  const validTenant = validateTenantId(aad.tenantId);
  if (!validTenant.ok) {
    return validTenant;
  }
  const validEntity = validateEntityId(aad.entityId);
  if (!validEntity.ok) {
    return validEntity;
  }
  const kind: CorporateBlobKind = aad.kind ?? 'item';
  return ok(
    Buffer.from(
      `${CORPORATE_CACHE_AAD_DOMAIN}\n${kind}\n${validTenant.value}\n${validEntity.value}`,
      'utf8',
    ),
  );
}

export function encryptCorporateBlob(
  plaintext: Buffer,
  dek: Buffer,
  aad: CorporateBlobAad,
): Result<EncryptedCacheEnvelope, StorageError> {
  const validDek = validateDekBuffer(dek);
  if (!validDek.ok) {
    return validDek;
  }
  const aadResult = buildCorporateCacheAad(aad);
  if (!aadResult.ok) {
    return aadResult;
  }

  try {
    const iv = randomBytes(CORPORATE_CACHE_IV_BYTES);
    const cipher = createCipheriv(CORPORATE_CACHE_ALGORITHM, validDek.value, iv, {
      authTagLength: CORPORATE_CACHE_AUTH_TAG_BYTES,
    });
    cipher.setAAD(aadResult.value);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();

    return ok({
      v: CORPORATE_CACHE_ENVELOPE_VERSION,
      alg: CORPORATE_CACHE_ALGORITHM,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ct: encrypted.toString('base64'),
    });
  } catch (cause) {
    return err(new StorageError('ENCRYPTION_FAILED', 'AES-256-GCM encryption failed', { cause }));
  }
}

function isEncryptedEnvelopeCandidate(value: unknown): value is EncryptedCacheEnvelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return (
    rec['v'] === CORPORATE_CACHE_ENVELOPE_VERSION &&
    rec['alg'] === CORPORATE_CACHE_ALGORITHM &&
    typeof rec['iv'] === 'string' &&
    typeof rec['tag'] === 'string' &&
    typeof rec['ct'] === 'string'
  );
}

export function decryptCorporateBlob(
  envelope: unknown,
  dek: Buffer,
  aad: CorporateBlobAad,
): Result<Buffer, StorageError> {
  const validDek = validateDekBuffer(dek);
  if (!validDek.ok) {
    return validDek;
  }
  const aadResult = buildCorporateCacheAad(aad);
  if (!aadResult.ok) {
    return aadResult;
  }

  if (!isEncryptedEnvelopeCandidate(envelope)) {
    return err(
      new StorageError(
        'DECRYPTION_FAILED',
        'Encrypted corporate cache envelope is malformed or uses unsupported version/algorithm',
      ),
    );
  }

  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const ciphertext = Buffer.from(envelope.ct, 'base64');

  if (iv.length !== CORPORATE_CACHE_IV_BYTES) {
    return err(
      new StorageError(
        'DECRYPTION_FAILED',
        `Invalid IV length in encrypted cache envelope (expected ${CORPORATE_CACHE_IV_BYTES} bytes)`,
      ),
    );
  }
  if (tag.length !== CORPORATE_CACHE_AUTH_TAG_BYTES) {
    return err(
      new StorageError(
        'DECRYPTION_FAILED',
        `Invalid auth tag length in encrypted cache envelope (expected ${CORPORATE_CACHE_AUTH_TAG_BYTES} bytes)`,
      ),
    );
  }

  try {
    const decipher = createDecipheriv(CORPORATE_CACHE_ALGORITHM, validDek.value, iv, {
      authTagLength: CORPORATE_CACHE_AUTH_TAG_BYTES,
    });
    decipher.setAAD(aadResult.value);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return ok(decrypted);
  } catch (cause) {
    return err(
      new StorageError(
        'DECRYPTION_FAILED',
        'Failed to authenticate or decrypt corporate cache blob (tampered data, wrong DEK, or AAD mismatch)',
        { cause },
      ),
    );
  }
}

export interface CorporateCacheOptions {
  readonly cacheRootDir: string;
  readonly keyStore: DekKeyStore;
}

/**
 * Manages the per-tenant AES-256-GCM encrypted corporate cache at
 * `~/.memorybox/cache/<tenant_id>/items/<entity_id>.enc` with 0700/0600 permissions
 * and atomic write (`tmp` + `fsync` + `rename`).
 */
export class CorporateCache {
  public readonly cacheRootDir: string;
  public readonly keyStore: DekKeyStore;

  public constructor(options: CorporateCacheOptions) {
    this.cacheRootDir = path.resolve(options.cacheRootDir);
    this.keyStore = options.keyStore;
  }

  public getTenantDir(tenantId: string): Result<string, StorageError> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }
    const resolved = path.resolve(this.cacheRootDir, validTenant.value);
    const rel = path.relative(this.cacheRootDir, resolved);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
      return err(new StorageError('PATH_TRAVERSAL', 'Tenant cache path escapes cache root'));
    }
    return ok(resolved);
  }

  public getEntityFilePath(
    tenantId: string,
    entityId: string,
    kind: CorporateBlobKind = 'item',
  ): Result<string, StorageError> {
    const tenantDir = this.getTenantDir(tenantId);
    if (!tenantDir.ok) {
      return tenantDir;
    }
    const validEntity = validateEntityId(entityId);
    if (!validEntity.ok) {
      return validEntity;
    }
    const subdir = kind === 'item' ? 'items' : 'notifications';
    const targetPath = path.resolve(tenantDir.value, subdir, `${validEntity.value}.enc`);
    const rel = path.relative(tenantDir.value, targetPath);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
      return err(new StorageError('PATH_TRAVERSAL', 'Entity cache path escapes tenant cache dir'));
    }
    return ok(targetPath);
  }

  public async ensureDek(tenantId: string): Promise<Result<Buffer, StorageError>> {
    const existing = await this.keyStore.getDek(tenantId);
    if (!existing.ok) {
      return existing;
    }
    if (existing.value !== null) {
      return ok(existing.value);
    }

    const dek = generateDek();
    const stored = await this.keyStore.setDek(tenantId, dek);
    if (!stored.ok) {
      dek.fill(0);
      return stored;
    }
    return ok(dek);
  }

  public async writeItem(
    tenantId: string,
    item: MemoryItem,
  ): Promise<Result<string, StorageError>> {
    if (item.scope === 'personal' || item.tenant_id !== tenantId) {
      return err(
        new StorageError(
          'SCOPE_VIOLATION',
          'CorporateCache only stores corporate items (scope project/org) matching tenant_id',
          { details: { id: item.id, scope: item.scope, itemTenantId: item.tenant_id, tenantId } },
        ),
      );
    }

    const validated = MemoryItemSchema.safeParse(item);
    if (!validated.success) {
      return err(
        new StorageError('STORAGE_IO_ERROR', 'Refusing to encrypt invalid corporate MemoryItem', {
          details: { issues: validated.error.issues },
        }),
      );
    }

    const dekResult = await this.ensureDek(tenantId);
    if (!dekResult.ok) {
      return dekResult;
    }

    const dek = dekResult.value;
    try {
      const plaintext = Buffer.from(JSON.stringify(validated.data), 'utf8');
      const encrypted = encryptCorporateBlob(plaintext, dek, {
        tenantId,
        entityId: validated.data.id,
        kind: 'item',
      });
      if (!encrypted.ok) {
        return encrypted;
      }

      return await this.writeEncryptedEnvelope(
        tenantId,
        validated.data.id,
        'item',
        encrypted.value,
      );
    } finally {
      dek.fill(0);
    }
  }

  public async readItem(
    tenantId: string,
    entityId: string,
  ): Promise<Result<MemoryItem | null, StorageError>> {
    const filePathResult = this.getEntityFilePath(tenantId, entityId, 'item');
    if (!filePathResult.ok) {
      return filePathResult;
    }

    let raw: string;
    try {
      raw = await fs.readFile(filePathResult.value, 'utf8');
    } catch (cause) {
      if (isErrnoException(cause) && cause.code === 'ENOENT') {
        return ok(null);
      }
      return err(
        new StorageError(
          'STORAGE_IO_ERROR',
          `Failed to read encrypted cache file for "${entityId}"`,
          {
            cause,
          },
        ),
      );
    }

    const dekResult = await this.keyStore.getDek(tenantId);
    if (!dekResult.ok) {
      return dekResult;
    }
    if (dekResult.value === null) {
      return err(
        new StorageError(
          'DEK_MISSING',
          `DEK for tenant "${tenantId}" is missing from the OS KeyStore; run "mb sync" to re-sync corporate cache`,
        ),
      );
    }

    const dek = dekResult.value;
    try {
      let envelope: unknown;
      try {
        envelope = JSON.parse(raw) as unknown;
      } catch (cause) {
        return err(
          new StorageError('DECRYPTION_FAILED', 'Encrypted cache file contains invalid JSON', {
            cause,
          }),
        );
      }

      const decrypted = decryptCorporateBlob(envelope, dek, {
        tenantId,
        entityId,
        kind: 'item',
      });
      if (!decrypted.ok) {
        return decrypted;
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(decrypted.value.toString('utf8')) as unknown;
      } catch (cause) {
        return err(
          new StorageError('DECRYPTION_FAILED', 'Decrypted corporate item is not valid JSON', {
            cause,
          }),
        );
      }

      const validated = MemoryItemSchema.safeParse(parsedJson);
      if (!validated.success) {
        return err(
          new StorageError(
            'DECRYPTION_FAILED',
            `Decrypted corporate item "${entityId}" failed MemoryItemSchema validation`,
            { details: { issues: validated.error.issues } },
          ),
        );
      }

      if (validated.data.tenant_id !== tenantId || validated.data.id !== entityId) {
        return err(
          new StorageError(
            'DECRYPTION_FAILED',
            'Decrypted corporate item metadata does not match requested tenant_id/entity_id',
          ),
        );
      }

      return ok(validated.data);
    } finally {
      dek.fill(0);
    }
  }

  public async writeNotificationBlob(
    tenantId: string,
    notificationId: string,
    payload: Record<string, unknown>,
  ): Promise<Result<string, StorageError>> {
    const dekResult = await this.ensureDek(tenantId);
    if (!dekResult.ok) {
      return dekResult;
    }

    const dek = dekResult.value;
    try {
      const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
      const encrypted = encryptCorporateBlob(plaintext, dek, {
        tenantId,
        entityId: notificationId,
        kind: 'notification',
      });
      if (!encrypted.ok) {
        return encrypted;
      }
      return await this.writeEncryptedEnvelope(
        tenantId,
        notificationId,
        'notification',
        encrypted.value,
      );
    } finally {
      dek.fill(0);
    }
  }

  public async readNotificationBlob(
    tenantId: string,
    notificationId: string,
  ): Promise<Result<Record<string, unknown> | null, StorageError>> {
    const filePathResult = this.getEntityFilePath(tenantId, notificationId, 'notification');
    if (!filePathResult.ok) {
      return filePathResult;
    }

    let raw: string;
    try {
      raw = await fs.readFile(filePathResult.value, 'utf8');
    } catch (cause) {
      if (isErrnoException(cause) && cause.code === 'ENOENT') {
        return ok(null);
      }
      return err(
        new StorageError(
          'STORAGE_IO_ERROR',
          `Failed to read encrypted notification blob for "${notificationId}"`,
          { cause },
        ),
      );
    }

    const dekResult = await this.keyStore.getDek(tenantId);
    if (!dekResult.ok) {
      return dekResult;
    }
    if (dekResult.value === null) {
      return err(
        new StorageError(
          'DEK_MISSING',
          `DEK for tenant "${tenantId}" is missing from the OS KeyStore; run "mb sync" to re-sync corporate cache`,
        ),
      );
    }

    const dek = dekResult.value;
    try {
      let envelope: unknown;
      try {
        envelope = JSON.parse(raw) as unknown;
      } catch (cause) {
        return err(
          new StorageError(
            'DECRYPTION_FAILED',
            'Encrypted notification blob contains invalid JSON',
            {
              cause,
            },
          ),
        );
      }

      const decrypted = decryptCorporateBlob(envelope, dek, {
        tenantId,
        entityId: notificationId,
        kind: 'notification',
      });
      if (!decrypted.ok) {
        return decrypted;
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(decrypted.value.toString('utf8')) as unknown;
      } catch (cause) {
        return err(
          new StorageError('DECRYPTION_FAILED', 'Decrypted notification blob is not valid JSON', {
            cause,
          }),
        );
      }

      if (typeof parsedJson !== 'object' || parsedJson === null || Array.isArray(parsedJson)) {
        return err(
          new StorageError(
            'DECRYPTION_FAILED',
            'Decrypted notification blob must be a JSON object',
          ),
        );
      }

      return ok(parsedJson as Record<string, unknown>);
    } finally {
      dek.fill(0);
    }
  }

  public async deleteItem(
    tenantId: string,
    entityId: string,
  ): Promise<Result<boolean, StorageError>> {
    const filePathResult = this.getEntityFilePath(tenantId, entityId, 'item');
    if (!filePathResult.ok) {
      return filePathResult;
    }
    try {
      await fs.unlink(filePathResult.value);
      return ok(true);
    } catch (cause) {
      if (isErrnoException(cause) && cause.code === 'ENOENT') {
        return ok(false);
      }
      return err(
        new StorageError(
          'STORAGE_IO_ERROR',
          `Failed to delete encrypted cache file for "${entityId}"`,
          { cause },
        ),
      );
    }
  }

  public async listItemIds(tenantId: string): Promise<Result<string[], StorageError>> {
    const tenantDir = this.getTenantDir(tenantId);
    if (!tenantDir.ok) {
      return tenantDir;
    }
    const itemsDir = path.join(tenantDir.value, 'items');
    try {
      const entries = await fs.readdir(itemsDir, { withFileTypes: true });
      const ids = entries
        .filter(
          (entry) => entry.isFile() && !entry.name.startsWith('.') && entry.name.endsWith('.enc'),
        )
        .map((entry) => entry.name.slice(0, -4))
        .sort();
      return ok(ids);
    } catch (cause) {
      if (isErrnoException(cause) && cause.code === 'ENOENT') {
        return ok([]);
      }
      return err(
        new StorageError('STORAGE_IO_ERROR', `Failed to list corporate cache for "${tenantId}"`, {
          cause,
        }),
      );
    }
  }

  /**
   * Removes `~/.memorybox/cache/<tenant_id>/` completely. Never touches `~/.memorybox/personal/`.
   */
  public async destroyTenantFiles(tenantId: string): Promise<Result<void, StorageError>> {
    const tenantDir = this.getTenantDir(tenantId);
    if (!tenantDir.ok) {
      return tenantDir;
    }
    try {
      await fs.rm(tenantDir.value, { recursive: true, force: true });
      return ok(undefined);
    } catch (cause) {
      return err(
        new StorageError(
          'STORAGE_IO_ERROR',
          `Failed to destroy corporate cache directory for tenant "${tenantId}"`,
          { cause },
        ),
      );
    }
  }

  private async writeEncryptedEnvelope(
    tenantId: string,
    entityId: string,
    kind: CorporateBlobKind,
    envelope: EncryptedCacheEnvelope,
  ): Promise<Result<string, StorageError>> {
    const tenantDir = this.getTenantDir(tenantId);
    if (!tenantDir.ok) {
      return tenantDir;
    }
    const targetResult = this.getEntityFilePath(tenantId, entityId, kind);
    if (!targetResult.ok) {
      return targetResult;
    }

    const targetPath = targetResult.value;
    const targetDir = path.dirname(targetPath);
    const tmpPath = path.join(
      targetDir,
      `.tmp-${entityId}-${process.pid}-${randomBytes(6).toString('hex')}.enc`,
    );

    let tmpCreated = false;
    try {
      await fs.mkdir(this.cacheRootDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(tenantDir.value, { recursive: true, mode: 0o700 });
      await fs.mkdir(targetDir, { recursive: true, mode: 0o700 });
      if (process.platform !== 'win32') {
        await fs.chmod(this.cacheRootDir, 0o700);
        await fs.chmod(tenantDir.value, 0o700);
        await fs.chmod(targetDir, 0o700);
      }

      const payload = `${JSON.stringify(envelope)}\n`;
      const handle = await fs.open(tmpPath, 'wx', 0o600);
      tmpCreated = true;
      try {
        await handle.writeFile(payload, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }

      if (process.platform !== 'win32') {
        await fs.chmod(tmpPath, 0o600);
      }
      await fs.rename(tmpPath, targetPath);
      tmpCreated = false;
      return ok(targetPath);
    } catch (cause) {
      if (tmpCreated) {
        await fs.unlink(tmpPath).catch(() => undefined);
      }
      return err(
        new StorageError(
          'STORAGE_IO_ERROR',
          `Failed to atomically write encrypted cache blob for "${entityId}"`,
          { cause },
        ),
      );
    }
  }
}
