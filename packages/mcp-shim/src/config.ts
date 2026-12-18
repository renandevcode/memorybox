import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { err, ok, type Result } from '@memorybox/core';
import { ShimError } from './errors.js';

export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export interface ShimConfig {
  readonly socketPath: string;
  readonly token: string;
  readonly timeoutMs: number;
}

export async function loadShimConfig(
  env: NodeJS.ProcessEnv = process.env,
): Promise<Result<ShimConfig, ShimError>> {
  const baseDir = env['MEMORYBOX_HOME'] ?? path.join(os.homedir(), '.memorybox');
  const socketPath = path.resolve(
    env['MEMORYBOX_SOCKET_PATH'] ?? path.join(baseDir, 'run', 'daemon.sock'),
  );

  let timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS;
  const rawTimeout = env['MEMORYBOX_REQUEST_TIMEOUT_MS'];
  if (rawTimeout !== undefined && rawTimeout.trim().length > 0) {
    const parsedTimeout = Number(rawTimeout);
    if (!Number.isInteger(parsedTimeout) || parsedTimeout < 100 || parsedTimeout > 120_000) {
      return err(
        new ShimError(
          'CONFIG_ERROR',
          `Invalid MEMORYBOX_REQUEST_TIMEOUT_MS value "${rawTimeout}" (expected integer 100..120000)`,
        ),
      );
    }
    timeoutMs = parsedTimeout;
  }

  const tokenFile = env['MEMORYBOX_TOKEN_FILE'];
  if (tokenFile !== undefined && tokenFile.trim().length > 0) {
    const resolvedTokenFile = path.resolve(tokenFile);
    try {
      const stat = await fs.stat(resolvedTokenFile);
      if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
        return err(
          new ShimError(
            'CONFIG_ERROR',
            `Token file "${resolvedTokenFile}" has insecure permissions (expected 0600)`,
            { details: { mode: (stat.mode & 0o777).toString(8) } },
          ),
        );
      }
      const raw = (await fs.readFile(resolvedTokenFile, 'utf8')).trim();
      if (raw.length === 0) {
        return err(new ShimError('CONFIG_ERROR', `Token file "${resolvedTokenFile}" is empty`));
      }
      return ok({ socketPath, token: raw, timeoutMs });
    } catch (cause) {
      return err(
        new ShimError('CONFIG_ERROR', `Failed to read token file "${resolvedTokenFile}"`, {
          cause,
        }),
      );
    }
  }

  const envToken = env['MEMORYBOX_TOKEN']?.trim();
  if (envToken !== undefined && envToken.length > 0) {
    return ok({ socketPath, token: envToken, timeoutMs });
  }

  return err(
    new ShimError(
      'CONFIG_ERROR',
      'Missing authentication token: set MEMORYBOX_TOKEN_FILE (recommended) or MEMORYBOX_TOKEN',
    ),
  );
}
