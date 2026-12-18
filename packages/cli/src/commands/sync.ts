import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import type { SyncRunOutput } from '@memorybox/core';
import { resolveDaemonPaths } from '../setup/index.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';
import { callDaemonSyncRun, isDaemonSocketActive, resolveCliToken } from '../uds-client.js';

const SYNC_HELP = `Usage: mb sync [options]

Synchronize corporate memory with the Sync Hub via the local Daemon (UDS CLI-only,
respecting Invariant 1): drains sync_outbox (POST /v1/sync/push), pulls incremental
events (GET /v1/sync/pull), encrypts corporate items with AES-256-GCM + DEK, and
renews the Ed25519 7-day offline lease. On 403 LEASE_REVOKED / UNAUTHORIZED_REVOKED,
immediately purges the tenant DEK and corporate cache while preserving the personal vault.

Options:
      --tenant-id <id>          Corporate tenant_id override (default: session / env / sync.json)
      --hub-url <url>           Sync Hub base URL override (https:// or loopback http://)
      --hub-token-file <file>   0600 file containing Sync Hub session Bearer JWT
      --device-id <id>          Device ID override (default: ~/.memorybox/run/device-id)
      --limit <n>               Max events per pull page (1..500, default: 100)
      --base-dir <dir>          Memory Box base directory (default: ~/.memorybox)
      --socket <path>           Daemon Unix Domain Socket path
      --token-file <file>       CLI auth token file (0600) for Daemon UDS authentication
      --json                    Print machine-readable JSON output
  -h, --help                    Show this help message
`;

function emitError(io: CliIo, jsonOutput: boolean, code: string, message: string): CliExitCode {
  if (jsonOutput) {
    io.stderr(`${JSON.stringify({ ok: false, error: { code, message } })}\n`);
  } else {
    io.stderr(`[${code}] ${message}\n`);
  }
  return EXIT_FAILURE;
}

async function readSecureHubTokenFile(
  filePath: string,
): Promise<{ ok: true; value: string } | { ok: false; code: string; message: string }> {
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

function formatHumanSyncOutput(report: SyncRunOutput): string {
  if (report.status === 'revoked') {
    return (
      [
        `Sync REVOKED for tenant "${report.tenant_id}" (${report.revoked_code ?? 'LEASE_REVOKED'})`,
        `  purged: ${String(report.purged)} (DEK removed, corporate cache cleared, lease marked revoked)`,
        '  personal vault: intact and operating offline normally',
      ].join('\n') + '\n'
    );
  }

  const lines = [
    `Sync completed for tenant "${report.tenant_id}"`,
    `  pushed: ${report.pushed_accepted} accepted, ${report.pushed_already_processed} already_processed, ${report.pushed_conflicts} conflict(s), ${report.pushed_failed} failed`,
    `  pulled: ${report.pulled_events} event(s) (next_cursor=${report.next_cursor}, acl_version=${report.acl_version})`,
  ];
  if (report.lease_expires_at !== null) {
    const remainingMs = Math.max(0, Date.parse(report.lease_expires_at) - Date.parse(report.as_of));
    const remainingDays = (remainingMs / (24 * 60 * 60 * 1000)).toFixed(1);
    lines.push(
      `  lease: active (${remainingDays} day(s) remaining, expires ${report.lease_expires_at})`,
    );
  }
  return `${lines.join('\n')}\n`;
}

export async function runSyncCommand(args: readonly string[], io: CliIo): Promise<CliExitCode> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        'tenant-id': { type: 'string' },
        'hub-url': { type: 'string' },
        'hub-token-file': { type: 'string' },
        'device-id': { type: 'string' },
        limit: { type: 'string' },
        'base-dir': { type: 'string' },
        socket: { type: 'string' },
        'token-file': { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    io.stderr(
      `Invalid arguments for "mb sync": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    io.stderr(SYNC_HELP);
    return EXIT_USAGE;
  }

  const values = parsed.values;
  if (values['help'] === true) {
    io.stdout(SYNC_HELP);
    return EXIT_OK;
  }

  const jsonOutput = values['json'] === true;
  const baseDirFlag = typeof values['base-dir'] === 'string' ? values['base-dir'] : undefined;
  const socketFlag = typeof values['socket'] === 'string' ? values['socket'] : undefined;
  const tokenFileFlag = typeof values['token-file'] === 'string' ? values['token-file'] : undefined;
  const tenantIdFlag = typeof values['tenant-id'] === 'string' ? values['tenant-id'] : undefined;
  const hubUrlFlag = typeof values['hub-url'] === 'string' ? values['hub-url'] : undefined;
  const hubTokenFileFlag =
    typeof values['hub-token-file'] === 'string' ? values['hub-token-file'] : undefined;
  const deviceIdFlag = typeof values['device-id'] === 'string' ? values['device-id'] : undefined;

  let pullLimit: number | undefined;
  if (typeof values['limit'] === 'string') {
    const parsedLimit = Number.parseInt(values['limit'], 10);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 500) {
      return emitError(io, jsonOutput, 'INVALID_REQUEST', '--limit must be an integer in 1..500');
    }
    pullLimit = parsedLimit;
  }

  const defaults = resolveDaemonPaths(io, { baseDirFlag });
  const socketPath =
    socketFlag !== undefined ? path.resolve(io.cwd, socketFlag) : defaults.socketPath;

  if (!(await isDaemonSocketActive(socketPath))) {
    return emitError(
      io,
      jsonOutput,
      'DAEMON_NOT_RUNNING',
      `Local Daemon is not running at "${socketPath}". Start it first with "mb daemon start".`,
    );
  }

  const defaultTokenFile = path.join(path.dirname(socketPath), 'cli.token');
  const cliToken = await resolveCliToken({
    explicitTokenFile: tokenFileFlag,
    defaultTokenFile,
    cwd: io.cwd,
    env: io.env,
  });
  if (!cliToken.ok) {
    return emitError(io, jsonOutput, cliToken.error.code, cliToken.error.message);
  }

  let hubToken: string | undefined;
  const effectiveHubTokenFile =
    hubTokenFileFlag ?? io.env['MEMORYBOX_HUB_TOKEN_FILE']?.trim() ?? undefined;
  if (effectiveHubTokenFile !== undefined && effectiveHubTokenFile.length > 0) {
    const loadedHubToken = await readSecureHubTokenFile(
      path.resolve(io.cwd, effectiveHubTokenFile),
    );
    if (!loadedHubToken.ok) {
      return emitError(io, jsonOutput, loadedHubToken.code, loadedHubToken.message);
    }
    hubToken = loadedHubToken.value;
  } else {
    const envHubToken = io.env['MEMORYBOX_HUB_TOKEN']?.trim();
    if (envHubToken !== undefined && envHubToken.length > 0) {
      hubToken = envHubToken;
    }
  }

  const syncResult = await callDaemonSyncRun(socketPath, cliToken.value, {
    ...(tenantIdFlag !== undefined ? { tenant_id: tenantIdFlag } : {}),
    ...(hubUrlFlag !== undefined ? { hub_url: hubUrlFlag } : {}),
    ...(hubToken !== undefined ? { hub_token: hubToken } : {}),
    ...(deviceIdFlag !== undefined ? { device_id: deviceIdFlag } : {}),
    ...(pullLimit !== undefined ? { pull_limit: pullLimit } : {}),
  });

  if (!syncResult.ok) {
    return emitError(
      io,
      jsonOutput,
      syncResult.error.remoteCode ?? syncResult.error.code,
      syncResult.error.message,
    );
  }

  const report = syncResult.value;
  if (jsonOutput) {
    io.stdout(
      `${JSON.stringify(
        {
          ok: report.status === 'synced',
          report,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    io.stdout(formatHumanSyncOutput(report));
  }

  return report.status === 'synced' ? EXIT_OK : EXIT_FAILURE;
}
