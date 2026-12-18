import * as path from 'node:path';
import { parseArgs } from 'node:util';
import {
  getDaemonStatus,
  resolveClientTokenPath,
  resolveDaemonBinPath,
  resolveDaemonPaths,
  startDaemonProcess,
  stopDaemonProcess,
} from '../setup/index.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';
import { resolveCliToken } from '../uds-client.js';

const DAEMON_HELP = `Usage: mb daemon <start|stop|status> [options]

Manage the single local Memory Box Daemon process (PID file, UDS socket 0600,
orphan socket/PID cleanup, and health inspection).

Subcommands:
  start      Start the local Daemon in the background (idempotent)
  stop       Gracefully stop the running Daemon via SIGTERM
  status     Inspect Daemon process, socket permissions, and UDS health

Options:
      --base-dir <dir>     Memory Box base directory (default: ~/.memorybox)
      --home <dir>         Home directory override (default: $HOME)
      --vault <dir>        Personal vault directory override
      --db <file>          SQLite database file override
      --socket <path>      Unix Domain Socket path override
      --token-file <file>  CLI auth token file override (0600)
      --node-bin <path>    Override Node.js executable path
      --daemon-bin <path>  Override memorybox-daemon entrypoint path
      --timeout <ms>       Start/stop wait timeout in ms (default: 5000)
      --json               Print machine-readable JSON output
  -h, --help               Show this help message
`;

function emitError(io: CliIo, jsonOutput: boolean, code: string, message: string): CliExitCode {
  if (jsonOutput) {
    io.stderr(`${JSON.stringify({ ok: false, error: { code, message } })}\n`);
  } else {
    io.stderr(`[${code}] ${message}\n`);
  }
  return EXIT_FAILURE;
}

export async function runDaemonCommand(args: readonly string[], io: CliIo): Promise<CliExitCode> {
  const [subcommand, ...rest] = args;

  if (
    subcommand === undefined ||
    subcommand === '-h' ||
    subcommand === '--help' ||
    subcommand === 'help'
  ) {
    io.stdout(DAEMON_HELP);
    return EXIT_OK;
  }

  if (subcommand !== 'start' && subcommand !== 'stop' && subcommand !== 'status') {
    io.stderr(`Unknown daemon subcommand: "${subcommand}"\n\n${DAEMON_HELP}`);
    return EXIT_USAGE;
  }

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...rest],
      strict: true,
      allowPositionals: false,
      options: {
        'base-dir': { type: 'string' },
        home: { type: 'string' },
        vault: { type: 'string' },
        db: { type: 'string' },
        socket: { type: 'string' },
        'token-file': { type: 'string' },
        'node-bin': { type: 'string' },
        'daemon-bin': { type: 'string' },
        timeout: { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    io.stderr(
      `Invalid arguments for "mb daemon ${subcommand}": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    io.stderr(DAEMON_HELP);
    return EXIT_USAGE;
  }

  const values = parsed.values;
  if (values['help'] === true) {
    io.stdout(DAEMON_HELP);
    return EXIT_OK;
  }

  const jsonOutput = values['json'] === true;
  const homeFlag = typeof values['home'] === 'string' ? values['home'] : undefined;
  const baseDirFlag = typeof values['base-dir'] === 'string' ? values['base-dir'] : undefined;
  const defaults = resolveDaemonPaths(io, { baseDirFlag, homeFlag });

  const vaultDir =
    typeof values['vault'] === 'string' ? path.resolve(io.cwd, values['vault']) : defaults.vaultDir;
  const dbPath =
    typeof values['db'] === 'string' ? path.resolve(io.cwd, values['db']) : defaults.dbPath;
  const socketPath =
    typeof values['socket'] === 'string'
      ? path.resolve(io.cwd, values['socket'])
      : defaults.socketPath;
  const runDir = path.dirname(socketPath);
  const pidFilePath = path.join(runDir, 'daemon.pid');
  const logFilePath = path.join(runDir, 'daemon.log');
  const tokenStorePath = path.join(runDir, 'tokens.json');
  const tokenFileFlag = typeof values['token-file'] === 'string' ? values['token-file'] : undefined;

  let timeoutMs = 5_000;
  if (typeof values['timeout'] === 'string') {
    const parsedTimeout = Number(values['timeout']);
    if (!Number.isInteger(parsedTimeout) || parsedTimeout < 200 || parsedTimeout > 60_000) {
      io.stderr(`Invalid --timeout value "${values['timeout']}" (expected integer 200..60000)\n`);
      return EXIT_USAGE;
    }
    timeoutMs = parsedTimeout;
  }

  if (subcommand === 'start') {
    const nodeBin =
      typeof values['node-bin'] === 'string' && values['node-bin'].trim().length > 0
        ? path.resolve(io.cwd, values['node-bin'])
        : process.execPath;
    const daemonBin = resolveDaemonBinPath(
      io.cwd,
      typeof values['daemon-bin'] === 'string' ? values['daemon-bin'] : undefined,
    );

    const started = await startDaemonProcess({
      baseDir: defaults.baseDir,
      vaultDir,
      dbPath,
      socketPath,
      tokenStorePath,
      pidFilePath,
      logFilePath,
      nodeBin,
      daemonBin,
      env: io.env,
      timeoutMs,
    });

    if (!started.ok) {
      return emitError(io, jsonOutput, started.error.code, started.error.message);
    }

    if (jsonOutput) {
      io.stdout(`${JSON.stringify({ ok: true, ...started.value }, null, 2)}\n`);
    } else if (started.value.action === 'already_running') {
      io.stdout(
        `Memory Box Daemon is already running${started.value.pid !== null ? ` (pid=${started.value.pid})` : ''} at ${started.value.socketPath}\n`,
      );
    } else {
      io.stdout(
        `Memory Box Daemon started (pid=${String(started.value.pid)}) at ${started.value.socketPath}${started.value.cleanedOrphans ? ' (cleaned orphan socket/pid)' : ''}\n`,
      );
    }
    return EXIT_OK;
  }

  const cliTokenResult = await resolveCliToken({
    explicitTokenFile: tokenFileFlag,
    defaultTokenFile: resolveClientTokenPath(runDir, 'cli'),
    cwd: io.cwd,
    env: io.env,
  });
  const cliToken = cliTokenResult.ok ? cliTokenResult.value : null;

  if (subcommand === 'stop') {
    const stopped = await stopDaemonProcess({
      socketPath,
      pidFilePath,
      cliToken,
      timeoutMs,
    });
    if (!stopped.ok) {
      return emitError(io, jsonOutput, stopped.error.code, stopped.error.message);
    }

    if (jsonOutput) {
      io.stdout(`${JSON.stringify({ ok: true, ...stopped.value }, null, 2)}\n`);
    } else if (stopped.value.action === 'already_stopped') {
      io.stdout(
        `Memory Box Daemon is already stopped${stopped.value.cleanedOrphans ? ' (cleaned orphan socket/pid)' : ''}.\n`,
      );
    } else {
      io.stdout(`Memory Box Daemon stopped (pid=${String(stopped.value.pid)}).\n`);
    }
    return EXIT_OK;
  }

  // status
  const status = await getDaemonStatus({
    socketPath,
    pidFilePath,
    cliToken,
  });

  if (jsonOutput) {
    io.stdout(`${JSON.stringify({ ok: true, status }, null, 2)}\n`);
  } else {
    const lines = [
      `Memory Box Daemon: ${status.running ? 'RUNNING' : 'STOPPED'}`,
      `  socket: ${status.socketPath} (${status.socketExists ? `mode=${status.socketModeOctal ?? 'unknown'}` : 'not present'})`,
      `  pid: ${status.pid !== null ? String(status.pid) : 'none'}${status.pidFileStale ? ' (stale pid file)' : ''}`,
    ];
    if (status.health !== null) {
      lines.push(
        `  uptime: ${status.health.uptime_ms}ms`,
        `  sqlite: journal_mode=${status.health.sqlite_pragmas.journal_mode}, quick_check=${status.health.sqlite_integrity?.quick_check_ok ? 'ok' : 'unknown'}, fts5=${status.health.sqlite_integrity?.fts5_ready ? 'ready' : 'unknown'}`,
      );
    } else if (status.healthError !== null) {
      lines.push(`  health: ${status.healthError}`);
    }
    io.stdout(`${lines.join('\n')}\n`);
  }

  return status.running ? EXIT_OK : EXIT_FAILURE;
}
