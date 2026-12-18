import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import {
  TELEMETRY_COLLECTED_FIELDS,
  TELEMETRY_DEFAULT_MAX_EVENTS,
  TELEMETRY_DEFAULT_RETENTION_DAYS,
  TELEMETRY_MAX_MAX_EVENTS,
  TELEMETRY_MAX_RETENTION_DAYS,
  TELEMETRY_MIN_MAX_EVENTS,
  TELEMETRY_MIN_RETENTION_DAYS,
  TELEMETRY_NEVER_COLLECTED_FIELDS,
  type TelemetryResetOutput,
  type TelemetrySetOutput,
  type TelemetryStatusOutput,
} from '@memorybox/core';
import {
  LocalTelemetryService,
  loadTelemetryConfig,
  saveTelemetryConfigAtomic,
} from '@memorybox/daemon';
import { LocalStorage } from '@memorybox/storage-local';
import { resolveClientTokenPath, resolveDaemonPaths } from '../setup/index.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';
import {
  callDaemonTelemetryReset,
  callDaemonTelemetrySet,
  callDaemonTelemetryStatus,
  isDaemonSocketActive,
  resolveCliToken,
} from '../uds-client.js';

const TELEMETRY_HELP = `Usage: mb telemetry <status|enable|disable|reset> [options]

Manage 100% local, strict opt-in observability telemetry (zero phone-home).
Disabled by default: zero telemetry events are recorded until you explicitly run
"mb telemetry enable".

Subcommands:
  status      Show current opt-in state, retention, stored events, and collected fields
  enable      Opt in to local-only telemetry (persisted in ~/.memorybox/telemetry.json 0600)
  disable     Stop recording new local telemetry events (preserves existing history)
  reset       Delete all stored telemetry events (preserves MemoryReceipt audit trail)

Options:
      --retention-days <n>  Event retention window in days (${TELEMETRY_MIN_RETENTION_DAYS}..${TELEMETRY_MAX_RETENTION_DAYS}, default: ${TELEMETRY_DEFAULT_RETENTION_DAYS})
      --max-events <n>      Maximum stored telemetry events (${TELEMETRY_MIN_MAX_EVENTS}..${TELEMETRY_MAX_MAX_EVENTS}, default: ${TELEMETRY_DEFAULT_MAX_EVENTS})
      --base-dir <dir>      Memory Box base directory (default: ~/.memorybox)
      --vault <dir>         Personal vault directory override (offline mode)
      --db <file>           SQLite database file override (offline mode)
      --socket <path>       Daemon Unix Domain Socket path
      --token-file <file>   CLI auth token file (0600) for delegating to running Daemon
      --json                Print machine-readable JSON output
  -h, --help                Show this help message
`;

function emitError(io: CliIo, jsonOutput: boolean, code: string, message: string): CliExitCode {
  if (jsonOutput) {
    io.stderr(`${JSON.stringify({ ok: false, error: { code, message } })}\n`);
  } else {
    io.stderr(`[${code}] ${message}\n`);
  }
  return EXIT_FAILURE;
}

function parseIntInRange(raw: string | undefined, min: number, max: number): number | null {
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return Number.NaN;
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return Number.NaN;
  }
  return value;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function formatStatusHuman(
  mode: 'daemon-uds' | 'offline',
  status: TelemetryStatusOutput,
  extraHeader?: string,
): string {
  const stateLabel = status.enabled
    ? 'ENABLED (100% local-only, zero phone-home)'
    : 'DISABLED (strict opt-in default; zero events recorded)';

  const lines: string[] = [
    ...(extraHeader !== undefined ? [extraHeader, ''] : []),
    `Memory Box Local Telemetry (${mode})`,
    `  State:          ${stateLabel}`,
    `  Config file:    ${status.config_path} (0600)`,
    `  Updated at:     ${status.updated_at ?? '(never configured)'}`,
    `  Retention:      ${status.retention_days} day(s), max ${status.max_events} event(s)`,
    `  Stored events:  ${status.stored_events_count}`,
  ];

  if (status.oldest_event_at !== null && status.newest_event_at !== null) {
    lines.push(`  Event span:     ${status.oldest_event_at} .. ${status.newest_event_at}`);
  }
  if (status.config_warning !== null) {
    lines.push(`  Warning:        ${status.config_warning}`);
  }

  lines.push('');
  lines.push('Collected locally when enabled:');
  for (const field of status.collected_fields) {
    lines.push(`  + ${field}`);
  }

  lines.push('');
  lines.push('Never collected:');
  for (const field of status.never_collected_fields) {
    lines.push(`  - ${field}`);
  }

  if (!status.enabled) {
    lines.push('');
    lines.push('Run "mb telemetry enable" to start collecting local-only metrics.');
  }

  return `${lines.join('\n')}\n`;
}

function formatResetHuman(mode: 'daemon-uds' | 'offline', output: TelemetryResetOutput): string {
  const lines = [
    `Memory Box Local Telemetry Reset (${mode})`,
    `  Deleted events:     ${output.deleted_events}`,
    `  Telemetry state:    ${output.enabled ? 'enabled (local-only)' : 'disabled'}`,
    `  MemoryReceipts:     preserved (audit trail untouched)`,
  ];
  return `${lines.join('\n')}\n`;
}

export async function runTelemetryCommand(
  args: readonly string[],
  io: CliIo,
): Promise<CliExitCode> {
  const [subcommand, ...rest] = args;

  if (
    subcommand === undefined ||
    subcommand === '-h' ||
    subcommand === '--help' ||
    subcommand === 'help'
  ) {
    io.stdout(TELEMETRY_HELP);
    return EXIT_OK;
  }

  if (
    subcommand !== 'status' &&
    subcommand !== 'enable' &&
    subcommand !== 'disable' &&
    subcommand !== 'reset'
  ) {
    io.stderr(`Unknown telemetry subcommand: "${subcommand}"\n\n${TELEMETRY_HELP}`);
    return EXIT_USAGE;
  }

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...rest],
      strict: true,
      allowPositionals: false,
      options: {
        'retention-days': { type: 'string' },
        'max-events': { type: 'string' },
        'base-dir': { type: 'string' },
        vault: { type: 'string' },
        db: { type: 'string' },
        socket: { type: 'string' },
        'token-file': { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    io.stderr(
      `Invalid arguments for "mb telemetry ${subcommand}": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    io.stderr(TELEMETRY_HELP);
    return EXIT_USAGE;
  }

  const values = parsed.values;
  if (values['help'] === true) {
    io.stdout(TELEMETRY_HELP);
    return EXIT_OK;
  }

  const jsonOutput = values['json'] === true;
  const retentionDays = parseIntInRange(
    typeof values['retention-days'] === 'string' ? values['retention-days'] : undefined,
    TELEMETRY_MIN_RETENTION_DAYS,
    TELEMETRY_MAX_RETENTION_DAYS,
  );
  if (retentionDays !== null && Number.isNaN(retentionDays)) {
    io.stderr(
      `Invalid --retention-days: expected an integer between ${TELEMETRY_MIN_RETENTION_DAYS} and ${TELEMETRY_MAX_RETENTION_DAYS}\n`,
    );
    return EXIT_USAGE;
  }

  const maxEvents = parseIntInRange(
    typeof values['max-events'] === 'string' ? values['max-events'] : undefined,
    TELEMETRY_MIN_MAX_EVENTS,
    TELEMETRY_MAX_MAX_EVENTS,
  );
  if (maxEvents !== null && Number.isNaN(maxEvents)) {
    io.stderr(
      `Invalid --max-events: expected an integer between ${TELEMETRY_MIN_MAX_EVENTS} and ${TELEMETRY_MAX_MAX_EVENTS}\n`,
    );
    return EXIT_USAGE;
  }

  const baseDirFlag = typeof values['base-dir'] === 'string' ? values['base-dir'] : undefined;
  const defaults = resolveDaemonPaths(io, { baseDirFlag });
  const explicitSocket = typeof values['socket'] === 'string' ? values['socket'] : undefined;
  const explicitVault = typeof values['vault'] === 'string' ? values['vault'] : undefined;
  const explicitDb = typeof values['db'] === 'string' ? values['db'] : undefined;
  const explicitTokenFile =
    typeof values['token-file'] === 'string' ? values['token-file'] : undefined;

  const vaultDir =
    explicitVault !== undefined ? path.resolve(io.cwd, explicitVault) : defaults.vaultDir;
  const dbPath = explicitDb !== undefined ? path.resolve(io.cwd, explicitDb) : defaults.dbPath;
  const socketPath =
    explicitSocket !== undefined ? path.resolve(io.cwd, explicitSocket) : defaults.socketPath;
  const runDir = path.dirname(socketPath);
  const telemetryConfigPath = defaults.telemetryConfigPath;

  const forceOffline =
    explicitSocket === undefined && (explicitDb !== undefined || explicitVault !== undefined);
  const daemonRunning = !forceOffline && (await isDaemonSocketActive(socketPath));

  if (daemonRunning) {
    const tokenRes = await resolveCliToken({
      explicitTokenFile,
      defaultTokenFile: resolveClientTokenPath(runDir, 'cli'),
      cwd: io.cwd,
      env: io.env,
    });
    if (!tokenRes.ok) {
      return emitError(io, jsonOutput, tokenRes.error.code, tokenRes.error.message);
    }

    if (subcommand === 'status') {
      const res = await callDaemonTelemetryStatus(socketPath, tokenRes.value);
      if (!res.ok) {
        return emitError(io, jsonOutput, res.error.remoteCode ?? res.error.code, res.error.message);
      }
      if (jsonOutput) {
        io.stdout(`${JSON.stringify({ ok: true, mode: 'daemon-uds', ...res.value }, null, 2)}\n`);
      } else {
        io.stdout(formatStatusHuman('daemon-uds', res.value));
      }
      return EXIT_OK;
    }

    if (subcommand === 'enable' || subcommand === 'disable') {
      const res = await callDaemonTelemetrySet(socketPath, tokenRes.value, {
        enabled: subcommand === 'enable',
        ...(retentionDays !== null ? { retention_days: retentionDays } : {}),
        ...(maxEvents !== null ? { max_events: maxEvents } : {}),
      });
      if (!res.ok) {
        return emitError(io, jsonOutput, res.error.remoteCode ?? res.error.code, res.error.message);
      }
      if (jsonOutput) {
        io.stdout(`${JSON.stringify({ ok: true, mode: 'daemon-uds', ...res.value }, null, 2)}\n`);
      } else {
        const header =
          subcommand === 'enable'
            ? 'Local-only telemetry enabled (takes effect immediately; zero phone-home).'
            : 'Local-only telemetry disabled (zero new events will be recorded).';
        io.stdout(formatStatusHuman('daemon-uds', res.value, header));
      }
      return EXIT_OK;
    }

    // reset
    const res = await callDaemonTelemetryReset(socketPath, tokenRes.value);
    if (!res.ok) {
      return emitError(io, jsonOutput, res.error.remoteCode ?? res.error.code, res.error.message);
    }
    if (jsonOutput) {
      io.stdout(`${JSON.stringify({ ok: true, mode: 'daemon-uds', ...res.value }, null, 2)}\n`);
    } else {
      io.stdout(formatResetHuman('daemon-uds', res.value));
    }
    return EXIT_OK;
  }

  // Offline mode (Daemon is not running — safe per Invariant 1)
  const dbExists = await fileExists(dbPath);
  if (subcommand === 'status') {
    const loaded = await loadTelemetryConfig(telemetryConfigPath);
    let storedCount = 0;
    let oldestEventAt: string | null = null;
    let newestEventAt: string | null = null;

    if (dbExists) {
      const opened = LocalStorage.open({ vaultDir, dbPath });
      if (!opened.ok) {
        return emitError(io, jsonOutput, opened.error.code, opened.error.message);
      }
      try {
        const stats = opened.value.getTelemetryStorageStats();
        if (!stats.ok) {
          return emitError(io, jsonOutput, stats.error.code, stats.error.message);
        }
        storedCount = stats.value.count;
        oldestEventAt = stats.value.oldest_event_at;
        newestEventAt = stats.value.newest_event_at;
      } finally {
        opened.value.close();
      }
    }

    const statusOutput: TelemetryStatusOutput = {
      as_of: new Date().toISOString(),
      enabled: loaded.config.enabled,
      local_only: true,
      phone_home: false,
      updated_at: loaded.config.updated_at,
      config_path: loaded.configPath,
      config_warning: loaded.warning,
      retention_days: loaded.config.retention_days,
      max_events: loaded.config.max_events,
      stored_events_count: storedCount,
      oldest_event_at: oldestEventAt,
      newest_event_at: newestEventAt,
      collected_fields: [...TELEMETRY_COLLECTED_FIELDS],
      never_collected_fields: [...TELEMETRY_NEVER_COLLECTED_FIELDS],
    };

    if (jsonOutput) {
      io.stdout(`${JSON.stringify({ ok: true, mode: 'offline', ...statusOutput }, null, 2)}\n`);
    } else {
      io.stdout(formatStatusHuman('offline', statusOutput));
    }
    return EXIT_OK;
  }

  if (subcommand === 'enable' || subcommand === 'disable') {
    const loaded = await loadTelemetryConfig(telemetryConfigPath);
    const nowIso = new Date().toISOString();
    const saved = await saveTelemetryConfigAtomic(telemetryConfigPath, {
      version: 1,
      enabled: subcommand === 'enable',
      updated_at: nowIso,
      retention_days: retentionDays ?? loaded.config.retention_days,
      max_events: maxEvents ?? loaded.config.max_events,
    });
    if (!saved.ok) {
      return emitError(io, jsonOutput, saved.error.code, saved.error.message);
    }

    let storedCount = 0;
    let oldestEventAt: string | null = null;
    let newestEventAt: string | null = null;
    let prunedEvents = 0;

    if (dbExists) {
      const opened = LocalStorage.open({ vaultDir, dbPath });
      if (!opened.ok) {
        return emitError(io, jsonOutput, opened.error.code, opened.error.message);
      }
      try {
        const service = new LocalTelemetryService({
          storage: opened.value,
          configPath: telemetryConfigPath,
        });
        await service.initialize();
        const stats = opened.value.getTelemetryStorageStats();
        if (stats.ok) {
          storedCount = stats.value.count;
          oldestEventAt = stats.value.oldest_event_at;
          newestEventAt = stats.value.newest_event_at;
        }
        prunedEvents = 0;
      } finally {
        opened.value.close();
      }
    }

    const setOutput: TelemetrySetOutput = {
      as_of: nowIso,
      enabled: saved.value.enabled,
      local_only: true,
      phone_home: false,
      updated_at: saved.value.updated_at,
      config_path: path.resolve(telemetryConfigPath),
      config_warning: null,
      retention_days: saved.value.retention_days,
      max_events: saved.value.max_events,
      stored_events_count: storedCount,
      oldest_event_at: oldestEventAt,
      newest_event_at: newestEventAt,
      collected_fields: [...TELEMETRY_COLLECTED_FIELDS],
      never_collected_fields: [...TELEMETRY_NEVER_COLLECTED_FIELDS],
      pruned_events: prunedEvents,
    };

    if (jsonOutput) {
      io.stdout(`${JSON.stringify({ ok: true, mode: 'offline', ...setOutput }, null, 2)}\n`);
    } else {
      const header =
        subcommand === 'enable'
          ? 'Local-only telemetry enabled (will activate when Daemon starts; zero phone-home).'
          : 'Local-only telemetry disabled (zero new events will be recorded).';
      io.stdout(formatStatusHuman('offline', setOutput, header));
    }
    return EXIT_OK;
  }

  // Offline reset
  const loaded = await loadTelemetryConfig(telemetryConfigPath);
  let deletedEvents = 0;
  if (dbExists) {
    const opened = LocalStorage.open({ vaultDir, dbPath });
    if (!opened.ok) {
      return emitError(io, jsonOutput, opened.error.code, opened.error.message);
    }
    try {
      const cleared = opened.value.clearTelemetryEvents();
      if (!cleared.ok) {
        return emitError(io, jsonOutput, cleared.error.code, cleared.error.message);
      }
      deletedEvents = cleared.value;
    } finally {
      opened.value.close();
    }
  }

  const resetOutput: TelemetryResetOutput = {
    as_of: new Date().toISOString(),
    enabled: loaded.config.enabled,
    deleted_events: deletedEvents,
    receipts_preserved: true,
  };
  if (jsonOutput) {
    io.stdout(`${JSON.stringify({ ok: true, mode: 'offline', ...resetOutput }, null, 2)}\n`);
  } else {
    io.stdout(formatResetHuman('offline', resetOutput));
  }
  return EXIT_OK;
}
