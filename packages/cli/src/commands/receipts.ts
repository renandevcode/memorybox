import * as path from 'node:path';
import { parseArgs } from 'node:util';
import {
  AgentKindSchema,
  UlidSchema,
  type AgentKind,
  type ReceiptGetOutput,
  type ReceiptListOutput,
  type Scope,
} from '@memorybox/core';
import {
  deriveRepoId,
  inspectMemoryReceiptForAudit,
  listMemoryReceiptsForAudit,
} from '@memorybox/daemon';
import { LocalStorage } from '@memorybox/storage-local';
import { resolveDaemonPaths } from '../setup/index.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';
import {
  callDaemonReceiptGet,
  callDaemonReceiptList,
  isDaemonSocketActive,
  resolveCliToken,
} from '../uds-client.js';

const RECEIPTS_HELP = `Usage: mb receipts [id] [options]

Audit MemoryReceipt records persisted by context_bootstrap sessions for Claude Code,
OpenAI Codex, and Antigravity CLI. Delegates via UDS when the local Daemon is running (Invariant 1).

Arguments:
  [id]                      Optional MemoryReceipt ULID to inspect in full detail

Options:
      --repo <dir>          Filter list by repository directory (default: current directory)
      --all-repos           List receipts across all repositories (list mode only)
      --agent <kind>        Filter by agent: claude-code | codex | antigravity
      --session <id>        Filter by session token ULID
      --limit <n>           Maximum receipts to display (1..100, default: 20)
      --base-dir <dir>      Memory Box base directory (default: ~/.memorybox)
      --vault <dir>         Personal vault directory override (offline mode unless --socket set)
      --db <file>           SQLite database file override (offline mode unless --socket set)
      --socket <path>       Daemon Unix Domain Socket path
      --token-file <file>   CLI auth token file (0600) for delegating to running Daemon
      --json                Print machine-readable JSON output
  -h, --help                Show this help message
`;

const OFFLINE_AUDIT_SCOPES: readonly Scope[] = ['personal', 'project', 'org'];

function emitError(io: CliIo, jsonOutput: boolean, code: string, message: string): CliExitCode {
  if (jsonOutput) {
    io.stderr(`${JSON.stringify({ ok: false, error: { code, message } })}\n`);
  } else {
    io.stderr(`[${code}] ${message}\n`);
  }
  return EXIT_FAILURE;
}

function formatHumanReceiptList(mode: 'daemon-uds' | 'offline', output: ReceiptListOutput): string {
  if (output.receipts.length === 0) {
    return `Memory receipts (${mode}): no receipts found.\n`;
  }

  const lines: string[] = [`Memory receipts (${mode}): ${output.receipts.length} receipt(s)`];

  for (const receipt of output.receipts) {
    const handoffLabel = receipt.handoff_id !== null ? receipt.handoff_id : 'none';
    lines.push(
      `  ${receipt.id} | ${receipt.created_at} | agent=${receipt.agent} | tokens=${receipt.token_count} | items=${receipt.injected_item_ids.length} | handoff=${handoffLabel}`,
    );
    lines.push(
      `    repo=${receipt.repo_id} | session=${receipt.session_id} | hash=${receipt.bootstrap_hash.slice(0, 19)}...`,
    );
  }

  return `${lines.join('\n')}\n`;
}

function formatHumanReceiptDetail(
  mode: 'daemon-uds' | 'offline',
  output: ReceiptGetOutput,
): string {
  const { receipt, injected_items, handoff } = output;
  const lines: string[] = [
    `MemoryReceipt (${mode}): ${receipt.id}`,
    `  created_at:     ${receipt.created_at}`,
    `  agent:          ${receipt.agent}`,
    `  session_id:     ${receipt.session_id}`,
    `  repo_id:        ${receipt.repo_id}`,
    `  token_count:    ${receipt.token_count}`,
    `  bootstrap_hash: ${receipt.bootstrap_hash}`,
    `  handoff_id:     ${receipt.handoff_id ?? '(none)'}`,
  ];

  if (handoff !== null) {
    lines.push(
      `  handoff:        branch=${handoff.branch} | head=${handoff.head_sha.slice(0, 7)} | from=${handoff.agent_from} | summary=${handoff.summary}`,
    );
  }

  lines.push(`  injected_items (${injected_items.length}):`);
  if (injected_items.length === 0) {
    lines.push('    (none — empty delta or bootstrap without memory cards)');
  } else {
    for (const item of injected_items) {
      if (item.found) {
        lines.push(
          `    - ${item.id} [${item.lifecycle}] (${item.scope}/${item.epistemic_type}) ${item.title}`,
        );
      } else {
        lines.push(`    - ${item.id} [unavailable/removed]`);
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

export async function runReceiptsCommand(args: readonly string[], io: CliIo): Promise<CliExitCode> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: {
        repo: { type: 'string' },
        'all-repos': { type: 'boolean', default: false },
        agent: { type: 'string' },
        session: { type: 'string' },
        limit: { type: 'string' },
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
      `Invalid arguments for "mb receipts": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    io.stderr(RECEIPTS_HELP);
    return EXIT_USAGE;
  }

  const values = parsed.values;
  if (values['help'] === true) {
    io.stdout(RECEIPTS_HELP);
    return EXIT_OK;
  }

  const jsonOutput = values['json'] === true;

  if (parsed.positionals.length > 1) {
    io.stderr('Usage error: "mb receipts [id]" accepts at most one receipt ULID.\n');
    io.stderr(RECEIPTS_HELP);
    return EXIT_USAGE;
  }

  let receiptId: string | undefined;
  if (parsed.positionals.length === 1) {
    const idParsed = UlidSchema.safeParse(parsed.positionals[0]?.trim());
    if (!idParsed.success) {
      io.stderr(`Invalid receipt id "${parsed.positionals[0]}": expected a valid 26-char ULID.\n`);
      return EXIT_USAGE;
    }
    receiptId = idParsed.data;
  }

  let agentFilter: AgentKind | undefined;
  if (typeof values['agent'] === 'string') {
    const parsedAgent = AgentKindSchema.safeParse(values['agent'].trim());
    if (!parsedAgent.success) {
      io.stderr(
        `Invalid --agent value "${values['agent']}": expected "claude-code", "codex", or "antigravity"\n`,
      );
      return EXIT_USAGE;
    }
    agentFilter = parsedAgent.data;
  }

  let limit: number | undefined;
  if (typeof values['limit'] === 'string') {
    const parsedLimit = Number.parseInt(values['limit'].trim(), 10);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
      io.stderr(`Invalid --limit value "${values['limit']}": expected integer between 1 and 100\n`);
      return EXIT_USAGE;
    }
    limit = parsedLimit;
  }

  const sessionFilter =
    typeof values['session'] === 'string' && values['session'].trim().length > 0
      ? values['session'].trim()
      : undefined;

  const allRepos = values['all-repos'] === true;
  const repoFlag = typeof values['repo'] === 'string' ? values['repo'] : undefined;
  const resolvedRepoPath = allRepos ? undefined : path.resolve(io.cwd, repoFlag ?? '.');
  const resolvedRepoId =
    resolvedRepoPath !== undefined ? deriveRepoId(resolvedRepoPath) : undefined;

  const baseDirFlag = typeof values['base-dir'] === 'string' ? values['base-dir'] : undefined;
  const vaultFlag = typeof values['vault'] === 'string' ? values['vault'] : undefined;
  const dbFlag = typeof values['db'] === 'string' ? values['db'] : undefined;
  const socketFlag = typeof values['socket'] === 'string' ? values['socket'] : undefined;
  const tokenFileFlag = typeof values['token-file'] === 'string' ? values['token-file'] : undefined;

  const defaults = resolveDaemonPaths(io, { baseDirFlag });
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
      return emitError(io, jsonOutput, tokenResult.error.code, message);
    }

    if (receiptId !== undefined) {
      const remote = await callDaemonReceiptGet(socketPath, tokenResult.value, { id: receiptId });
      if (!remote.ok) {
        return emitError(
          io,
          jsonOutput,
          remote.error.remoteCode ?? remote.error.code,
          remote.error.message,
        );
      }

      if (jsonOutput) {
        io.stdout(
          `${JSON.stringify({ ok: true, mode: 'daemon-uds', result: remote.value }, null, 2)}\n`,
        );
      } else {
        io.stdout(formatHumanReceiptDetail('daemon-uds', remote.value));
      }
      return EXIT_OK;
    }

    const remote = await callDaemonReceiptList(socketPath, tokenResult.value, {
      ...(resolvedRepoId !== undefined ? { repo_id: resolvedRepoId } : {}),
      ...(agentFilter !== undefined ? { agent: agentFilter } : {}),
      ...(sessionFilter !== undefined ? { session_id: sessionFilter } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    if (!remote.ok) {
      return emitError(
        io,
        jsonOutput,
        remote.error.remoteCode ?? remote.error.code,
        remote.error.message,
      );
    }

    if (jsonOutput) {
      io.stdout(
        `${JSON.stringify({ ok: true, mode: 'daemon-uds', result: remote.value }, null, 2)}\n`,
      );
    } else {
      io.stdout(formatHumanReceiptList('daemon-uds', remote.value));
    }
    return EXIT_OK;
  }

  // Offline mode: Daemon is not running on target socket.
  const opened = LocalStorage.open({ vaultDir, dbPath });
  if (!opened.ok) {
    return emitError(io, jsonOutput, opened.error.code, opened.error.message);
  }

  try {
    if (receiptId !== undefined) {
      const inspected = inspectMemoryReceiptForAudit({
        storage: opened.value,
        id: receiptId,
        scopes: OFFLINE_AUDIT_SCOPES,
        tenantId: null,
      });
      if (!inspected.ok) {
        return emitError(io, jsonOutput, inspected.error.code, inspected.error.message);
      }

      if (jsonOutput) {
        io.stdout(
          `${JSON.stringify({ ok: true, mode: 'offline', result: inspected.value }, null, 2)}\n`,
        );
      } else {
        io.stdout(formatHumanReceiptDetail('offline', inspected.value));
      }
      return EXIT_OK;
    }

    const listed = listMemoryReceiptsForAudit({
      storage: opened.value,
      repoId: resolvedRepoId,
      agent: agentFilter,
      sessionId: sessionFilter,
      limit,
    });
    if (!listed.ok) {
      return emitError(io, jsonOutput, listed.error.code, listed.error.message);
    }

    if (jsonOutput) {
      io.stdout(
        `${JSON.stringify({ ok: true, mode: 'offline', result: listed.value }, null, 2)}\n`,
      );
    } else {
      io.stdout(formatHumanReceiptList('offline', listed.value));
    }
    return EXIT_OK;
  } finally {
    opened.value.close();
  }
}
