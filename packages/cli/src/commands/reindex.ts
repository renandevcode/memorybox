import * as path from 'node:path';
import { parseArgs } from 'node:util';
import type { ReindexOutput } from '@memorybox/core';
import { getDefaultDaemonPaths } from '@memorybox/daemon';
import { LocalStorage } from '@memorybox/storage-local';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';
import { callDaemonReindex, isDaemonSocketActive, resolveCliToken } from '../uds-client.js';

const REINDEX_HELP = `Usage: mb reindex [options]

Rebuild the local SQLite FTS5 index from canonical Markdown files in the
personal vault. Delegates via UDS when the local Daemon is running (Invariant 1),
or runs directly offline when the Daemon is stopped.

Options:
      --base-dir <dir>     Memory Box base directory (default: ~/.memorybox)
      --vault <dir>        Personal vault directory override (offline mode unless --socket set)
      --db <file>          SQLite database file override (offline mode unless --socket set)
      --socket <path>      Daemon Unix Domain Socket path
      --token-file <file>  CLI auth token file (0600) for delegating to running Daemon
      --strict-hash        Fail files whose frontmatter content_hash drifts from body
      --fail-on-error      Abort reindex if any Markdown file fails validation
      --json               Print machine-readable JSON output
  -h, --help               Show this help message
`;

function formatHumanReindex(mode: 'daemon-uds' | 'offline', report: ReindexOutput): string {
  const lines = [
    `Reindex (${mode}) completed in ${report.duration_ms}ms`,
    `  indexed: ${report.indexed_count}, skipped: ${report.skipped_count}, hash_drift: ${report.hash_drift_files.length}`,
  ];

  if (report.hash_drift_files.length > 0) {
    lines.push(`  hash drift files: ${report.hash_drift_files.join(', ')}`);
  }

  for (const entry of report.errors) {
    lines.push(`  error [${entry.code}] ${entry.relative_path}: ${entry.message}`);
  }

  return `${lines.join('\n')}\n`;
}

export async function runReindexCommand(args: readonly string[], io: CliIo): Promise<CliExitCode> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        'base-dir': { type: 'string' },
        vault: { type: 'string' },
        db: { type: 'string' },
        socket: { type: 'string' },
        'token-file': { type: 'string' },
        'strict-hash': { type: 'boolean', default: false },
        'fail-on-error': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    io.stderr(
      `Invalid arguments for "mb reindex": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    io.stderr(REINDEX_HELP);
    return EXIT_USAGE;
  }

  const values = parsed.values;
  if (values['help'] === true) {
    io.stdout(REINDEX_HELP);
    return EXIT_OK;
  }

  const jsonOutput = values['json'] === true;
  const strictHash = values['strict-hash'] === true;
  const failOnError = values['fail-on-error'] === true;

  const baseDirFlag = typeof values['base-dir'] === 'string' ? values['base-dir'] : undefined;
  const vaultFlag = typeof values['vault'] === 'string' ? values['vault'] : undefined;
  const dbFlag = typeof values['db'] === 'string' ? values['db'] : undefined;
  const socketFlag = typeof values['socket'] === 'string' ? values['socket'] : undefined;
  const tokenFileFlag = typeof values['token-file'] === 'string' ? values['token-file'] : undefined;

  const resolvedBaseDir = baseDirFlag !== undefined ? path.resolve(io.cwd, baseDirFlag) : undefined;
  const defaults = getDefaultDaemonPaths(resolvedBaseDir);

  const vaultDir = vaultFlag !== undefined ? path.resolve(io.cwd, vaultFlag) : defaults.vaultDir;
  const dbPath = dbFlag !== undefined ? path.resolve(io.cwd, dbFlag) : defaults.dbPath;
  const socketPath =
    socketFlag !== undefined ? path.resolve(io.cwd, socketFlag) : defaults.socketPath;

  // Probe the Daemon UDS unless the user explicitly passed custom --vault/--db without --socket.
  const hasExplicitVaultOrDb = vaultFlag !== undefined || dbFlag !== undefined;
  const shouldProbeDaemon = socketFlag !== undefined || !hasExplicitVaultOrDb;

  if (shouldProbeDaemon && (await isDaemonSocketActive(socketPath))) {
    // Invariant 1: Never open SQLite directly while the Daemon owns the writer lock.
    const defaultTokenFile = path.join(path.dirname(socketPath), 'cli.token');
    const tokenResult = await resolveCliToken({
      explicitTokenFile: tokenFileFlag,
      defaultTokenFile,
      cwd: io.cwd,
      env: io.env,
    });

    if (!tokenResult.ok) {
      const message = `Daemon is running at "${socketPath}" (Invariant 1 forbids opening SQLite directly). Provide a valid CLI token via --token-file / MEMORYBOX_TOKEN_FILE or stop the daemon first. (${tokenResult.error.message})`;
      if (jsonOutput) {
        io.stderr(
          `${JSON.stringify({
            ok: false,
            error: { code: tokenResult.error.code, message },
          })}\n`,
        );
      } else {
        io.stderr(`[${tokenResult.error.code}] ${message}\n`);
      }
      return EXIT_FAILURE;
    }

    const remoteResult = await callDaemonReindex(socketPath, tokenResult.value, {
      strict_hash: strictHash,
      fail_on_error: failOnError,
    });

    if (!remoteResult.ok) {
      if (jsonOutput) {
        io.stderr(
          `${JSON.stringify({
            ok: false,
            error: {
              code: remoteResult.error.remoteCode ?? remoteResult.error.code,
              message: remoteResult.error.message,
            },
          })}\n`,
        );
      } else {
        io.stderr(`${remoteResult.error.message}\n`);
      }
      return EXIT_FAILURE;
    }

    if (jsonOutput) {
      io.stdout(
        `${JSON.stringify({ ok: true, mode: 'daemon-uds', report: remoteResult.value }, null, 2)}\n`,
      );
    } else {
      io.stdout(formatHumanReindex('daemon-uds', remoteResult.value));
    }
    return EXIT_OK;
  }

  // Offline mode: Daemon is not running on target socket.
  const opened = LocalStorage.open({ vaultDir, dbPath });
  if (!opened.ok) {
    if (jsonOutput) {
      io.stderr(
        `${JSON.stringify({
          ok: false,
          error: { code: opened.error.code, message: opened.error.message },
        })}\n`,
      );
    } else {
      io.stderr(`[${opened.error.code}] ${opened.error.message}\n`);
    }
    return EXIT_FAILURE;
  }

  try {
    const reindexResult = await opened.value.reindex({ strictHash, failOnError });
    if (!reindexResult.ok) {
      if (jsonOutput) {
        io.stderr(
          `${JSON.stringify({
            ok: false,
            error: { code: reindexResult.error.code, message: reindexResult.error.message },
          })}\n`,
        );
      } else {
        io.stderr(`[${reindexResult.error.code}] ${reindexResult.error.message}\n`);
      }
      return EXIT_FAILURE;
    }

    const payload: ReindexOutput = {
      indexed_count: reindexResult.value.indexedCount,
      skipped_count: reindexResult.value.skippedCount,
      hash_drift_files: [...reindexResult.value.hashDriftFiles],
      errors: reindexResult.value.errors.map((entry) => ({
        relative_path: entry.relativePath,
        code: entry.code,
        message: entry.message,
      })),
      duration_ms: reindexResult.value.durationMs,
    };

    if (jsonOutput) {
      io.stdout(`${JSON.stringify({ ok: true, mode: 'offline', report: payload }, null, 2)}\n`);
    } else {
      io.stdout(formatHumanReindex('offline', payload));
    }

    return EXIT_OK;
  } finally {
    opened.value.close();
  }
}
