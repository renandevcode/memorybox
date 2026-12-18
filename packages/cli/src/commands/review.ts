import * as path from 'node:path';
import { parseArgs } from 'node:util';
import {
  ReviewScopeFilterSchema,
  ReviewStatusFilterSchema,
  UlidSchema,
  type ReviewApproveOutput,
  type ReviewListOutput,
  type ReviewQueueLifecycle,
  type ReviewRejectOutput,
  type ReviewScopeFilter,
  type ReviewStatusFilter,
  type Scope,
} from '@memorybox/core';
import { deriveRepoId } from '@memorybox/daemon';
import { LocalStorage } from '@memorybox/storage-local';
import { resolveDaemonPaths, resolveDefaultUserId } from '../setup/index.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';
import {
  callDaemonReviewApprove,
  callDaemonReviewList,
  callDaemonReviewReject,
  isDaemonSocketActive,
  resolveCliToken,
} from '../uds-client.js';

const REVIEW_HELP = `Usage: mb review [options]

List shared memory items awaiting human quarantine review (proposed and contested).
Delegates via UDS when the local Daemon is running (Invariant 1).

Options:
      --repo <dir>              Filter by repository path (derives project_id)
      --project <id>            Filter by explicit project_id
      --scope <scope>           Scope filter: project | org | all (default: all)
      --status <status>         Lifecycle filter: proposed | contested | all (default: all)
      --limit <n>               Maximum items to display (1..200, default: 50)
      --base-dir <dir>          Memory Box base directory (default: ~/.memorybox)
      --vault <dir>             Personal vault directory override (offline mode unless --socket set)
      --db <file>               SQLite database file override (offline mode unless --socket set)
      --socket <path>           Daemon Unix Domain Socket path
      --token-file <file>       CLI auth token file (0600) for delegating to running Daemon
      --json                    Print machine-readable JSON output
  -h, --help                    Show this help message
`;

const APPROVE_HELP = `Usage: mb approve <id> [options]

Approve a quarantined shared memory item (proposed -> active). If the item specifies
replaces_id and the target is active, marks the target as superseded atomically; if
the target is no longer active, marks the item as contested without overwriting.
Delegates via UDS when the local Daemon is running (Invariant 1).

Options:
      --reason <text>           Optional approval note recorded in the audit ledger
      --resolve-conflict        Explicitly promote an item currently in lifecycle "contested"
      --base-dir <dir>          Memory Box base directory (default: ~/.memorybox)
      --vault <dir>             Personal vault directory override (offline mode unless --socket set)
      --db <file>               SQLite database file override (offline mode unless --socket set)
      --socket <path>           Daemon Unix Domain Socket path
      --token-file <file>       CLI auth token file (0600) for delegating to running Daemon
      --json                    Print machine-readable JSON output
  -h, --help                    Show this help message
`;

const REJECT_HELP = `Usage: mb reject <id> [options]

Reject a quarantined shared memory item (proposed | contested -> rejected), keeping
it excluded from search and bootstrap while recording an audit entry.
Delegates via UDS when the local Daemon is running (Invariant 1).

Options:
      --reason <text>           Optional rejection reason recorded in the audit ledger
      --base-dir <dir>          Memory Box base directory (default: ~/.memorybox)
      --vault <dir>             Personal vault directory override (offline mode unless --socket set)
      --db <file>               SQLite database file override (offline mode unless --socket set)
      --socket <path>           Daemon Unix Domain Socket path
      --token-file <file>       CLI auth token file (0600) for delegating to running Daemon
      --json                    Print machine-readable JSON output
  -h, --help                    Show this help message
`;

const OFFLINE_REVIEW_SCOPES: readonly Scope[] = ['personal', 'project', 'org'];

function emitError(io: CliIo, jsonOutput: boolean, code: string, message: string): CliExitCode {
  if (jsonOutput) {
    io.stderr(`${JSON.stringify({ ok: false, error: { code, message } })}\n`);
  } else {
    io.stderr(`[${code}] ${message}\n`);
  }
  return EXIT_FAILURE;
}

function formatHumanReviewList(mode: 'daemon-uds' | 'offline', output: ReviewListOutput): string {
  if (output.items.length === 0) {
    return `Review queue (${mode}): no proposed or contested items pending.\n`;
  }

  const contestedCount = output.items.filter((item) => item.lifecycle === 'contested').length;
  const proposedCount = output.items.length - contestedCount;
  const lines: string[] = [
    `Review queue (${mode}): ${output.items.length} item(s) (${proposedCount} proposed, ${contestedCount} contested)`,
  ];

  for (const item of output.items) {
    const tag = item.lifecycle === 'contested' ? 'CONTESTED' : 'PROPOSED';
    lines.push(
      `  [${tag}] ${item.id} | scope=${item.scope} | type=${item.epistemic_type} | origin=${item.origin}`,
    );
    lines.push(`    title: ${item.title}`);
    lines.push(`    summary: ${item.summary}`);
    if (item.replaces_id !== null) {
      lines.push(`    replaces_id: ${item.replaces_id}`);
    }
    if (item.project_id !== null) {
      lines.push(`    project_id: ${item.project_id}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

function formatHumanApprove(mode: 'daemon-uds' | 'offline', output: ReviewApproveOutput): string {
  if (output.outcome === 'contested') {
    const lines = [
      `Conflict detected (${mode}): item ${output.item.id} marked as CONTESTED (not promoted to active)`,
      `  title: ${output.item.title}`,
      `  replaces_id: ${output.item.replaces_id ?? '(none)'}`,
      `  reason: ${output.conflict_reason ?? 'Replacement target is no longer active'}`,
      `  audit_id: ${output.audit_event.id}`,
      `  next: run "mb approve ${output.item.id} --resolve-conflict" to force promotion or "mb reject ${output.item.id} --reason \\"...\\"" to discard`,
    ];
    return `${lines.join('\n')}\n`;
  }

  const lines = [
    `Approved (${mode}): ${output.item.id} -> active (v${output.item.version})`,
    `  scope: ${output.item.scope} | type: ${output.item.epistemic_type} | title: ${output.item.title}`,
  ];
  if (output.superseded_item !== null) {
    lines.push(
      `  superseded: ${output.superseded_item.id} (valid_to=${output.superseded_item.valid_to ?? 'now'})`,
    );
  }
  lines.push(`  audit_id: ${output.audit_event.id}`);
  return `${lines.join('\n')}\n`;
}

function formatHumanReject(mode: 'daemon-uds' | 'offline', output: ReviewRejectOutput): string {
  const lines = [
    `Rejected (${mode}): ${output.item.id} -> rejected (v${output.item.version})`,
    `  scope: ${output.item.scope} | type: ${output.item.epistemic_type} | title: ${output.item.title}`,
  ];
  if (output.audit_event.reason !== null) {
    lines.push(`  reason: ${output.audit_event.reason}`);
  }
  lines.push(`  audit_id: ${output.audit_event.id}`);
  return `${lines.join('\n')}\n`;
}

interface StorageOrDaemonPaths {
  readonly vaultDir: string;
  readonly dbPath: string;
  readonly socketPath: string;
  readonly tokenFileFlag?: string;
  readonly shouldProbeDaemon: boolean;
}

function resolveCommandPaths(io: CliIo, values: Record<string, unknown>): StorageOrDaemonPaths {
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

  return {
    vaultDir,
    dbPath,
    socketPath,
    tokenFileFlag,
    shouldProbeDaemon,
  };
}

export async function runReviewCommand(args: readonly string[], io: CliIo): Promise<CliExitCode> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        repo: { type: 'string' },
        project: { type: 'string' },
        scope: { type: 'string' },
        status: { type: 'string' },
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
      `Invalid arguments for "mb review": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    io.stderr(REVIEW_HELP);
    return EXIT_USAGE;
  }

  const values = parsed.values;
  if (values['help'] === true) {
    io.stdout(REVIEW_HELP);
    return EXIT_OK;
  }

  const jsonOutput = values['json'] === true;

  let scopeFilter: ReviewScopeFilter | undefined;
  if (typeof values['scope'] === 'string') {
    const parsedScope = ReviewScopeFilterSchema.safeParse(values['scope'].trim());
    if (!parsedScope.success) {
      io.stderr(
        `Invalid --scope value "${values['scope']}": expected "project", "org", or "all"\n`,
      );
      return EXIT_USAGE;
    }
    scopeFilter = parsedScope.data;
  }

  let statusFilter: ReviewStatusFilter | undefined;
  if (typeof values['status'] === 'string') {
    const parsedStatus = ReviewStatusFilterSchema.safeParse(values['status'].trim());
    if (!parsedStatus.success) {
      io.stderr(
        `Invalid --status value "${values['status']}": expected "proposed", "contested", or "all"\n`,
      );
      return EXIT_USAGE;
    }
    statusFilter = parsedStatus.data;
  }

  let limit: number | undefined;
  if (typeof values['limit'] === 'string') {
    const parsedLimit = Number.parseInt(values['limit'].trim(), 10);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
      io.stderr(`Invalid --limit value "${values['limit']}": expected integer between 1 and 200\n`);
      return EXIT_USAGE;
    }
    limit = parsedLimit;
  }

  const repoFlag = typeof values['repo'] === 'string' ? values['repo'] : undefined;
  const projectFlag = typeof values['project'] === 'string' ? values['project'].trim() : undefined;
  const repoPath = repoFlag !== undefined ? path.resolve(io.cwd, repoFlag) : undefined;
  const resolvedProjectId =
    projectFlag !== undefined && projectFlag.length > 0
      ? projectFlag
      : repoPath !== undefined
        ? deriveRepoId(repoPath)
        : undefined;

  const paths = resolveCommandPaths(io, values);

  if (paths.shouldProbeDaemon && (await isDaemonSocketActive(paths.socketPath))) {
    // Invariant 1: Never open SQLite directly while the Daemon owns the writer lock.
    const defaultTokenFile = path.join(path.dirname(paths.socketPath), 'cli.token');
    const tokenResult = await resolveCliToken({
      explicitTokenFile: paths.tokenFileFlag,
      defaultTokenFile,
      cwd: io.cwd,
      env: io.env,
    });
    if (!tokenResult.ok) {
      const message = `Daemon is running at "${paths.socketPath}" (Invariant 1 forbids opening SQLite directly). Provide a valid CLI token via --token-file / MEMORYBOX_TOKEN_FILE or stop the daemon first. (${tokenResult.error.message})`;
      return emitError(io, jsonOutput, tokenResult.error.code, message);
    }

    const remote = await callDaemonReviewList(paths.socketPath, tokenResult.value, {
      ...(scopeFilter !== undefined ? { scope: scopeFilter } : {}),
      ...(statusFilter !== undefined ? { status: statusFilter } : {}),
      ...(resolvedProjectId !== undefined ? { project_id: resolvedProjectId } : {}),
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
        `${JSON.stringify({ ok: true, mode: 'daemon-uds', review: remote.value }, null, 2)}\n`,
      );
    } else {
      io.stdout(formatHumanReviewList('daemon-uds', remote.value));
    }
    return EXIT_OK;
  }

  // Offline mode: Daemon is not running on target socket.
  const opened = LocalStorage.open({ vaultDir: paths.vaultDir, dbPath: paths.dbPath });
  if (!opened.ok) {
    return emitError(io, jsonOutput, opened.error.code, opened.error.message);
  }

  try {
    const scopes: readonly Scope[] =
      scopeFilter === undefined || scopeFilter === 'all' ? ['project', 'org'] : [scopeFilter];
    const statuses: readonly ReviewQueueLifecycle[] =
      statusFilter === undefined || statusFilter === 'all'
        ? ['proposed', 'contested']
        : [statusFilter];

    const listResult = opened.value.listReviewQueue({
      scopes,
      tenantId: null,
      projectId: resolvedProjectId,
      statuses,
      limit,
    });
    if (!listResult.ok) {
      return emitError(io, jsonOutput, listResult.error.code, listResult.error.message);
    }

    const output: ReviewListOutput = {
      as_of: new Date().toISOString(),
      items: listResult.value,
    };

    if (jsonOutput) {
      io.stdout(`${JSON.stringify({ ok: true, mode: 'offline', review: output }, null, 2)}\n`);
    } else {
      io.stdout(formatHumanReviewList('offline', output));
    }
    return EXIT_OK;
  } finally {
    opened.value.close();
  }
}

export async function runApproveCommand(args: readonly string[], io: CliIo): Promise<CliExitCode> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: {
        reason: { type: 'string' },
        'resolve-conflict': { type: 'boolean', default: false },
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
      `Invalid arguments for "mb approve": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    io.stderr(APPROVE_HELP);
    return EXIT_USAGE;
  }

  const values = parsed.values;
  if (values['help'] === true) {
    io.stdout(APPROVE_HELP);
    return EXIT_OK;
  }

  const jsonOutput = values['json'] === true;

  if (parsed.positionals.length !== 1) {
    io.stderr('Usage error: "mb approve <id>" requires exactly one memory item ULID.\n');
    io.stderr(APPROVE_HELP);
    return EXIT_USAGE;
  }

  const idParsed = UlidSchema.safeParse(parsed.positionals[0]?.trim());
  if (!idParsed.success) {
    io.stderr(
      `Invalid memory item id "${parsed.positionals[0]}": expected a valid 26-char ULID.\n`,
    );
    return EXIT_USAGE;
  }

  const reason =
    typeof values['reason'] === 'string' && values['reason'].trim().length > 0
      ? values['reason'].trim()
      : undefined;
  if (reason !== undefined && reason.length > 500) {
    io.stderr('Invalid --reason: maximum length is 500 characters.\n');
    return EXIT_USAGE;
  }
  const resolveConflict = values['resolve-conflict'] === true;
  const paths = resolveCommandPaths(io, values);

  if (paths.shouldProbeDaemon && (await isDaemonSocketActive(paths.socketPath))) {
    // Invariant 1: Never open SQLite directly while the Daemon owns the writer lock.
    const defaultTokenFile = path.join(path.dirname(paths.socketPath), 'cli.token');
    const tokenResult = await resolveCliToken({
      explicitTokenFile: paths.tokenFileFlag,
      defaultTokenFile,
      cwd: io.cwd,
      env: io.env,
    });
    if (!tokenResult.ok) {
      const message = `Daemon is running at "${paths.socketPath}" (Invariant 1 forbids opening SQLite directly). Provide a valid CLI token via --token-file / MEMORYBOX_TOKEN_FILE or stop the daemon first. (${tokenResult.error.message})`;
      return emitError(io, jsonOutput, tokenResult.error.code, message);
    }

    const remote = await callDaemonReviewApprove(paths.socketPath, tokenResult.value, {
      id: idParsed.data,
      ...(reason !== undefined ? { reason } : {}),
      ...(resolveConflict ? { resolve_conflict: true } : {}),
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
      io.stdout(formatHumanApprove('daemon-uds', remote.value));
    }
    return remote.value.outcome === 'contested' ? EXIT_FAILURE : EXIT_OK;
  }

  // Offline mode: Daemon is not running on target socket.
  const opened = LocalStorage.open({ vaultDir: paths.vaultDir, dbPath: paths.dbPath });
  if (!opened.ok) {
    return emitError(io, jsonOutput, opened.error.code, opened.error.message);
  }

  try {
    const result = opened.value.approveMemoryItem({
      id: idParsed.data,
      actorId: resolveDefaultUserId(io.env),
      scopes: OFFLINE_REVIEW_SCOPES,
      tenantId: null,
      reason,
      resolveConflict,
    });
    if (!result.ok) {
      return emitError(io, jsonOutput, result.error.code, result.error.message);
    }

    const output: ReviewApproveOutput = {
      as_of: new Date().toISOString(),
      outcome: result.value.outcome,
      item: result.value.item,
      superseded_item: result.value.supersededItem,
      conflict_reason: result.value.conflictReason,
      audit_event: result.value.auditEvent,
    };

    if (jsonOutput) {
      io.stdout(`${JSON.stringify({ ok: true, mode: 'offline', result: output }, null, 2)}\n`);
    } else {
      io.stdout(formatHumanApprove('offline', output));
    }
    return output.outcome === 'contested' ? EXIT_FAILURE : EXIT_OK;
  } finally {
    opened.value.close();
  }
}

export async function runRejectCommand(args: readonly string[], io: CliIo): Promise<CliExitCode> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: {
        reason: { type: 'string' },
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
      `Invalid arguments for "mb reject": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    io.stderr(REJECT_HELP);
    return EXIT_USAGE;
  }

  const values = parsed.values;
  if (values['help'] === true) {
    io.stdout(REJECT_HELP);
    return EXIT_OK;
  }

  const jsonOutput = values['json'] === true;

  if (parsed.positionals.length !== 1) {
    io.stderr('Usage error: "mb reject <id>" requires exactly one memory item ULID.\n');
    io.stderr(REJECT_HELP);
    return EXIT_USAGE;
  }

  const idParsed = UlidSchema.safeParse(parsed.positionals[0]?.trim());
  if (!idParsed.success) {
    io.stderr(
      `Invalid memory item id "${parsed.positionals[0]}": expected a valid 26-char ULID.\n`,
    );
    return EXIT_USAGE;
  }

  const reason =
    typeof values['reason'] === 'string' && values['reason'].trim().length > 0
      ? values['reason'].trim()
      : undefined;
  if (reason !== undefined && reason.length > 500) {
    io.stderr('Invalid --reason: maximum length is 500 characters.\n');
    return EXIT_USAGE;
  }
  const paths = resolveCommandPaths(io, values);

  if (paths.shouldProbeDaemon && (await isDaemonSocketActive(paths.socketPath))) {
    // Invariant 1: Never open SQLite directly while the Daemon owns the writer lock.
    const defaultTokenFile = path.join(path.dirname(paths.socketPath), 'cli.token');
    const tokenResult = await resolveCliToken({
      explicitTokenFile: paths.tokenFileFlag,
      defaultTokenFile,
      cwd: io.cwd,
      env: io.env,
    });
    if (!tokenResult.ok) {
      const message = `Daemon is running at "${paths.socketPath}" (Invariant 1 forbids opening SQLite directly). Provide a valid CLI token via --token-file / MEMORYBOX_TOKEN_FILE or stop the daemon first. (${tokenResult.error.message})`;
      return emitError(io, jsonOutput, tokenResult.error.code, message);
    }

    const remote = await callDaemonReviewReject(paths.socketPath, tokenResult.value, {
      id: idParsed.data,
      ...(reason !== undefined ? { reason } : {}),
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
      io.stdout(formatHumanReject('daemon-uds', remote.value));
    }
    return EXIT_OK;
  }

  // Offline mode: Daemon is not running on target socket.
  const opened = LocalStorage.open({ vaultDir: paths.vaultDir, dbPath: paths.dbPath });
  if (!opened.ok) {
    return emitError(io, jsonOutput, opened.error.code, opened.error.message);
  }

  try {
    const result = opened.value.rejectMemoryItem({
      id: idParsed.data,
      actorId: resolveDefaultUserId(io.env),
      scopes: OFFLINE_REVIEW_SCOPES,
      tenantId: null,
      reason,
    });
    if (!result.ok) {
      return emitError(io, jsonOutput, result.error.code, result.error.message);
    }

    const output: ReviewRejectOutput = {
      as_of: new Date().toISOString(),
      item: result.value.item,
      audit_event: result.value.auditEvent,
    };

    if (jsonOutput) {
      io.stdout(`${JSON.stringify({ ok: true, mode: 'offline', result: output }, null, 2)}\n`);
    } else {
      io.stdout(formatHumanReject('offline', output));
    }
    return EXIT_OK;
  } finally {
    opened.value.close();
  }
}
