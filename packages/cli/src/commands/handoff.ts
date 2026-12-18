import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { AgentKindSchema, type AgentKind, type CliHandoffOutput } from '@memorybox/core';
import { PassiveHandoffEngine, getDefaultDaemonPaths } from '@memorybox/daemon';
import { LocalStorage } from '@memorybox/storage-local';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';
import { callDaemonHandoff, isDaemonSocketActive, resolveCliToken } from '../uds-client.js';

const HANDOFF_HELP = `Usage: mb handoff [options]

Capture or inspect a deterministic passive HandoffPacket for the repository
(branch, HEAD, git diff --stat, modified files, failing checks), writing
.memorybox/HANDOFF.local.md and protecting it via .git/info/exclude.
Delegates via UDS when the local Daemon is running (Invariant 1).

Options:
      --repo <dir>              Repository path (default: current working directory)
      --show                    Inspect the latest stored HandoffPacket without capturing
      --from <agent>            Override agent_from ("claude-code" or "codex")
      --summary <text>          Optional explicit handoff summary
      --next-step <text>        Add a next step (repeatable)
      --open-question <text>    Add an open question (repeatable)
      --blocker <text>          Add a blocker (repeatable)
      --failing-check <text>    Add a failing test/build check (repeatable)
      --no-file                 Skip writing .memorybox/HANDOFF.local.md
      --base-dir <dir>          Memory Box base directory (default: ~/.memorybox)
      --vault <dir>             Personal vault directory override (offline mode unless --socket set)
      --db <file>               SQLite database file override (offline mode unless --socket set)
      --socket <path>           Daemon Unix Domain Socket path
      --token-file <file>       CLI auth token file (0600) for delegating to running Daemon
      --json                    Print machine-readable JSON output
  -h, --help                    Show this help message
`;

function toStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items = value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return items.length > 0 ? items : undefined;
}

function formatHumanHandoff(mode: 'daemon-uds' | 'offline', output: CliHandoffOutput): string {
  if (output.packet === null) {
    return `Handoff (${mode}): no HandoffPacket recorded for this repository yet.\n`;
  }

  const p = output.packet;
  const lines = [
    `Handoff (${mode}, ${output.source})`,
    `  id: ${p.id}`,
    `  agent_from: ${p.agent_from}`,
    `  branch: ${p.branch} (${p.head_sha.slice(0, 7)})`,
    `  modified_files: ${p.modified_files.length}`,
    `  failing_checks: ${p.failing_checks.length}`,
    `  summary: ${p.summary}`,
    `  checksum: ${p.checksum}`,
  ];

  if (p.modified_files.length > 0) {
    lines.push(`  files: ${p.modified_files.slice(0, 10).join(', ')}`);
  }

  if (p.failing_checks.length > 0) {
    for (const check of p.failing_checks) {
      lines.push(`  failing: ${check}`);
    }
  }

  if (output.handoff_file_path !== null) {
    lines.push(
      `  file: ${output.handoff_file_path}${output.git_exclude_updated ? ' (.git/info/exclude updated)' : ''}`,
    );
  }

  return `${lines.join('\n')}\n`;
}

export async function runHandoffCommand(args: readonly string[], io: CliIo): Promise<CliExitCode> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        repo: { type: 'string' },
        show: { type: 'boolean', default: false },
        from: { type: 'string' },
        summary: { type: 'string' },
        'next-step': { type: 'string', multiple: true },
        'open-question': { type: 'string', multiple: true },
        blocker: { type: 'string', multiple: true },
        'failing-check': { type: 'string', multiple: true },
        'no-file': { type: 'boolean', default: false },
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
      `Invalid arguments for "mb handoff": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    io.stderr(HANDOFF_HELP);
    return EXIT_USAGE;
  }

  const values = parsed.values;
  if (values['help'] === true) {
    io.stdout(HANDOFF_HELP);
    return EXIT_OK;
  }

  const jsonOutput = values['json'] === true;
  const showMode = values['show'] === true;
  const writeFile = values['no-file'] !== true;

  const repoFlag = typeof values['repo'] === 'string' ? values['repo'] : undefined;
  const repoPath = path.resolve(io.cwd, repoFlag ?? '.');

  let agentFrom: AgentKind | undefined;
  if (typeof values['from'] === 'string') {
    const parsedAgent = AgentKindSchema.safeParse(values['from'].trim());
    if (!parsedAgent.success) {
      io.stderr(`Invalid --from value "${values['from']}": expected "claude-code" or "codex"\n`);
      return EXIT_USAGE;
    }
    agentFrom = parsedAgent.data;
  }

  const summary =
    typeof values['summary'] === 'string' && values['summary'].trim().length > 0
      ? values['summary'].trim()
      : undefined;
  const nextSteps = toStringList(values['next-step']);
  const openQuestions = toStringList(values['open-question']);
  const blockers = toStringList(values['blocker']);
  const failingChecks = toStringList(values['failing-check']);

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

    const remoteResult = await callDaemonHandoff(socketPath, tokenResult.value, {
      repo_path: repoPath,
      mode: showMode ? 'show' : 'capture',
      ...(agentFrom !== undefined ? { agent_from: agentFrom } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(nextSteps !== undefined ? { next_steps: nextSteps } : {}),
      ...(openQuestions !== undefined ? { open_questions: openQuestions } : {}),
      ...(blockers !== undefined ? { blockers } : {}),
      ...(failingChecks !== undefined ? { failing_checks: failingChecks } : {}),
      write_file: writeFile,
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
        `${JSON.stringify({ ok: true, mode: 'daemon-uds', handoff: remoteResult.value }, null, 2)}\n`,
      );
    } else {
      io.stdout(formatHumanHandoff('daemon-uds', remoteResult.value));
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
    const engine = new PassiveHandoffEngine({ storage: opened.value });
    const asOf = new Date().toISOString();

    if (showMode) {
      const latest = engine.getLatest(repoPath);
      if (!latest.ok) {
        if (jsonOutput) {
          io.stderr(
            `${JSON.stringify({
              ok: false,
              error: { code: latest.error.code, message: latest.error.message },
            })}\n`,
          );
        } else {
          io.stderr(`[${latest.error.code}] ${latest.error.message}\n`);
        }
        return EXIT_FAILURE;
      }

      const output: CliHandoffOutput = {
        as_of: asOf,
        source: latest.value !== null ? 'existing' : 'none',
        packet: latest.value,
        handoff_file_path: null,
        git_exclude_updated: false,
      };
      if (jsonOutput) {
        io.stdout(`${JSON.stringify({ ok: true, mode: 'offline', handoff: output }, null, 2)}\n`);
      } else {
        io.stdout(formatHumanHandoff('offline', output));
      }
      return EXIT_OK;
    }

    const captured = await engine.captureCli({
      repoPath,
      agentFrom,
      summary,
      nextSteps,
      openQuestions,
      blockers,
      extraFailingChecks: failingChecks,
      writeFile,
    });
    if (!captured.ok) {
      if (jsonOutput) {
        io.stderr(
          `${JSON.stringify({
            ok: false,
            error: { code: captured.error.code, message: captured.error.message },
          })}\n`,
        );
      } else {
        io.stderr(`[${captured.error.code}] ${captured.error.message}\n`);
      }
      return EXIT_FAILURE;
    }

    const output: CliHandoffOutput = {
      as_of: asOf,
      source: 'captured',
      packet: captured.value.packet,
      handoff_file_path: captured.value.handoffFilePath,
      git_exclude_updated: captured.value.gitExcludeUpdated,
    };
    if (jsonOutput) {
      io.stdout(`${JSON.stringify({ ok: true, mode: 'offline', handoff: output }, null, 2)}\n`);
    } else {
      io.stdout(formatHumanHandoff('offline', output));
    }
    return EXIT_OK;
  } finally {
    opened.value.close();
  }
}
