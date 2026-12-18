import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import {
  BOOTSTRAP_MAX_TOKENS,
  TELEMETRY_DEFAULT_WINDOW,
  resolveSummaryWindow,
  type MetricsSummaryOutput,
} from '@memorybox/core';
import { computeMetricsSummary, loadTelemetryConfig } from '@memorybox/daemon';
import { LocalStorage } from '@memorybox/storage-local';
import { resolveClientTokenPath, resolveDaemonPaths } from '../setup/index.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';
import { callDaemonMetricsSummary, isDaemonSocketActive, resolveCliToken } from '../uds-client.js';

const METRICS_HELP = `Usage: mb metrics [options]

Display 100% local observability metrics (bootstrap_token_count, Daemon latency &
errors, sync conflict rate, and MemoryReceipt reuse rate). Telemetry is strictly
opt-in (disabled by default; run "mb telemetry enable" to start collecting).

Options:
      --since <date|window>  Window start: YYYY-MM-DD, ISO-8601 UTC, or relative (e.g. 24h, 7d, 14d, 30d, 2w; default: ${TELEMETRY_DEFAULT_WINDOW})
      --until <date|window>  Window end (default: now UTC; YYYY-MM-DD includes entire UTC day)
      --base-dir <dir>       Memory Box base directory (default: ~/.memorybox)
      --vault <dir>          Personal vault directory override (offline mode)
      --db <file>            SQLite database file override (offline mode)
      --socket <path>        Daemon Unix Domain Socket path
      --token-file <file>    CLI auth token file (0600) for delegating to running Daemon
      --json                 Print machine-readable JSON output
  -h, --help                 Show this help message
`;

function emitError(io: CliIo, jsonOutput: boolean, code: string, message: string): CliExitCode {
  if (jsonOutput) {
    io.stderr(`${JSON.stringify({ ok: false, error: { code, message } })}\n`);
  } else {
    io.stderr(`[${code}] ${message}\n`);
  }
  return EXIT_FAILURE;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function pct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

export function formatMetricsHuman(
  mode: 'daemon-uds' | 'offline',
  report: MetricsSummaryOutput,
): string {
  const lines: string[] = [
    `Memory Box Local Metrics (${mode})`,
    `  Telemetry:  ${report.telemetry_enabled ? 'ENABLED (local-only, zero phone-home)' : 'DISABLED (opt-in; run "mb telemetry enable" to collect metrics)'}`,
    `  Window:     ${report.since} .. ${report.until}`,
    `  Events:     ${report.total_events_in_window}`,
  ];

  if (report.config_warning !== null) {
    lines.push(`  Config warn: ${report.config_warning}`);
  }

  // 1. Bootstrap token count
  const b = report.bootstrap_tokens;
  lines.push('');
  lines.push(`1. Bootstrap Token Count (ceiling <= ${b.budget_ceiling} tokens)`);
  if (b.overall.count === 0) {
    lines.push('   (no bootstrap samples in window)');
  } else {
    lines.push(
      `   overall:      n=${b.overall.count} | avg=${b.overall.avg} | p50=${b.overall.p50} | p95=${b.overall.p95} | max=${b.overall.max} | <=${b.budget_ceiling}: ${pct(b.overall.within_budget_rate)} (${b.overall.within_budget_count}/${b.overall.count})`,
    );
    for (const row of b.by_agent) {
      lines.push(
        `   ${row.agent.padEnd(13)} n=${row.count} | avg=${row.avg} | p50=${row.p50} | p95=${row.p95} | max=${row.max} | <=${b.budget_ceiling}: ${pct(row.within_budget_rate)}`,
      );
    }
  }

  // 2. Daemon latency & errors
  const d = report.daemon_latency;
  lines.push('');
  lines.push('2. Daemon RPC Latency (ms) & Error Rate');
  if (d.overall.count === 0) {
    lines.push('   (no daemon RPC samples in window)');
  } else {
    lines.push(
      `   overall:      n=${d.overall.count} | err=${pct(d.overall.error_rate)} (${d.overall.error_count}) | avg=${d.overall.avg_ms}ms | p50=${d.overall.p50_ms}ms | p95=${d.overall.p95_ms}ms | max=${d.overall.max_ms}ms`,
    );
    for (const op of d.by_method) {
      lines.push(
        `   ${op.method.padEnd(20)} n=${op.count} | err=${pct(op.error_rate)} | avg=${op.avg_ms}ms | p50=${op.p50_ms}ms | p95=${op.p95_ms}ms | max=${op.max_ms}ms`,
      );
    }
  }

  // 3. Sync conflict rate
  const s = report.sync_conflicts;
  lines.push('');
  lines.push('3. Sync Conflict Rate');
  if (s.sync_runs === 0) {
    lines.push('   (no sync runs recorded in window)');
  } else {
    lines.push(
      `   runs=${s.sync_runs} | conflict_rate=${pct(s.conflict_rate)} (${s.pushed_conflicts}/${s.total_pushes_for_conflict_rate} contested vs accepted)`,
    );
    lines.push(
      `   ACCEPTED=${s.pushed_accepted} | CONFLICT_CONTESTED=${s.pushed_conflicts} | ALREADY_PROCESSED=${s.pushed_already_processed} | FAILED=${s.pushed_failed} | PULLED=${s.pulled_events}`,
    );
    lines.push(
      `   revocations: UNAUTHORIZED_REVOKED=${s.revoked_unauthorized_count} | LEASE_REVOKED=${s.revoked_lease_count}`,
    );
  }

  // 4. MemoryReceipt reuse
  const r = report.receipt_reuse;
  lines.push('');
  lines.push('4. MemoryReceipt Reuse');
  if (r.total_receipts === 0) {
    lines.push('   (no opted-in bootstrap receipts recorded in window)');
  } else {
    lines.push(
      `   receipts=${r.total_receipts} (sessions=${r.unique_sessions}) | with_items=${pct(r.receipt_injection_rate)} (${r.receipts_with_items}/${r.total_receipts})`,
    );
    lines.push(
      `   injections=${r.total_item_injections} | unique_items=${r.unique_injected_items} | item_reuse=${pct(r.item_reuse_rate)} (${r.reused_items_count}/${r.unique_injected_items})`,
    );
    lines.push(
      `   multi_session_reuse=${pct(r.multi_session_reuse_rate)} (${r.multi_session_reused_items}/${r.unique_injected_items}) | cross_agent_reused=${r.cross_agent_reused_items}`,
    );
  }

  if (report.warnings.length > 0) {
    lines.push('');
    lines.push('Alerts:');
    for (const warn of report.warnings) {
      const badge = warn.severity === 'critical' ? '[CRITICAL]' : '[WARN]';
      lines.push(`  ${badge} (${warn.code}) ${warn.message}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

function buildEmptyMetricsOutput(
  telemetryEnabled: boolean,
  configWarning: string | null,
  since: string,
  until: string,
  asOf: string,
): MetricsSummaryOutput {
  return {
    as_of: asOf,
    telemetry_enabled: telemetryEnabled,
    local_only: true,
    phone_home: false,
    config_warning: configWarning,
    since,
    until,
    total_events_in_window: 0,
    bootstrap_tokens: {
      budget_ceiling: BOOTSTRAP_MAX_TOKENS,
      overall: {
        count: 0,
        avg: 0,
        p50: 0,
        p95: 0,
        max: 0,
        within_budget_count: 0,
        within_budget_rate: 0,
        near_ceiling_count: 0,
      },
      by_agent: [],
    },
    daemon_latency: {
      overall: {
        count: 0,
        error_count: 0,
        error_rate: 0,
        avg_ms: 0,
        p50_ms: 0,
        p95_ms: 0,
        max_ms: 0,
        error_codes: {},
      },
      by_method: [],
    },
    sync_conflicts: {
      sync_runs: 0,
      pushed_accepted: 0,
      pushed_conflicts: 0,
      pushed_already_processed: 0,
      pushed_failed: 0,
      pulled_events: 0,
      total_pushes_for_conflict_rate: 0,
      conflict_rate: 0,
      revoked_unauthorized_count: 0,
      revoked_lease_count: 0,
    },
    receipt_reuse: {
      total_receipts: 0,
      unique_sessions: 0,
      receipts_with_items: 0,
      receipt_injection_rate: 0,
      total_item_injections: 0,
      unique_injected_items: 0,
      reused_items_count: 0,
      item_reuse_rate: 0,
      multi_session_reused_items: 0,
      multi_session_reuse_rate: 0,
      cross_agent_reused_items: 0,
    },
    warnings: [],
  };
}

export interface RunMetricsCommandOptions {
  readonly now?: () => Date;
}

export async function runMetricsCommand(
  args: readonly string[],
  io: CliIo,
  options: RunMetricsCommandOptions = {},
): Promise<CliExitCode> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        since: { type: 'string' },
        until: { type: 'string' },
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
      `Invalid arguments for "mb metrics": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    io.stderr(METRICS_HELP);
    return EXIT_USAGE;
  }

  const values = parsed.values;
  if (values['help'] === true) {
    io.stdout(METRICS_HELP);
    return EXIT_OK;
  }

  const jsonOutput = values['json'] === true;
  const nowDate = (options.now ?? (() => new Date()))();
  const sinceRaw = typeof values['since'] === 'string' ? values['since'] : TELEMETRY_DEFAULT_WINDOW;
  const untilRaw = typeof values['until'] === 'string' ? values['until'] : undefined;

  const windowRes = resolveSummaryWindow({
    since: sinceRaw,
    until: untilRaw,
    now: nowDate,
  });
  if (!windowRes.ok) {
    io.stderr(`${windowRes.error.message}\n`);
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

    const res = await callDaemonMetricsSummary(socketPath, tokenRes.value, {
      since: windowRes.value.since,
      until: windowRes.value.until,
    });
    if (!res.ok) {
      return emitError(io, jsonOutput, res.error.remoteCode ?? res.error.code, res.error.message);
    }

    if (jsonOutput) {
      io.stdout(`${JSON.stringify({ ok: true, mode: 'daemon-uds', ...res.value }, null, 2)}\n`);
    } else {
      io.stdout(formatMetricsHuman('daemon-uds', res.value));
    }
    return EXIT_OK;
  }

  // Offline fallback when Daemon is not running
  const loaded = await loadTelemetryConfig(defaults.telemetryConfigPath);
  const dbExists = await fileExists(dbPath);
  const asOf = nowDate.toISOString();

  if (!dbExists) {
    const empty = buildEmptyMetricsOutput(
      loaded.config.enabled,
      loaded.warning,
      windowRes.value.since,
      windowRes.value.until,
      asOf,
    );
    if (jsonOutput) {
      io.stdout(`${JSON.stringify({ ok: true, mode: 'offline', ...empty }, null, 2)}\n`);
    } else {
      io.stdout(formatMetricsHuman('offline', empty));
    }
    return EXIT_OK;
  }

  const opened = LocalStorage.open({ vaultDir, dbPath });
  if (!opened.ok) {
    return emitError(io, jsonOutput, opened.error.code, opened.error.message);
  }
  try {
    const summaryRes = computeMetricsSummary({
      storage: opened.value,
      telemetryEnabled: loaded.config.enabled,
      configWarning: loaded.warning,
      since: windowRes.value.since,
      until: windowRes.value.until,
      asOf,
    });
    if (!summaryRes.ok) {
      return emitError(io, jsonOutput, summaryRes.error.code, summaryRes.error.message);
    }

    if (jsonOutput) {
      io.stdout(`${JSON.stringify({ ok: true, mode: 'offline', ...summaryRes.value }, null, 2)}\n`);
    } else {
      io.stdout(formatMetricsHuman('offline', summaryRes.value));
    }
    return EXIT_OK;
  } finally {
    opened.value.close();
  }
}
