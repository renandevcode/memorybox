import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  TELEMETRY_CONFIG_VERSION,
  TELEMETRY_DEFAULT_MAX_EVENTS,
  TELEMETRY_DEFAULT_RETENTION_DAYS,
  TelemetryConfigSchema,
  err,
  ok,
  type Result,
  type TelemetryConfig,
} from '@memorybox/core';
import { DaemonError } from '../errors.js';

export const TELEMETRY_CONFIG_FILENAME = 'telemetry.json';

export interface LoadedTelemetryConfig {
  readonly config: TelemetryConfig;
  readonly configPath: string;
  readonly exists: boolean;
  readonly warning: string | null;
}

export function createDefaultTelemetryConfig(): TelemetryConfig {
  return {
    version: TELEMETRY_CONFIG_VERSION,
    enabled: false,
    updated_at: null,
    retention_days: TELEMETRY_DEFAULT_RETENTION_DAYS,
    max_events: TELEMETRY_DEFAULT_MAX_EVENTS,
  };
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

/**
 * Loads `~/.memorybox/telemetry.json` with fail-closed semantics:
 * - Missing file -> `enabled: false` (strict opt-in default, no warning)
 * - Insecure POSIX permissions (mode & 0o077 !== 0) or invalid JSON/schema ->
 *   fail-closed `enabled: false` with an explicit warning message.
 */
export async function loadTelemetryConfig(configPath: string): Promise<LoadedTelemetryConfig> {
  const resolved = path.resolve(configPath);
  const fallback = createDefaultTelemetryConfig();

  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(resolved);
  } catch (cause) {
    if (isErrnoException(cause) && cause.code === 'ENOENT') {
      return {
        config: fallback,
        configPath: resolved,
        exists: false,
        warning: null,
      };
    }
    return {
      config: fallback,
      configPath: resolved,
      exists: false,
      warning: `Failed to stat telemetry config "${resolved}"; failing closed (telemetry disabled)`,
    };
  }

  if (!stat.isFile()) {
    return {
      config: fallback,
      configPath: resolved,
      exists: true,
      warning: `Telemetry config path "${resolved}" is not a regular file; failing closed (telemetry disabled)`,
    };
  }

  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
    return {
      config: fallback,
      configPath: resolved,
      exists: true,
      warning: `Telemetry config "${resolved}" has insecure permissions (${(stat.mode & 0o777).toString(8)}); expected 0600 — failing closed (telemetry disabled)`,
    };
  }

  let raw: string;
  try {
    raw = await fs.readFile(resolved, 'utf8');
  } catch {
    return {
      config: fallback,
      configPath: resolved,
      exists: true,
      warning: `Failed to read telemetry config "${resolved}"; failing closed (telemetry disabled)`,
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw) as unknown;
  } catch {
    return {
      config: fallback,
      configPath: resolved,
      exists: true,
      warning: `Telemetry config "${resolved}" contains invalid JSON; failing closed (telemetry disabled)`,
    };
  }

  const validated = TelemetryConfigSchema.safeParse(parsedJson);
  if (!validated.success) {
    return {
      config: fallback,
      configPath: resolved,
      exists: true,
      warning: `Telemetry config "${resolved}" failed schema validation; failing closed (telemetry disabled)`,
    };
  }

  return {
    config: validated.data,
    configPath: resolved,
    exists: true,
    warning: null,
  };
}

/**
 * Atomically persists `~/.memorybox/telemetry.json` with strict `0700` dir and `0600` file permissions.
 */
export async function saveTelemetryConfigAtomic(
  configPath: string,
  config: TelemetryConfig,
): Promise<Result<TelemetryConfig, DaemonError>> {
  const validated = TelemetryConfigSchema.safeParse(config);
  if (!validated.success) {
    return err(
      new DaemonError('INVALID_REQUEST', 'Invalid telemetry configuration', {
        details: { issues: validated.error.issues },
      }),
    );
  }

  const resolved = path.resolve(configPath);
  const parentDir = path.dirname(resolved);
  const tmpPath = path.join(
    parentDir,
    `.telemetry.json.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );

  try {
    await fs.mkdir(parentDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      await fs.chmod(parentDir, 0o700).catch(() => undefined);
    }

    const payload = `${JSON.stringify(validated.data, null, 2)}\n`;
    const handle = await fs.open(tmpPath, 'wx', 0o600);
    try {
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }

    if (process.platform !== 'win32') {
      await fs.chmod(tmpPath, 0o600);
    }

    await fs.rename(tmpPath, resolved);
    return ok(validated.data);
  } catch (cause) {
    await fs.unlink(tmpPath).catch(() => undefined);
    return err(
      new DaemonError(
        'STORAGE_ERROR',
        `Failed to persist telemetry config "${resolved}": ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      ),
    );
  }
}
