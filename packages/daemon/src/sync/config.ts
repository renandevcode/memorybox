import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { err, generateUlid, ok, parseEd25519PublicKey, type Result } from '@memorybox/core';
import { z } from 'zod';
import { DaemonError } from '../errors.js';

export const SYNC_CONFIG_FILENAME = 'sync.json';
export const DEVICE_ID_FILENAME = 'device-id';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const SyncConfigFileSchema = z
  .object({
    hub_url: z.string().trim().min(1).optional(),
    hub_public_key: z.string().trim().min(1).optional(),
    hub_public_key_file: z.string().trim().min(1).optional(),
    tenant_id: z.string().trim().min(1).max(128).optional(),
    device_id: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

export interface LoadedSyncConfig {
  readonly hubUrl: string | null;
  readonly hubPublicKeyPem: string | null;
  readonly tenantId: string | null;
  readonly deviceId: string | null;
  readonly configPath: string;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

/**
 * Validates a Sync Hub base URL: requires `https://`, permitting `http://` only
 * for local loopback hosts (`localhost`, `127.0.0.1`, `[::1]`) and forbidding
 * embedded credentials.
 */
export function validateSyncHubUrl(rawUrl: string): Result<string, DaemonError> {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return err(new DaemonError('SYNC_CONFIG_ERROR', 'Sync Hub URL must not be empty'));
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return err(new DaemonError('SYNC_CONFIG_ERROR', 'Sync Hub URL is not a valid URL'));
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return err(new DaemonError('SYNC_CONFIG_ERROR', 'Sync Hub URL must not embed credentials'));
  }

  if (parsed.protocol === 'https:') {
    return ok(parsed.toString().replace(/\/+$/, ''));
  }

  if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return ok(parsed.toString().replace(/\/+$/, ''));
  }

  return err(
    new DaemonError(
      'SYNC_CONFIG_ERROR',
      'Sync Hub URL must use https:// (http:// is allowed only for localhost / 127.0.0.1 / [::1])',
    ),
  );
}

async function readSecureFile(
  filePath: string,
  label: string,
): Promise<Result<string | null, DaemonError>> {
  const resolved = path.resolve(filePath);
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(resolved);
  } catch (cause) {
    if (isErrnoException(cause) && cause.code === 'ENOENT') {
      return ok(null);
    }
    return err(
      new DaemonError('SYNC_CONFIG_ERROR', `Failed to stat ${label} "${resolved}"`, { cause }),
    );
  }

  if (!stat.isFile()) {
    return err(
      new DaemonError('SYNC_CONFIG_ERROR', `${label} "${resolved}" is not a regular file`),
    );
  }

  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
    return err(
      new DaemonError(
        'SYNC_CONFIG_ERROR',
        `Refusing to read ${label} "${resolved}" with insecure permissions (${(stat.mode & 0o777).toString(8)}); expected 0600`,
      ),
    );
  }

  try {
    return ok(await fs.readFile(resolved, 'utf8'));
  } catch (cause) {
    return err(
      new DaemonError('SYNC_CONFIG_ERROR', `Failed to read ${label} "${resolved}"`, { cause }),
    );
  }
}

export async function loadSyncConfig(options: {
  readonly baseDir: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): Promise<Result<LoadedSyncConfig, DaemonError>> {
  const env = options.env ?? process.env;
  const configPath = path.join(path.resolve(options.baseDir), SYNC_CONFIG_FILENAME);

  let fileConfig: z.infer<typeof SyncConfigFileSchema> = {};
  const rawConfigResult = await readSecureFile(configPath, 'sync config');
  if (!rawConfigResult.ok) {
    return rawConfigResult;
  }

  if (rawConfigResult.value !== null) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawConfigResult.value) as unknown;
    } catch (cause) {
      return err(
        new DaemonError('SYNC_CONFIG_ERROR', `Invalid JSON in sync config "${configPath}"`, {
          cause,
        }),
      );
    }
    const validated = SyncConfigFileSchema.safeParse(parsedJson);
    if (!validated.success) {
      return err(
        new DaemonError('SYNC_CONFIG_ERROR', `Invalid schema in sync config "${configPath}"`, {
          details: { issues: validated.error.issues },
        }),
      );
    }
    fileConfig = validated.data;
  }

  const rawHubUrl = env['MEMORYBOX_SYNC_HUB_URL']?.trim() || fileConfig.hub_url || null;
  let hubUrl: string | null = null;
  if (rawHubUrl !== null) {
    const validUrl = validateSyncHubUrl(rawHubUrl);
    if (!validUrl.ok) {
      return validUrl;
    }
    hubUrl = validUrl.value;
  }

  let hubPublicKeyPem: string | null = null;
  const envPubKey = env['MEMORYBOX_HUB_PUBLIC_KEY']?.trim();
  const envPubKeyFile = env['MEMORYBOX_HUB_PUBLIC_KEY_FILE']?.trim();
  const pubKeyFile = envPubKeyFile || fileConfig.hub_public_key_file;

  if (envPubKey !== undefined && envPubKey.length > 0) {
    hubPublicKeyPem = envPubKey;
  } else if (pubKeyFile !== undefined && pubKeyFile.length > 0) {
    const resolvedKeyFile = path.isAbsolute(pubKeyFile)
      ? pubKeyFile
      : path.resolve(options.baseDir, pubKeyFile);
    try {
      hubPublicKeyPem = (await fs.readFile(resolvedKeyFile, 'utf8')).trim();
    } catch (cause) {
      return err(
        new DaemonError(
          'SYNC_CONFIG_ERROR',
          `Failed to read Hub Ed25519 public key file "${resolvedKeyFile}"`,
          { cause },
        ),
      );
    }
  } else if (fileConfig.hub_public_key !== undefined) {
    hubPublicKeyPem = fileConfig.hub_public_key;
  }

  if (hubPublicKeyPem !== null) {
    try {
      parseEd25519PublicKey(hubPublicKeyPem);
    } catch {
      return err(
        new DaemonError(
          'SYNC_CONFIG_ERROR',
          'Configured Hub lease verification key is not a valid Ed25519 public key PEM',
        ),
      );
    }
  }

  const tenantId = env['MEMORYBOX_TENANT_ID']?.trim() || fileConfig.tenant_id || null;
  const deviceId = env['MEMORYBOX_DEVICE_ID']?.trim() || fileConfig.device_id || null;

  return ok({
    hubUrl,
    hubPublicKeyPem,
    tenantId,
    deviceId,
    configPath,
  });
}

export async function resolveOrCreateDeviceId(
  runDir: string,
  explicitDeviceId?: string | null,
): Promise<Result<string, DaemonError>> {
  if (
    explicitDeviceId !== undefined &&
    explicitDeviceId !== null &&
    explicitDeviceId.trim().length > 0
  ) {
    return ok(explicitDeviceId.trim());
  }

  const filePath = path.join(path.resolve(runDir), DEVICE_ID_FILENAME);
  try {
    const existing = (await fs.readFile(filePath, 'utf8')).trim();
    if (existing.length > 0) {
      return ok(existing);
    }
  } catch (cause) {
    if (!isErrnoException(cause) || cause.code !== 'ENOENT') {
      return err(
        new DaemonError('STORAGE_ERROR', `Failed to read device ID file "${filePath}"`, { cause }),
      );
    }
  }

  const newDeviceId = `dev_${generateUlid()}`;
  const tmpPath = path.join(
    path.resolve(runDir),
    `.device-id.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    await fs.mkdir(path.resolve(runDir), { recursive: true, mode: 0o700 });
    const handle = await fs.open(tmpPath, 'wx', 0o600);
    try {
      await handle.writeFile(`${newDeviceId}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (process.platform !== 'win32') {
      await fs.chmod(tmpPath, 0o600);
    }
    await fs.rename(tmpPath, filePath);
    return ok(newDeviceId);
  } catch (cause) {
    await fs.unlink(tmpPath).catch(() => undefined);
    return err(
      new DaemonError('STORAGE_ERROR', `Failed to persist device ID file "${filePath}"`, { cause }),
    );
  }
}
