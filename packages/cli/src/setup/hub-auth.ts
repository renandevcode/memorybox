import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { loadSyncConfig, validateSyncHubUrl } from '@memorybox/daemon';

export type HubAuthResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface ResolvedHubConnection {
  readonly hubUrl: string;
  readonly authToken: string;
  readonly tenantId: string | null;
}

/**
 * Reads a Sync Hub Bearer JWT from disk while enforcing regular-file and `0600`
 * permissions on POSIX platforms. Never echoes token bytes in error messages.
 */
export async function readSecureHubTokenFile(filePath: string): Promise<HubAuthResult<string>> {
  const resolved = path.resolve(filePath);
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(resolved);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    return {
      ok: false,
      code: code === 'ENOENT' ? 'HUB_TOKEN_MISSING' : 'HUB_TOKEN_READ_ERROR',
      message: `Failed to access Hub token file "${resolved}": ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }

  if (!stat.isFile()) {
    return {
      ok: false,
      code: 'HUB_TOKEN_READ_ERROR',
      message: `Hub token path "${resolved}" is not a regular file`,
    };
  }

  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
    return {
      ok: false,
      code: 'HUB_TOKEN_INSECURE_PERMISSIONS',
      message: `Refusing to read Hub token file "${resolved}" with insecure permissions (${(stat.mode & 0o777).toString(8)}); expected 0600`,
    };
  }

  try {
    const raw = (await fs.readFile(resolved, 'utf8')).trim();
    if (raw.length === 0) {
      return {
        ok: false,
        code: 'HUB_TOKEN_MISSING',
        message: `Hub token file "${resolved}" is empty`,
      };
    }
    return { ok: true, value: raw };
  } catch (cause) {
    return {
      ok: false,
      code: 'HUB_TOKEN_READ_ERROR',
      message: `Failed to read Hub token file "${resolved}": ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
}

export async function resolveOptionalHubToken(options: {
  readonly explicitTokenFile?: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<HubAuthResult<string | undefined>> {
  const effectiveTokenFile =
    options.explicitTokenFile ?? options.env['MEMORYBOX_HUB_TOKEN_FILE']?.trim() ?? undefined;
  if (effectiveTokenFile !== undefined && effectiveTokenFile.length > 0) {
    const loaded = await readSecureHubTokenFile(path.resolve(options.cwd, effectiveTokenFile));
    if (!loaded.ok) {
      return loaded;
    }
    return { ok: true, value: loaded.value };
  }

  const envToken = options.env['MEMORYBOX_HUB_TOKEN']?.trim();
  if (envToken !== undefined && envToken.length > 0) {
    return { ok: true, value: envToken };
  }

  return { ok: true, value: undefined };
}

export async function resolveHubConnection(options: {
  readonly baseDir: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly explicitHubUrl?: string;
  readonly explicitTokenFile?: string;
  readonly explicitTenantId?: string;
}): Promise<HubAuthResult<ResolvedHubConnection>> {
  const loadedConfig = await loadSyncConfig({
    baseDir: options.baseDir,
    env: options.env,
  });
  if (!loadedConfig.ok) {
    return {
      ok: false,
      code: loadedConfig.error.code,
      message: loadedConfig.error.message,
    };
  }

  const rawHubUrl = options.explicitHubUrl?.trim() || loadedConfig.value.hubUrl || null;
  if (rawHubUrl === null || rawHubUrl.length === 0) {
    return {
      ok: false,
      code: 'SYNC_CONFIG_ERROR',
      message:
        'Sync Hub URL is not configured (set --hub-url, MEMORYBOX_SYNC_HUB_URL, or ~/.memorybox/sync.json)',
    };
  }

  const validatedUrl = validateSyncHubUrl(rawHubUrl);
  if (!validatedUrl.ok) {
    return {
      ok: false,
      code: validatedUrl.error.code,
      message: validatedUrl.error.message,
    };
  }

  const tokenResult = await resolveOptionalHubToken({
    explicitTokenFile: options.explicitTokenFile,
    cwd: options.cwd,
    env: options.env,
  });
  if (!tokenResult.ok) {
    return tokenResult;
  }
  if (tokenResult.value === undefined) {
    return {
      ok: false,
      code: 'HUB_TOKEN_MISSING',
      message:
        'Sync Hub session bearer token is required (provide --hub-token-file, MEMORYBOX_HUB_TOKEN_FILE, or MEMORYBOX_HUB_TOKEN)',
    };
  }

  const tenantId =
    options.explicitTenantId !== undefined && options.explicitTenantId.trim().length > 0
      ? options.explicitTenantId.trim()
      : loadedConfig.value.tenantId;

  return {
    ok: true,
    value: {
      hubUrl: validatedUrl.value,
      authToken: tokenResult.value,
      tenantId,
    },
  };
}
