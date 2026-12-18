import * as path from 'node:path';
import { parseArgs } from 'node:util';
import {
  CLI_NOTE_MAX_TEXT_LENGTH,
  EPISTEMIC_TYPES,
  EpistemicTypeSchema,
  SCOPES,
  ScopeSchema,
  type CliNoteOutput,
  type EpistemicType,
  type Scope,
} from '@memorybox/core';
import { resolveDaemonPaths } from '../setup/index.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';
import { callDaemonCliNote, isDaemonSocketActive, resolveCliToken } from '../uds-client.js';

const MAX_NOTE_STDIN_BYTES = CLI_NOTE_MAX_TEXT_LENGTH * 4 + 1024;
const STDIN_READ_TIMEOUT_MS = 2_000;

const NOTE_HELP = `Usage: mb note [options] "<text>"
       printf '%s' "<text>" | mb note [options]

Capture a quick note in <= 2 seconds without opening an editor or calling an LLM.
Routes exclusively through the local Daemon UDS (Invariant 1) and runs the secret
scanner before persisting anything.

Default classification:
  personal scope   -> active immediately (canonical Markdown 0600 + SQLite FTS5)
  --team / project -> quarantined as proposed (enqueued in sync_outbox when tenant is set)
  --scope org      -> quarantined as proposed (enqueued in sync_outbox when tenant is set)

Options:
      --team                   Shorthand for --scope project (quarantined team proposal)
      --scope <scope>          Target scope: ${SCOPES.join(' | ')} (default: personal)
  -t, --type <epistemic_type>  ${EPISTEMIC_TYPES.join(' | ')} (default: observation)
      --title <text>           Optional explicit title (auto-derived from first line if omitted)
      --path <relpath>         Related file path (repeatable)
      --project <id>           Explicit project_id (default: current Git repo id when applicable)
      --repo <dir>             Repository directory for Git context (default: current directory)
      --source <ref>           Provenance source_ref override (default: cli:note)
      --tenant-id <id>         Corporate tenant_id override (for shared scope outbox)
      --base-dir <dir>         Memory Box base directory (default: ~/.memorybox)
      --socket <path>          Daemon Unix Domain Socket path
      --token-file <file>      CLI auth token file (0600)
      --json                   Print machine-readable JSON output
  -h, --help                   Show this help message
`;

function emitError(
  io: CliIo,
  jsonOutput: boolean,
  code: string,
  message: string,
  exitCode: CliExitCode = EXIT_FAILURE,
): CliExitCode {
  if (jsonOutput) {
    io.stderr(`${JSON.stringify({ ok: false, error: { code, message } })}\n`);
  } else {
    io.stderr(`[${code}] ${message}\n`);
  }
  return exitCode;
}

async function readNoteStdin(
  io: CliIo,
): Promise<{ readonly text: string; readonly truncated: boolean }> {
  if (io.readStdin !== undefined) {
    const raw = await io.readStdin();
    return {
      text: raw,
      truncated: raw.length > CLI_NOTE_MAX_TEXT_LENGTH,
    };
  }

  if (process.stdin.isTTY) {
    return { text: '', truncated: false };
  }

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;
    let settled = false;

    const cleanup = (): void => {
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onError);
      process.stdin.pause();
    };

    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve({
        text: Buffer.concat(chunks).toString('utf8'),
        truncated,
      });
    };

    const onData = (chunk: Buffer | string): void => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      const remaining = MAX_NOTE_STDIN_BYTES - totalBytes;
      if (remaining > 0) {
        chunks.push(buf.subarray(0, remaining));
        totalBytes += Math.min(buf.length, remaining);
      }
      if (buf.length > remaining || totalBytes >= MAX_NOTE_STDIN_BYTES) {
        truncated = true;
        finish();
      }
    };

    const onEnd = (): void => {
      finish();
    };

    const onError = (): void => {
      finish();
    };

    const timer = setTimeout(finish, STDIN_READ_TIMEOUT_MS);
    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
    process.stdin.once('error', onError);
    process.stdin.resume();
  });
}

function formatHumanNoteOutput(result: CliNoteOutput): string {
  if (result.scope === 'personal') {
    return `Saved personal ${result.epistemic_type} ${result.id}: "${result.title}" (active)\n`;
  }

  const nextAction = result.queued_for_sync
    ? 'quarantined; queued for "mb sync"'
    : 'quarantined; run "mb review" to approve';
  return `Proposed ${result.scope} ${result.epistemic_type} ${result.id}: "${result.title}" (${nextAction})\n`;
}

export async function runNoteCommand(args: readonly string[], io: CliIo): Promise<CliExitCode> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: {
        team: { type: 'boolean', default: false },
        scope: { type: 'string' },
        type: { type: 'string', short: 't' },
        title: { type: 'string' },
        path: { type: 'string', multiple: true },
        project: { type: 'string' },
        repo: { type: 'string' },
        source: { type: 'string' },
        'tenant-id': { type: 'string' },
        'base-dir': { type: 'string' },
        socket: { type: 'string' },
        'token-file': { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    io.stderr(
      `Invalid arguments for "mb note": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    io.stderr(NOTE_HELP);
    return EXIT_USAGE;
  }

  const values = parsed.values;
  if (values['help'] === true) {
    io.stdout(NOTE_HELP);
    return EXIT_OK;
  }

  const jsonOutput = values['json'] === true;
  const teamFlag = values['team'] === true;
  const rawScope = typeof values['scope'] === 'string' ? values['scope'].trim() : undefined;

  let scope: Scope = teamFlag ? 'project' : 'personal';
  if (rawScope !== undefined) {
    const scopeParsed = ScopeSchema.safeParse(rawScope);
    if (!scopeParsed.success) {
      return emitError(
        io,
        jsonOutput,
        'INVALID_REQUEST',
        `Invalid --scope "${rawScope}". Expected one of: ${SCOPES.join(', ')}`,
        EXIT_USAGE,
      );
    }
    if (teamFlag && scopeParsed.data === 'personal') {
      return emitError(
        io,
        jsonOutput,
        'INVALID_REQUEST',
        'Cannot combine --team with --scope personal',
        EXIT_USAGE,
      );
    }
    scope = scopeParsed.data;
  }

  let epistemicType: EpistemicType = 'observation';
  if (typeof values['type'] === 'string') {
    const typeParsed = EpistemicTypeSchema.safeParse(values['type'].trim());
    if (!typeParsed.success) {
      return emitError(
        io,
        jsonOutput,
        'INVALID_REQUEST',
        `Invalid --type "${values['type']}". Expected one of: ${EPISTEMIC_TYPES.join(', ')}`,
        EXIT_USAGE,
      );
    }
    epistemicType = typeParsed.data;
  }

  const projectId =
    typeof values['project'] === 'string' && values['project'].trim().length > 0
      ? values['project'].trim()
      : undefined;
  if (scope === 'org' && projectId !== undefined) {
    return emitError(
      io,
      jsonOutput,
      'INVALID_REQUEST',
      'Cannot combine --scope org with --project (use --scope project or omit --project)',
      EXIT_USAGE,
    );
  }

  let noteText = parsed.positionals.join(' ').trim();
  if (noteText.length === 0) {
    const stdinRead = await readNoteStdin(io);
    if (stdinRead.truncated || stdinRead.text.trim().length > CLI_NOTE_MAX_TEXT_LENGTH) {
      return emitError(
        io,
        jsonOutput,
        'INVALID_REQUEST',
        `Note text exceeds maximum length of ${CLI_NOTE_MAX_TEXT_LENGTH} characters`,
        EXIT_USAGE,
      );
    }
    noteText = stdinRead.text.trim();
  }

  if (noteText.length === 0) {
    return emitError(
      io,
      jsonOutput,
      'INVALID_REQUEST',
      'Note text is required (pass "<text>" as an argument or pipe text via stdin)',
      EXIT_USAGE,
    );
  }

  if (noteText.length > CLI_NOTE_MAX_TEXT_LENGTH) {
    return emitError(
      io,
      jsonOutput,
      'INVALID_REQUEST',
      `Note text exceeds maximum length of ${CLI_NOTE_MAX_TEXT_LENGTH} characters`,
      EXIT_USAGE,
    );
  }

  const rawPaths = Array.isArray(values['path'])
    ? values['path']
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
    : [];

  const titleFlag =
    typeof values['title'] === 'string' && values['title'].trim().length > 0
      ? values['title'].trim()
      : undefined;
  const sourceFlag =
    typeof values['source'] === 'string' && values['source'].trim().length > 0
      ? values['source'].trim()
      : undefined;
  const tenantIdFlag =
    typeof values['tenant-id'] === 'string' && values['tenant-id'].trim().length > 0
      ? values['tenant-id'].trim()
      : undefined;
  const baseDirFlag = typeof values['base-dir'] === 'string' ? values['base-dir'] : undefined;
  const socketFlag = typeof values['socket'] === 'string' ? values['socket'] : undefined;
  const tokenFileFlag = typeof values['token-file'] === 'string' ? values['token-file'] : undefined;
  const repoFlag = typeof values['repo'] === 'string' ? values['repo'] : undefined;
  const repoPath = path.resolve(io.cwd, repoFlag ?? '.');

  const defaults = resolveDaemonPaths(io, { baseDirFlag });
  const socketPath =
    socketFlag !== undefined ? path.resolve(io.cwd, socketFlag) : defaults.socketPath;

  const active = await isDaemonSocketActive(socketPath);
  if (!active) {
    return emitError(
      io,
      jsonOutput,
      'DAEMON_NOT_RUNNING',
      `Daemon is not running at "${socketPath}". Start it with "mb daemon start" before running "mb note".`,
    );
  }

  const tokenResult = await resolveCliToken({
    explicitTokenFile: tokenFileFlag,
    defaultTokenFile: path.join(defaults.runDir, 'cli.token'),
    cwd: io.cwd,
    env: io.env,
  });
  if (!tokenResult.ok) {
    return emitError(io, jsonOutput, tokenResult.error.code, tokenResult.error.message);
  }

  const response = await callDaemonCliNote(socketPath, tokenResult.value, {
    text: noteText,
    ...(titleFlag !== undefined ? { title: titleFlag } : {}),
    scope,
    epistemic_type: epistemicType,
    ...(rawPaths.length > 0 ? { related_paths: rawPaths } : {}),
    ...(projectId !== undefined ? { project_id: projectId } : {}),
    repo_path: repoPath,
    ...(tenantIdFlag !== undefined ? { tenant_id: tenantIdFlag } : {}),
    ...(sourceFlag !== undefined ? { source_ref: sourceFlag } : {}),
  });

  if (!response.ok) {
    return emitError(
      io,
      jsonOutput,
      response.error.remoteCode ?? response.error.code,
      response.error.message,
    );
  }

  if (jsonOutput) {
    io.stdout(`${JSON.stringify(response.value, null, 2)}\n`);
  } else {
    io.stdout(formatHumanNoteOutput(response.value));
  }
  return EXIT_OK;
}
