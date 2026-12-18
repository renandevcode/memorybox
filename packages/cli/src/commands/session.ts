import * as path from 'node:path';
import { parseArgs } from 'node:util';
import {
  ClientKindSchema,
  UlidSchema,
  type ClientKind,
  type SessionTaintState,
} from '@memorybox/core';
import { resolveDaemonPaths } from '../setup/index.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';
import {
  callDaemonSessionStatus,
  callDaemonSessionTaint,
  callDaemonSessionUntaint,
  isDaemonSocketActive,
  resolveCliToken,
} from '../uds-client.js';

const SESSION_HELP = `Usage: mb session <status|taint|untaint> [options]

Inspect or manage session taint status on the active local Daemon.
Clearing taint ("untaint") is restricted to authenticated human CLI sessions.

Subcommands:
  status     Show taint status of active daemon sessions
  taint      Mark an agent session as tainted (blocks shared project/org writes)
  untaint    Clear taint status for a session (out-of-band human confirmation)

Options:
      --agent <kind>       Filter/target by client kind (claude-code | codex | antigravity | cli)
      --token-id <ulid>    Filter/target by specific session token ULID
      --all                Clear taint on all tainted sessions (untaint only)
      --reason <text>      Reason for tainting (required for taint; optional for untaint)
      --source <text>      Source label for taint (taint only, e.g. external:web)
      --base-dir <dir>     Memory Box base directory (default: ~/.memorybox)
      --socket <path>      Daemon Unix Domain Socket path
      --token-file <path>  CLI token file for Daemon UDS authentication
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

function formatSessionLines(sessions: readonly SessionTaintState[]): string[] {
  if (sessions.length === 0) {
    return ['  (no active sessions matched)'];
  }
  return sessions.map((session) => {
    const status = session.tainted ? 'TAINTED' : 'clean';
    const detail = session.tainted
      ? ` | since=${session.tainted_at ?? 'unknown'} | reason=${session.taint_reason ?? 'unspecified'}${session.taint_source !== null ? ` | source=${session.taint_source}` : ''}`
      : '';
    return `  [${status}] ${session.client_kind} (${session.token_id})${detail}`;
  });
}

function parseClientKindFlag(raw: string): ClientKind | null {
  const parsed = ClientKindSchema.safeParse(raw.trim());
  return parsed.success ? parsed.data : null;
}

export async function runSessionCommand(args: readonly string[], io: CliIo): Promise<CliExitCode> {
  const [subcommand, ...rest] = args;

  if (
    subcommand === undefined ||
    subcommand === '-h' ||
    subcommand === '--help' ||
    subcommand === 'help'
  ) {
    io.stdout(SESSION_HELP);
    return EXIT_OK;
  }

  if (subcommand !== 'status' && subcommand !== 'taint' && subcommand !== 'untaint') {
    io.stderr(`Unknown session subcommand: "${subcommand}"\n\n${SESSION_HELP}`);
    return EXIT_USAGE;
  }

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: false,
      options: {
        agent: { type: 'string' },
        'token-id': { type: 'string' },
        all: { type: 'boolean', default: false },
        reason: { type: 'string' },
        source: { type: 'string' },
        'base-dir': { type: 'string' },
        socket: { type: 'string' },
        'token-file': { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    io.stderr(
      `Invalid arguments for "mb session ${subcommand}": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    io.stderr(SESSION_HELP);
    return EXIT_USAGE;
  }

  const values = parsed.values;
  if (values['help'] === true) {
    io.stdout(SESSION_HELP);
    return EXIT_OK;
  }

  const jsonOutput = values['json'] === true;

  let clientKind: ClientKind | undefined;
  if (typeof values['agent'] === 'string') {
    const parsedKind = parseClientKindFlag(values['agent']);
    if (parsedKind === null) {
      io.stderr(
        `Invalid --agent value "${values['agent']}": expected "claude-code", "codex", "antigravity", or "cli".\n`,
      );
      return EXIT_USAGE;
    }
    clientKind = parsedKind;
  }

  let tokenId: string | undefined;
  if (typeof values['token-id'] === 'string') {
    const parsedTokenId = UlidSchema.safeParse(values['token-id'].trim());
    if (!parsedTokenId.success) {
      io.stderr(
        `Invalid --token-id value "${values['token-id']}": expected a valid 26-char ULID.\n`,
      );
      return EXIT_USAGE;
    }
    tokenId = parsedTokenId.data;
  }

  const allFlag = values['all'] === true;
  const reason =
    typeof values['reason'] === 'string' && values['reason'].trim().length > 0
      ? values['reason'].trim()
      : undefined;
  const source =
    typeof values['source'] === 'string' && values['source'].trim().length > 0
      ? values['source'].trim()
      : undefined;

  if (subcommand === 'taint') {
    if (clientKind === undefined && tokenId === undefined) {
      io.stderr('Usage error: "mb session taint" requires --agent <kind> or --token-id <ulid>.\n');
      return EXIT_USAGE;
    }
    if (reason === undefined) {
      io.stderr('Usage error: "mb session taint" requires --reason "<text>".\n');
      return EXIT_USAGE;
    }
    if (reason.length > 500) {
      io.stderr('Invalid --reason: maximum length is 500 characters.\n');
      return EXIT_USAGE;
    }
    if (source !== undefined && source.length > 200) {
      io.stderr('Invalid --source: maximum length is 200 characters.\n');
      return EXIT_USAGE;
    }
  }

  if (subcommand === 'untaint') {
    if (!allFlag && clientKind === undefined && tokenId === undefined) {
      io.stderr(
        'Usage error: "mb session untaint" requires --agent <kind>, --token-id <ulid>, or --all.\n',
      );
      return EXIT_USAGE;
    }
    if (reason !== undefined && reason.length > 500) {
      io.stderr('Invalid --reason: maximum length is 500 characters.\n');
      return EXIT_USAGE;
    }
  }

  const baseDirFlag = typeof values['base-dir'] === 'string' ? values['base-dir'] : undefined;
  const socketFlag = typeof values['socket'] === 'string' ? values['socket'] : undefined;
  const tokenFileFlag = typeof values['token-file'] === 'string' ? values['token-file'] : undefined;

  const defaultPaths = resolveDaemonPaths(io, { baseDirFlag });
  const socketPath =
    socketFlag !== undefined ? path.resolve(io.cwd, socketFlag) : defaultPaths.socketPath;

  if (!(await isDaemonSocketActive(socketPath))) {
    return emitError(
      io,
      jsonOutput,
      'DAEMON_NOT_RUNNING',
      `Daemon is not running at "${socketPath}". Session taint state is managed by the active Daemon.`,
    );
  }

  const defaultTokenFile = path.join(path.dirname(socketPath), 'cli.token');
  const tokenResult = await resolveCliToken({
    explicitTokenFile: tokenFileFlag,
    defaultTokenFile,
    cwd: io.cwd,
    env: io.env,
  });
  if (!tokenResult.ok) {
    return emitError(io, jsonOutput, tokenResult.error.code, tokenResult.error.message);
  }

  if (subcommand === 'status') {
    const result = await callDaemonSessionStatus(socketPath, tokenResult.value, {
      ...(tokenId !== undefined ? { token_id: tokenId } : {}),
      ...(clientKind !== undefined ? { client_kind: clientKind } : {}),
    });
    if (!result.ok) {
      return emitError(
        io,
        jsonOutput,
        result.error.remoteCode ?? result.error.code,
        result.error.message,
      );
    }

    if (jsonOutput) {
      io.stdout(`${JSON.stringify({ ok: true, result: result.value }, null, 2)}\n`);
    } else {
      const lines = [
        `Session taint status (${result.value.sessions.length} session(s)):`,
        ...formatSessionLines(result.value.sessions),
      ];
      io.stdout(`${lines.join('\n')}\n`);
    }
    return EXIT_OK;
  }

  if (subcommand === 'taint') {
    const result = await callDaemonSessionTaint(socketPath, tokenResult.value, {
      ...(tokenId !== undefined ? { token_id: tokenId } : {}),
      ...(clientKind !== undefined ? { client_kind: clientKind } : {}),
      reason: reason!,
      ...(source !== undefined ? { source } : {}),
    });
    if (!result.ok) {
      return emitError(
        io,
        jsonOutput,
        result.error.remoteCode ?? result.error.code,
        result.error.message,
      );
    }

    if (jsonOutput) {
      io.stdout(`${JSON.stringify({ ok: true, result: result.value }, null, 2)}\n`);
    } else {
      const lines = [
        `Marked ${result.value.sessions.length} session(s) as tainted:`,
        ...formatSessionLines(result.value.sessions),
      ];
      io.stdout(`${lines.join('\n')}\n`);
    }
    return EXIT_OK;
  }

  const result = await callDaemonSessionUntaint(socketPath, tokenResult.value, {
    ...(tokenId !== undefined ? { token_id: tokenId } : {}),
    ...(clientKind !== undefined ? { client_kind: clientKind } : {}),
    ...(allFlag ? { all: true } : {}),
    ...(reason !== undefined ? { reason } : {}),
  });
  if (!result.ok) {
    return emitError(
      io,
      jsonOutput,
      result.error.remoteCode ?? result.error.code,
      result.error.message,
    );
  }

  if (jsonOutput) {
    io.stdout(`${JSON.stringify({ ok: true, result: result.value }, null, 2)}\n`);
  } else {
    const lines = [
      `Cleared taint on ${result.value.cleared_count} session(s):`,
      ...formatSessionLines(result.value.sessions),
    ];
    io.stdout(`${lines.join('\n')}\n`);
  }
  return EXIT_OK;
}
