import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import {
  ConflictResolutionStrategySchema,
  ReviewScopeFilterSchema,
  ReviewStatusFilterSchema,
  TeamReviewApproveBodySchema,
  UlidSchema,
  type ConflictResolutionStrategy,
  type ReviewApproveOutput,
  type ReviewListOutput,
  type ReviewQueueLifecycle,
  type ReviewRejectOutput,
  type ReviewScopeFilter,
  type ReviewStatusFilter,
  type Scope,
  type SyncPushConflictResponse,
  type TeamReviewApproveResponse,
  type TeamReviewQueueResponse,
  type TeamReviewRejectResponse,
} from '@memorybox/core';
import { deriveRepoId } from '@memorybox/daemon';
import { LocalStorage } from '@memorybox/storage-local';
import {
  approveTeamReviewItem,
  fetchTeamReviewQueue,
  rejectTeamReviewItem,
} from '../hub-review-client.js';
import { resolveDaemonPaths, resolveDefaultUserId, resolveHubConnection } from '../setup/index.js';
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
Without --team: delegates via UDS when the local Daemon is running (Invariant 1).
With --team: queries the Sync Hub governance queue (GET /v1/review/queue) using
HTTPS (or loopback HTTP) and attaches CONFLICT_CONTESTED history to contested items.

Options:
      --team                    Query the Sync Hub team review queue instead of local storage
      --repo <dir>              Filter by repository path (derives project_id)
      --project <id>            Filter by explicit project_id
      --scope <scope>           Scope filter: project | org | all (default: all)
      --status <status>         Lifecycle filter: proposed | contested | all (default: all)
      --limit <n>               Maximum items to display (1..200, default: 50)
      --hub-url <url>           Sync Hub base URL override (--team only; https:// or loopback)
      --hub-token-file <file>   0600 file containing Sync Hub session Bearer JWT (--team only)
      --tenant-id <id>          Optional tenant_id hint validated by Sync Hub (--team only)
      --base-dir <dir>          Memory Box base directory (default: ~/.memorybox)
      --vault <dir>             Personal vault directory override (local offline mode)
      --db <file>               SQLite database file override (local offline mode)
      --socket <path>           Daemon Unix Domain Socket path (local mode)
      --token-file <file>       CLI auth token file (0600) for local Daemon UDS
      --json                    Print machine-readable JSON output
  -h, --help                    Show this help message
`;

const APPROVE_HELP = `Usage: mb approve <id> [options]

Approve a quarantined shared memory item (proposed -> active). If the item specifies
replaces_id and the target is active, marks the target as superseded atomically; if
the target is no longer active, marks the item as contested without overwriting.

Without --team: delegates via UDS when the local Daemon is running (Invariant 1).
With --team: calls POST /v1/review/items/:id/approve on the Sync Hub (owner/admin only).

Options:
      --team                    Approve on the Sync Hub team governance queue (owner/admin)
      --expected-version <n>    Required with --team: optimistic concurrency version reviewed
      --reason <text>           Optional approval note recorded in audit/event log
      --resolve-conflict        Explicitly promote an item currently in lifecycle "contested"
      --strategy <name>         Required with --team --resolve-conflict:
                                  keep_current | apply_conflict_event | replace_content
      --conflict-seq <n>        Required with --strategy apply_conflict_event (CONFLICT_CONTESTED seq)
      --title <text>            Required with --strategy replace_content
      --summary <text>          Required with --strategy replace_content
      --body-file <file>        Required with --strategy replace_content (UTF-8 Markdown body)
      --hub-url <url>           Sync Hub base URL override (--team only; https:// or loopback)
      --hub-token-file <file>   0600 file containing Sync Hub session Bearer JWT (--team only)
      --tenant-id <id>          Optional tenant_id hint validated by Sync Hub (--team only)
      --base-dir <dir>          Memory Box base directory (default: ~/.memorybox)
      --vault <dir>             Personal vault directory override (local offline mode)
      --db <file>               SQLite database file override (local offline mode)
      --socket <path>           Daemon Unix Domain Socket path (local mode)
      --token-file <file>       CLI auth token file (0600) for local Daemon UDS
      --json                    Print machine-readable JSON output
  -h, --help                    Show this help message
`;

const REJECT_HELP = `Usage: mb reject <id> [options]

Reject a quarantined shared memory item (proposed | contested -> rejected), keeping
it excluded from search and bootstrap while recording an audit/ledger event.

Without --team: delegates via UDS when the local Daemon is running (Invariant 1).
With --team: calls POST /v1/review/items/:id/reject on the Sync Hub (owner/admin only).

Options:
      --team                    Reject on the Sync Hub team governance queue (owner/admin)
      --expected-version <n>    Required with --team: optimistic concurrency version reviewed
      --reason <text>           Optional rejection reason recorded in audit/event log
      --hub-url <url>           Sync Hub base URL override (--team only; https:// or loopback)
      --hub-token-file <file>   0600 file containing Sync Hub session Bearer JWT (--team only)
      --tenant-id <id>          Optional tenant_id hint validated by Sync Hub (--team only)
      --base-dir <dir>          Memory Box base directory (default: ~/.memorybox)
      --vault <dir>             Personal vault directory override (local offline mode)
      --db <file>               SQLite database file override (local offline mode)
      --socket <path>           Daemon Unix Domain Socket path (local mode)
      --token-file <file>       CLI auth token file (0600) for local Daemon UDS
      --json                    Print machine-readable JSON output
  -h, --help                    Show this help message
`;

const OFFLINE_REVIEW_SCOPES: readonly Scope[] = ['personal', 'project', 'org'];

function emitError(
  io: CliIo,
  jsonOutput: boolean,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): CliExitCode {
  if (jsonOutput) {
    io.stderr(
      `${JSON.stringify({ ok: false, error: { code, message, ...(details !== undefined ? { details } : {}) } })}\n`,
    );
  } else {
    io.stderr(`[${code}] ${message}\n`);
  }
  return EXIT_FAILURE;
}

function parsePositiveIntFlag(raw: string | undefined, flagName: string): number | null {
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return Number.NaN;
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < 1) {
    return Number.NaN;
  }
  void flagName;
  return value;
}

function validateTeamItemId(raw: string | undefined): string | null {
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 200 ||
    trimmed.includes('\0') ||
    /\s/.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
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

function formatHumanTeamReviewList(output: TeamReviewQueueResponse): string {
  if (output.items.length === 0) {
    return `Review queue (team-hub: ${output.tenant_id}): no proposed or contested items pending.\n`;
  }

  const contestedCount = output.items.filter((item) => item.lifecycle === 'contested').length;
  const proposedCount = output.items.length - contestedCount;
  const lines: string[] = [
    `Review queue (team-hub: ${output.tenant_id}): ${output.items.length} item(s) (${proposedCount} proposed, ${contestedCount} contested)${output.has_more ? ' [more available]' : ''}`,
  ];

  for (const item of output.items) {
    const tag = item.lifecycle === 'contested' ? 'CONTESTED' : 'PROPOSED';
    lines.push(
      `  [${tag}] ${item.id} (v${item.version}) | scope=${item.scope} | type=${item.epistemic_type} | origin=${item.origin}`,
    );
    lines.push(`    title: ${item.title}`);
    lines.push(`    summary: ${item.summary}`);
    if (item.replaces_id !== null) {
      lines.push(`    replaces_id: ${item.replaces_id}`);
    }
    if (item.project_id !== null) {
      lines.push(`    project_id: ${item.project_id}`);
    }
    if (item.conflicts.length > 0) {
      lines.push(`    conflicts (${item.conflicts.length}):`);
      for (const conflict of item.conflicts) {
        const incoming =
          conflict.incoming_title !== null ? ` incoming="${conflict.incoming_title}"` : '';
        const reason = conflict.conflict_reason !== null ? ` — ${conflict.conflict_reason}` : '';
        lines.push(
          `      - seq=#${conflict.server_seq} actor=${conflict.actor_id} op=${conflict.requested_operation_type ?? 'unknown'}${incoming}${reason}`,
        );
      }
      lines.push(
        `    resolve: mb approve ${item.id} --team --expected-version ${item.version} --resolve-conflict --strategy keep_current|apply_conflict_event|replace_content`,
      );
    } else {
      lines.push(`    approve: mb approve ${item.id} --team --expected-version ${item.version}`);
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

function formatHumanTeamApprove(output: TeamReviewApproveResponse): string {
  const verb =
    output.action === 'RESOLVE_CONTESTED'
      ? `Resolved (${output.resolution_strategy ?? 'contested'})`
      : 'Approved';
  const suffix = output.status === 'ALREADY_PROCESSED' ? ' [already_processed]' : '';
  const lines = [
    `${verb} (team-hub)${suffix}: ${output.item.id} -> active (v${output.item.version}, seq=#${output.server_seq})`,
    `  scope: ${output.item.scope} | type: ${output.item.epistemic_type} | title: ${output.item.title}`,
  ];
  if (output.item.approved_by !== null) {
    lines.push(`  approved_by: ${output.item.approved_by}`);
  }
  if (output.superseded_item !== null) {
    lines.push(
      `  superseded: ${output.superseded_item.id} (v${output.superseded_item.version}, valid_to=${output.superseded_item.valid_to ?? 'now'})`,
    );
  }
  return `${lines.join('\n')}\n`;
}

function formatHumanTeamApproveConflict(conflict: SyncPushConflictResponse): string {
  const lines = [
    `Conflict detected (team-hub): item ${conflict.entity_id} marked as CONTESTED (v${conflict.current_version}, seq=#${conflict.server_seq})`,
    `  reason: ${conflict.message}`,
    `  next: run "mb review --team --status contested" and resolve with "mb approve ${conflict.entity_id} --team --expected-version ${conflict.current_version} --resolve-conflict --strategy ..."`,
  ];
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

function formatHumanTeamReject(output: TeamReviewRejectResponse): string {
  const suffix = output.status === 'ALREADY_PROCESSED' ? ' [already_processed]' : '';
  const lines = [
    `Rejected (team-hub)${suffix}: ${output.item.id} -> rejected (v${output.item.version}, seq=#${output.server_seq})`,
    `  scope: ${output.item.scope} | type: ${output.item.epistemic_type} | title: ${output.item.title}`,
  ];
  if (output.reason !== null) {
    lines.push(`  reason: ${output.reason}`);
  }
  return `${lines.join('\n')}\n`;
}

interface StorageOrDaemonPaths {
  readonly baseDir: string;
  readonly vaultDir: string;
  readonly dbPath: string;
  readonly socketPath: string;
  readonly tokenFileFlag?: string;
  readonly shouldProbeDaemon: boolean;
  readonly hasLocalOverrides: boolean;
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
  const hasLocalOverrides =
    vaultFlag !== undefined ||
    dbFlag !== undefined ||
    socketFlag !== undefined ||
    tokenFileFlag !== undefined;

  return {
    baseDir: defaults.baseDir,
    vaultDir,
    dbPath,
    socketPath,
    tokenFileFlag,
    shouldProbeDaemon,
    hasLocalOverrides,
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
        team: { type: 'boolean', default: false },
        repo: { type: 'string' },
        project: { type: 'string' },
        scope: { type: 'string' },
        status: { type: 'string' },
        limit: { type: 'string' },
        'hub-url': { type: 'string' },
        'hub-token-file': { type: 'string' },
        'tenant-id': { type: 'string' },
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
  const teamMode = values['team'] === true;

  const hubUrlFlag = typeof values['hub-url'] === 'string' ? values['hub-url'] : undefined;
  const hubTokenFileFlag =
    typeof values['hub-token-file'] === 'string' ? values['hub-token-file'] : undefined;
  const tenantIdFlag = typeof values['tenant-id'] === 'string' ? values['tenant-id'] : undefined;

  if (
    !teamMode &&
    (hubUrlFlag !== undefined || hubTokenFileFlag !== undefined || tenantIdFlag !== undefined)
  ) {
    io.stderr('Usage error: --hub-url, --hub-token-file, and --tenant-id require --team.\n');
    return EXIT_USAGE;
  }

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

  if (teamMode) {
    if (paths.hasLocalOverrides) {
      io.stderr(
        'Usage error: --vault, --db, --socket, and --token-file cannot be combined with --team.\n',
      );
      return EXIT_USAGE;
    }

    const conn = await resolveHubConnection({
      baseDir: paths.baseDir,
      cwd: io.cwd,
      env: io.env,
      explicitHubUrl: hubUrlFlag,
      explicitTokenFile: hubTokenFileFlag,
      explicitTenantId: tenantIdFlag,
    });
    if (!conn.ok) {
      return emitError(io, jsonOutput, conn.code, conn.message);
    }

    const remote = await fetchTeamReviewQueue({
      hubUrl: conn.value.hubUrl,
      authToken: conn.value.authToken,
      tenantId: conn.value.tenantId,
      projectId: resolvedProjectId,
      scope: scopeFilter,
      status: statusFilter,
      limit,
      fetchFn: io.fetchFn,
    });
    if (!remote.ok) {
      return emitError(
        io,
        jsonOutput,
        remote.error.code,
        remote.error.message,
        remote.error.details,
      );
    }

    if (jsonOutput) {
      io.stdout(
        `${JSON.stringify({ ok: true, mode: 'team-hub', review: remote.value }, null, 2)}\n`,
      );
    } else {
      io.stdout(formatHumanTeamReviewList(remote.value));
    }
    return EXIT_OK;
  }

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
        team: { type: 'boolean', default: false },
        'expected-version': { type: 'string' },
        reason: { type: 'string' },
        'resolve-conflict': { type: 'boolean', default: false },
        strategy: { type: 'string' },
        'conflict-seq': { type: 'string' },
        title: { type: 'string' },
        summary: { type: 'string' },
        'body-file': { type: 'string' },
        'hub-url': { type: 'string' },
        'hub-token-file': { type: 'string' },
        'tenant-id': { type: 'string' },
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
  const teamMode = values['team'] === true;

  const expectedVersionFlag =
    typeof values['expected-version'] === 'string' ? values['expected-version'] : undefined;
  const strategyFlag = typeof values['strategy'] === 'string' ? values['strategy'] : undefined;
  const conflictSeqFlag =
    typeof values['conflict-seq'] === 'string' ? values['conflict-seq'] : undefined;
  const titleFlag = typeof values['title'] === 'string' ? values['title'] : undefined;
  const summaryFlag = typeof values['summary'] === 'string' ? values['summary'] : undefined;
  const bodyFileFlag = typeof values['body-file'] === 'string' ? values['body-file'] : undefined;
  const hubUrlFlag = typeof values['hub-url'] === 'string' ? values['hub-url'] : undefined;
  const hubTokenFileFlag =
    typeof values['hub-token-file'] === 'string' ? values['hub-token-file'] : undefined;
  const tenantIdFlag = typeof values['tenant-id'] === 'string' ? values['tenant-id'] : undefined;

  if (
    !teamMode &&
    (expectedVersionFlag !== undefined ||
      strategyFlag !== undefined ||
      conflictSeqFlag !== undefined ||
      titleFlag !== undefined ||
      summaryFlag !== undefined ||
      bodyFileFlag !== undefined ||
      hubUrlFlag !== undefined ||
      hubTokenFileFlag !== undefined ||
      tenantIdFlag !== undefined)
  ) {
    io.stderr(
      'Usage error: --expected-version, --strategy, --conflict-seq, --title, --summary, --body-file, --hub-url, --hub-token-file, and --tenant-id require --team.\n',
    );
    return EXIT_USAGE;
  }

  if (parsed.positionals.length !== 1) {
    io.stderr('Usage error: "mb approve <id>" requires exactly one memory item ID.\n');
    io.stderr(APPROVE_HELP);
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

  if (teamMode) {
    if (paths.hasLocalOverrides) {
      io.stderr(
        'Usage error: --vault, --db, --socket, and --token-file cannot be combined with --team.\n',
      );
      return EXIT_USAGE;
    }

    const itemId = validateTeamItemId(parsed.positionals[0]);
    if (itemId === null) {
      io.stderr(`Invalid memory item id "${parsed.positionals[0]}".\n`);
      return EXIT_USAGE;
    }

    const expectedVersion = parsePositiveIntFlag(expectedVersionFlag, '--expected-version');
    if (expectedVersion === null || Number.isNaN(expectedVersion)) {
      io.stderr(
        'Usage error: "mb approve <id> --team" requires --expected-version <n> (positive integer shown by "mb review --team").\n',
      );
      return EXIT_USAGE;
    }

    let resolutionStrategy: ConflictResolutionStrategy | undefined;
    let conflictEventSeq: number | undefined;
    let overridePayload: { title: string; summary: string; body_md: string } | undefined;

    if (resolveConflict) {
      if (strategyFlag === undefined) {
        io.stderr(
          'Usage error: --resolve-conflict with --team requires --strategy <keep_current|apply_conflict_event|replace_content>.\n',
        );
        return EXIT_USAGE;
      }
      const parsedStrategy = ConflictResolutionStrategySchema.safeParse(strategyFlag.trim());
      if (!parsedStrategy.success) {
        io.stderr(
          `Invalid --strategy "${strategyFlag}": expected keep_current, apply_conflict_event, or replace_content.\n`,
        );
        return EXIT_USAGE;
      }
      resolutionStrategy = parsedStrategy.data;

      if (resolutionStrategy === 'apply_conflict_event') {
        const parsedSeq = parsePositiveIntFlag(conflictSeqFlag, '--conflict-seq');
        if (parsedSeq === null || Number.isNaN(parsedSeq)) {
          io.stderr(
            'Usage error: --strategy apply_conflict_event requires --conflict-seq <n> (positive integer).\n',
          );
          return EXIT_USAGE;
        }
        conflictEventSeq = parsedSeq;
      } else if (resolutionStrategy === 'replace_content') {
        if (titleFlag === undefined || summaryFlag === undefined || bodyFileFlag === undefined) {
          io.stderr(
            'Usage error: --strategy replace_content requires --title <text>, --summary <text>, and --body-file <file>.\n',
          );
          return EXIT_USAGE;
        }
        let bodyMd: string;
        try {
          bodyMd = await fs.readFile(path.resolve(io.cwd, bodyFileFlag), 'utf8');
        } catch (cause) {
          return emitError(
            io,
            jsonOutput,
            'BODY_FILE_READ_ERROR',
            `Failed to read --body-file "${bodyFileFlag}": ${cause instanceof Error ? cause.message : String(cause)}`,
          );
        }
        overridePayload = {
          title: titleFlag.trim(),
          summary: summaryFlag.trim(),
          body_md: bodyMd,
        };
      }
    } else if (
      strategyFlag !== undefined ||
      conflictSeqFlag !== undefined ||
      titleFlag !== undefined ||
      summaryFlag !== undefined ||
      bodyFileFlag !== undefined
    ) {
      io.stderr(
        'Usage error: --strategy, --conflict-seq, --title, --summary, and --body-file require --resolve-conflict.\n',
      );
      return EXIT_USAGE;
    }

    const bodyValidated = TeamReviewApproveBodySchema.safeParse({
      expected_version: expectedVersion,
      ...(reason !== undefined ? { reason } : {}),
      resolve_conflict: resolveConflict,
      ...(resolutionStrategy !== undefined ? { resolution_strategy: resolutionStrategy } : {}),
      ...(conflictEventSeq !== undefined ? { conflict_event_seq: conflictEventSeq } : {}),
      ...(overridePayload !== undefined ? { override: overridePayload } : {}),
    });
    if (!bodyValidated.success) {
      io.stderr(
        `Invalid approve options: ${bodyValidated.error.issues.map((i) => i.message).join('; ')}\n`,
      );
      return EXIT_USAGE;
    }

    const conn = await resolveHubConnection({
      baseDir: paths.baseDir,
      cwd: io.cwd,
      env: io.env,
      explicitHubUrl: hubUrlFlag,
      explicitTokenFile: hubTokenFileFlag,
      explicitTenantId: tenantIdFlag,
    });
    if (!conn.ok) {
      return emitError(io, jsonOutput, conn.code, conn.message);
    }

    const remote = await approveTeamReviewItem({
      hubUrl: conn.value.hubUrl,
      authToken: conn.value.authToken,
      tenantId: conn.value.tenantId,
      itemId,
      payload: bodyValidated.data,
      fetchFn: io.fetchFn,
    });
    if (!remote.ok) {
      return emitError(
        io,
        jsonOutput,
        remote.error.code,
        remote.error.message,
        remote.error.details,
      );
    }

    if (remote.value.kind === 'conflict_contested') {
      if (jsonOutput) {
        io.stdout(
          `${JSON.stringify({ ok: true, mode: 'team-hub', result: remote.value.response }, null, 2)}\n`,
        );
      } else {
        io.stdout(formatHumanTeamApproveConflict(remote.value.response));
      }
      return EXIT_FAILURE;
    }

    if (jsonOutput) {
      io.stdout(
        `${JSON.stringify({ ok: true, mode: 'team-hub', result: remote.value.response }, null, 2)}\n`,
      );
    } else {
      io.stdout(formatHumanTeamApprove(remote.value.response));
    }
    return EXIT_OK;
  }

  // Local mode (without --team): preserve exact ULID validation & Daemon UDS / offline SQLite flow.
  const idParsed = UlidSchema.safeParse(parsed.positionals[0]?.trim());
  if (!idParsed.success) {
    io.stderr(
      `Invalid memory item id "${parsed.positionals[0]}": expected a valid 26-char ULID.\n`,
    );
    return EXIT_USAGE;
  }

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
        team: { type: 'boolean', default: false },
        'expected-version': { type: 'string' },
        reason: { type: 'string' },
        'hub-url': { type: 'string' },
        'hub-token-file': { type: 'string' },
        'tenant-id': { type: 'string' },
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
  const teamMode = values['team'] === true;

  const expectedVersionFlag =
    typeof values['expected-version'] === 'string' ? values['expected-version'] : undefined;
  const hubUrlFlag = typeof values['hub-url'] === 'string' ? values['hub-url'] : undefined;
  const hubTokenFileFlag =
    typeof values['hub-token-file'] === 'string' ? values['hub-token-file'] : undefined;
  const tenantIdFlag = typeof values['tenant-id'] === 'string' ? values['tenant-id'] : undefined;

  if (
    !teamMode &&
    (expectedVersionFlag !== undefined ||
      hubUrlFlag !== undefined ||
      hubTokenFileFlag !== undefined ||
      tenantIdFlag !== undefined)
  ) {
    io.stderr(
      'Usage error: --expected-version, --hub-url, --hub-token-file, and --tenant-id require --team.\n',
    );
    return EXIT_USAGE;
  }

  if (parsed.positionals.length !== 1) {
    io.stderr('Usage error: "mb reject <id>" requires exactly one memory item ID.\n');
    io.stderr(REJECT_HELP);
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

  if (teamMode) {
    if (paths.hasLocalOverrides) {
      io.stderr(
        'Usage error: --vault, --db, --socket, and --token-file cannot be combined with --team.\n',
      );
      return EXIT_USAGE;
    }

    const itemId = validateTeamItemId(parsed.positionals[0]);
    if (itemId === null) {
      io.stderr(`Invalid memory item id "${parsed.positionals[0]}".\n`);
      return EXIT_USAGE;
    }

    const expectedVersion = parsePositiveIntFlag(expectedVersionFlag, '--expected-version');
    if (expectedVersion === null || Number.isNaN(expectedVersion)) {
      io.stderr(
        'Usage error: "mb reject <id> --team" requires --expected-version <n> (positive integer shown by "mb review --team").\n',
      );
      return EXIT_USAGE;
    }

    const conn = await resolveHubConnection({
      baseDir: paths.baseDir,
      cwd: io.cwd,
      env: io.env,
      explicitHubUrl: hubUrlFlag,
      explicitTokenFile: hubTokenFileFlag,
      explicitTenantId: tenantIdFlag,
    });
    if (!conn.ok) {
      return emitError(io, jsonOutput, conn.code, conn.message);
    }

    const remote = await rejectTeamReviewItem({
      hubUrl: conn.value.hubUrl,
      authToken: conn.value.authToken,
      tenantId: conn.value.tenantId,
      itemId,
      payload: {
        expected_version: expectedVersion,
        ...(reason !== undefined ? { reason } : {}),
      },
      fetchFn: io.fetchFn,
    });
    if (!remote.ok) {
      return emitError(
        io,
        jsonOutput,
        remote.error.code,
        remote.error.message,
        remote.error.details,
      );
    }

    if (jsonOutput) {
      io.stdout(
        `${JSON.stringify({ ok: true, mode: 'team-hub', result: remote.value }, null, 2)}\n`,
      );
    } else {
      io.stdout(formatHumanTeamReject(remote.value));
    }
    return EXIT_OK;
  }

  // Local mode (without --team)
  const idParsed = UlidSchema.safeParse(parsed.positionals[0]?.trim());
  if (!idParsed.success) {
    io.stderr(
      `Invalid memory item id "${parsed.positionals[0]}": expected a valid 26-char ULID.\n`,
    );
    return EXIT_USAGE;
  }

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
