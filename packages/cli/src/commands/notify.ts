import * as path from 'node:path';
import { parseArgs } from 'node:util';
import {
  TEAM_NOTIFY_MAX_LIMIT,
  TEAM_NOTIFY_MAX_SUMMARY_LENGTH,
  TEAM_NOTIFY_MAX_TTL_HOURS,
  UlidSchema,
  sanitizeNotificationSummary,
  type CliNotifyAckOutput,
  type CliNotifyListOutput,
  type CliNotifySendOutput,
  type ListNotificationsResponse,
  type SendNotificationResponse,
  type TeamNotificationRecord,
} from '@memorybox/core';
import {
  ackHubNotification,
  fetchHubNotifications,
  sendHubNotification,
} from '../hub-notify-client.js';
import { resolveDaemonPaths, resolveHubConnection } from '../setup/index.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';
import {
  callDaemonCliNotifyAck,
  callDaemonCliNotifyList,
  callDaemonCliNotifySend,
  isDaemonSocketActive,
  resolveCliToken,
} from '../uds-client.js';

const MAX_NOTIFY_STDIN_BYTES = 4 * 1024;
const STDIN_READ_TIMEOUT_MS = 2_000;

const NOTIFY_HELP = `Usage: mb notify --to <principal_id> "<summary>" [options]
       printf '%s' "<summary>" | mb notify --to <principal_id> [options]

Send a short sanitized team notification (<= ${TEAM_NOTIFY_MAX_SUMMARY_LENGTH} chars) with verified sender
provenance, secret scanning, rate limiting, and automatic expiration.

Without --queue: posts directly to Sync Hub (POST /v1/notifications).
With --queue:    enqueues SEND_NOTIFY offline in the local Daemon sync_outbox (via UDS).

Options:
      --to <principal_id>       Required recipient principal_id in the same tenant
      --project <id>            Optional project_id scoping this notification
      --repo <dir>              Optional repository path override (offline --queue project auto-detect)
      --ref <ulid>              Optional referenced MemoryItem ULID
      --urgent                  Mark notification as urgent (prioritized in context_bootstrap)
      --ttl-hours <n>           Expiration in hours (1..${TEAM_NOTIFY_MAX_TTL_HOURS}, default: 168 = 7d)
      --queue                   Queue offline via local Daemon UDS instead of calling Sync Hub now
      --hub-url <url>           Sync Hub base URL override (https:// or loopback)
      --hub-token-file <file>   0600 file containing Sync Hub session Bearer JWT
      --tenant-id <id>          Corporate tenant_id override
      --base-dir <dir>          Memory Box base directory (default: ~/.memorybox)
      --socket <path>           Daemon Unix Domain Socket path (--queue mode)
      --token-file <file>       CLI auth token file (0600) for local Daemon UDS
      --json                    Print machine-readable JSON output
  -h, --help                    Show this help message
`;

const NOTIFICATIONS_HELP = `Usage: mb notifications [options]

List pending team notifications addressed to you (excludes acked and expired by default).
Without --remote: reads locally synced notifications via Daemon UDS (protected by LeaseGuard).
With --remote:    queries Sync Hub directly (GET /v1/notifications).

Options:
      --remote                  Query Sync Hub directly instead of local Daemon cache
      --project <id>            Filter by project_id (still includes org-wide notices)
      --repo <dir>              Derive project_id from repository path (local mode)
      --all                     Include already acknowledged notifications
      --include-expired         Include expired notifications
      --limit <n>               Maximum notifications to list (1..${TEAM_NOTIFY_MAX_LIMIT}, default: 50)
      --hub-url <url>           Sync Hub base URL override (--remote only)
      --hub-token-file <file>   0600 file containing Sync Hub session Bearer JWT (--remote only)
      --tenant-id <id>          Corporate tenant_id override
      --base-dir <dir>          Memory Box base directory (default: ~/.memorybox)
      --socket <path>           Daemon Unix Domain Socket path (local mode)
      --token-file <file>       CLI auth token file (0600) for local Daemon UDS
      --json                    Print machine-readable JSON output
  -h, --help                    Show this help message
`;

const ACK_HELP = `Usage: mb ack <notification_id> [options]

Acknowledge a team notification addressed to you so it no longer appears in context_bootstrap.
Without --queue: acknowledges directly on Sync Hub (POST /v1/notifications/:id/ack) and syncs
                 the local Daemon projection if running.
With --queue:    marks acknowledged locally via Daemon UDS and queues ACK_NOTIFY for "mb sync".

Options:
      --queue                   Mark locally and enqueue ACK_NOTIFY offline via Daemon UDS
      --hub-url <url>           Sync Hub base URL override (https:// or loopback)
      --hub-token-file <file>   0600 file containing Sync Hub session Bearer JWT
      --tenant-id <id>          Corporate tenant_id override
      --base-dir <dir>          Memory Box base directory (default: ~/.memorybox)
      --socket <path>           Daemon Unix Domain Socket path
      --token-file <file>       CLI auth token file (0600) for local Daemon UDS
      --json                    Print machine-readable JSON output
  -h, --help                    Show this help message
`;

function emitError(
  io: CliIo,
  jsonOutput: boolean,
  code: string,
  message: string,
  exitCode: CliExitCode = EXIT_FAILURE,
  extra?: Record<string, unknown>,
): CliExitCode {
  if (jsonOutput) {
    io.stderr(`${JSON.stringify({ ok: false, error: { code, message, ...(extra ?? {}) } })}\n`);
  } else {
    io.stderr(`[${code}] ${message}\n`);
  }
  return exitCode;
}

async function readNotifyStdin(io: CliIo): Promise<string> {
  if (io.readStdin !== undefined) {
    return io.readStdin();
  }
  if (process.stdin.isTTY) {
    return '';
  }

  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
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
      resolve(Buffer.concat(chunks).toString('utf8'));
    };

    const onData = (chunk: Buffer | string): void => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      const remaining = MAX_NOTIFY_STDIN_BYTES - totalBytes;
      if (remaining > 0) {
        chunks.push(buf.subarray(0, remaining));
        totalBytes += Math.min(buf.length, remaining);
      }
      if (totalBytes >= MAX_NOTIFY_STDIN_BYTES) {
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

function formatNotificationLine(n: TeamNotificationRecord): string {
  const urgentTag = n.urgent ? '[URGENT] ' : '';
  const statusTag = n.acked_at !== null ? ' [ACKED]' : '';
  const refTag = n.ref_memory_id !== null ? ` ref=${n.ref_memory_id}` : '';
  const projTag = n.project_id !== null ? ` project=${n.project_id}` : '';
  return `- ${urgentTag}[NOTIFY] ${n.id}${statusTag} from=${n.from_principal_id}${projTag}${refTag}\n  ${n.summary}\n  expires=${n.expires_at}`;
}

export async function runNotifyCommand(args: readonly string[], io: CliIo): Promise<CliExitCode> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args,
      strict: true,
      allowPositionals: true,
      options: {
        to: { type: 'string' },
        project: { type: 'string' },
        repo: { type: 'string' },
        ref: { type: 'string' },
        urgent: { type: 'boolean', default: false },
        'ttl-hours': { type: 'string' },
        queue: { type: 'boolean', default: false },
        'hub-url': { type: 'string' },
        'hub-token-file': { type: 'string' },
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
      `Invalid arguments for "mb notify": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    io.stderr(NOTIFY_HELP);
    return EXIT_USAGE;
  }

  const values = parsed.values;
  const jsonOutput = values['json'] === true;

  if (values['help'] === true) {
    io.stdout(NOTIFY_HELP);
    return EXIT_OK;
  }

  const toPrincipal = typeof values['to'] === 'string' ? values['to'].trim() : '';
  if (toPrincipal.length === 0) {
    return emitError(
      io,
      jsonOutput,
      'INVALID_ARGS',
      'Missing required --to <principal_id> option.',
      EXIT_USAGE,
    );
  }

  let rawSummary = parsed.positionals.join(' ').trim();
  if (rawSummary.length === 0) {
    rawSummary = (await readNotifyStdin(io)).trim();
  }
  if (rawSummary.length === 0) {
    return emitError(
      io,
      jsonOutput,
      'INVALID_ARGS',
      'Missing notification text. Usage: mb notify --to <principal> "<summary>"',
      EXIT_USAGE,
    );
  }

  const sanitized = sanitizeNotificationSummary(rawSummary, TEAM_NOTIFY_MAX_SUMMARY_LENGTH);
  if (!sanitized.ok) {
    return emitError(io, jsonOutput, 'INVALID_ARGS', sanitized.error, EXIT_USAGE);
  }

  const refMemoryId = typeof values['ref'] === 'string' ? values['ref'].trim() : undefined;
  if (refMemoryId !== undefined && !UlidSchema.safeParse(refMemoryId).success) {
    return emitError(
      io,
      jsonOutput,
      'INVALID_ARGS',
      `Invalid --ref "${refMemoryId}": expected a 26-character ULID.`,
      EXIT_USAGE,
    );
  }

  let ttlHours: number | undefined;
  if (typeof values['ttl-hours'] === 'string') {
    const parsedTtl = Number.parseInt(values['ttl-hours'].trim(), 10);
    if (!Number.isInteger(parsedTtl) || parsedTtl < 1 || parsedTtl > TEAM_NOTIFY_MAX_TTL_HOURS) {
      return emitError(
        io,
        jsonOutput,
        'INVALID_ARGS',
        `Invalid --ttl-hours: expected integer between 1 and ${TEAM_NOTIFY_MAX_TTL_HOURS}.`,
        EXIT_USAGE,
      );
    }
    ttlHours = parsedTtl;
  }

  const projectFlag = typeof values['project'] === 'string' ? values['project'].trim() : undefined;
  const repoFlag = typeof values['repo'] === 'string' ? values['repo'].trim() : undefined;
  const tenantIdFlag =
    typeof values['tenant-id'] === 'string' ? values['tenant-id'].trim() : undefined;
  const baseDirFlag = typeof values['base-dir'] === 'string' ? values['base-dir'] : undefined;
  const socketFlag = typeof values['socket'] === 'string' ? values['socket'] : undefined;
  const tokenFileFlag = typeof values['token-file'] === 'string' ? values['token-file'] : undefined;
  const hubUrlFlag = typeof values['hub-url'] === 'string' ? values['hub-url'] : undefined;
  const hubTokenFileFlag =
    typeof values['hub-token-file'] === 'string' ? values['hub-token-file'] : undefined;
  const urgent = values['urgent'] === true;
  const queueOffline = values['queue'] === true;

  const defaults = resolveDaemonPaths(io, { baseDirFlag });

  if (queueOffline) {
    const socketPath =
      socketFlag !== undefined ? path.resolve(io.cwd, socketFlag) : defaults.socketPath;
    if (!(await isDaemonSocketActive(socketPath))) {
      return emitError(
        io,
        jsonOutput,
        'DAEMON_NOT_RUNNING',
        `Local Daemon is not running at "${socketPath}". Start it with "mb daemon start" before queuing notifications.`,
      );
    }

    const tokenResult = await resolveCliToken({
      explicitTokenFile: tokenFileFlag,
      defaultTokenFile: path.join(path.dirname(socketPath), 'cli.token'),
      cwd: io.cwd,
      env: io.env,
    });
    if (!tokenResult.ok) {
      return emitError(io, jsonOutput, tokenResult.error.code, tokenResult.error.message);
    }

    const res = await callDaemonCliNotifySend(socketPath, tokenResult.value, {
      to_principal_id: toPrincipal,
      summary: sanitized.value,
      ...(projectFlag !== undefined ? { project_id: projectFlag } : {}),
      ...(repoFlag !== undefined ? { repo_path: path.resolve(io.cwd, repoFlag) } : {}),
      ...(refMemoryId !== undefined ? { ref_memory_id: refMemoryId } : {}),
      urgent,
      ...(ttlHours !== undefined ? { ttl_hours: ttlHours } : {}),
      ...(tenantIdFlag !== undefined ? { tenant_id: tenantIdFlag } : {}),
    });
    if (!res.ok) {
      return emitError(io, jsonOutput, res.error.remoteCode ?? res.error.code, res.error.message);
    }

    const out: CliNotifySendOutput = res.value;
    if (jsonOutput) {
      io.stdout(`${JSON.stringify({ ok: true, mode: 'queued', ...out })}\n`);
    } else {
      io.stdout(
        `Queued notification ${out.id} -> ${out.to_principal_id} (outbox=${out.outbox_operation_id}; run "mb sync" to deliver)\n`,
      );
    }
    return EXIT_OK;
  }

  // Online mode: POST /v1/notifications directly on Sync Hub
  const hubConn = await resolveHubConnection({
    baseDir: defaults.baseDir,
    cwd: io.cwd,
    env: io.env,
    explicitHubUrl: hubUrlFlag,
    explicitTokenFile: hubTokenFileFlag,
    explicitTenantId: tenantIdFlag,
  });
  if (!hubConn.ok) {
    return emitError(io, jsonOutput, hubConn.code, hubConn.message);
  }

  const sent = await sendHubNotification({
    hubUrl: hubConn.value.hubUrl,
    authToken: hubConn.value.authToken,
    tenantId: hubConn.value.tenantId,
    fetchFn: io.fetchFn,
    payload: {
      to_principal_id: toPrincipal,
      summary: sanitized.value,
      project_id: projectFlag ?? null,
      ref_memory_id: refMemoryId ?? null,
      urgent,
      ...(ttlHours !== undefined ? { ttl_hours: ttlHours } : {}),
    },
  });
  if (!sent.ok) {
    return emitError(
      io,
      jsonOutput,
      sent.error.code,
      sent.error.message,
      EXIT_FAILURE,
      sent.error.retryAfterSeconds !== undefined
        ? { retry_after_seconds: sent.error.retryAfterSeconds }
        : undefined,
    );
  }

  const out: SendNotificationResponse = sent.value;
  if (jsonOutput) {
    io.stdout(`${JSON.stringify({ ok: true, mode: 'hub', ...out })}\n`);
  } else {
    io.stdout(
      `Sent notification ${out.id} -> ${out.notification.to_principal_id} (status=${out.status}, seq=${out.server_seq}, expires=${out.notification.expires_at})\n`,
    );
  }
  return EXIT_OK;
}

export async function runNotificationsCommand(
  args: readonly string[],
  io: CliIo,
): Promise<CliExitCode> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args,
      strict: true,
      allowPositionals: false,
      options: {
        remote: { type: 'boolean', default: false },
        project: { type: 'string' },
        repo: { type: 'string' },
        all: { type: 'boolean', default: false },
        'include-expired': { type: 'boolean', default: false },
        limit: { type: 'string' },
        'hub-url': { type: 'string' },
        'hub-token-file': { type: 'string' },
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
      `Invalid arguments for "mb notifications": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    io.stderr(NOTIFICATIONS_HELP);
    return EXIT_USAGE;
  }

  const values = parsed.values;
  const jsonOutput = values['json'] === true;

  if (values['help'] === true) {
    io.stdout(NOTIFICATIONS_HELP);
    return EXIT_OK;
  }

  let limit: number | undefined;
  if (typeof values['limit'] === 'string') {
    const parsedLimit = Number.parseInt(values['limit'].trim(), 10);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > TEAM_NOTIFY_MAX_LIMIT) {
      return emitError(
        io,
        jsonOutput,
        'INVALID_ARGS',
        `Invalid --limit: expected integer between 1 and ${TEAM_NOTIFY_MAX_LIMIT}.`,
        EXIT_USAGE,
      );
    }
    limit = parsedLimit;
  }

  const remote = values['remote'] === true;
  const projectFlag = typeof values['project'] === 'string' ? values['project'].trim() : undefined;
  const repoFlag = typeof values['repo'] === 'string' ? values['repo'].trim() : undefined;
  const includeAcked = values['all'] === true;
  const includeExpired = values['include-expired'] === true;
  const tenantIdFlag =
    typeof values['tenant-id'] === 'string' ? values['tenant-id'].trim() : undefined;
  const baseDirFlag = typeof values['base-dir'] === 'string' ? values['base-dir'] : undefined;
  const socketFlag = typeof values['socket'] === 'string' ? values['socket'] : undefined;
  const tokenFileFlag = typeof values['token-file'] === 'string' ? values['token-file'] : undefined;
  const hubUrlFlag = typeof values['hub-url'] === 'string' ? values['hub-url'] : undefined;
  const hubTokenFileFlag =
    typeof values['hub-token-file'] === 'string' ? values['hub-token-file'] : undefined;

  const defaults = resolveDaemonPaths(io, { baseDirFlag });

  if (remote) {
    const hubConn = await resolveHubConnection({
      baseDir: defaults.baseDir,
      cwd: io.cwd,
      env: io.env,
      explicitHubUrl: hubUrlFlag,
      explicitTokenFile: hubTokenFileFlag,
      explicitTenantId: tenantIdFlag,
    });
    if (!hubConn.ok) {
      return emitError(io, jsonOutput, hubConn.code, hubConn.message);
    }

    const fetched = await fetchHubNotifications({
      hubUrl: hubConn.value.hubUrl,
      authToken: hubConn.value.authToken,
      tenantId: hubConn.value.tenantId,
      fetchFn: io.fetchFn,
      ...(projectFlag !== undefined ? { projectId: projectFlag } : {}),
      includeAcked,
      includeExpired,
      ...(limit !== undefined ? { limit } : {}),
    });
    if (!fetched.ok) {
      return emitError(io, jsonOutput, fetched.error.code, fetched.error.message);
    }

    const out: ListNotificationsResponse = fetched.value;
    if (jsonOutput) {
      io.stdout(`${JSON.stringify({ ok: true, mode: 'hub', ...out })}\n`);
    } else if (out.notifications.length === 0) {
      io.stdout('No notifications.\n');
    } else {
      io.stdout(
        `Notifications (${out.notifications.length}, tenant=${out.tenant_id}):\n${out.notifications.map(formatNotificationLine).join('\n')}\n`,
      );
    }
    return EXIT_OK;
  }

  // Local mode via Daemon UDS (LeaseGuard enforced)
  const socketPath =
    socketFlag !== undefined ? path.resolve(io.cwd, socketFlag) : defaults.socketPath;
  if (!(await isDaemonSocketActive(socketPath))) {
    return emitError(
      io,
      jsonOutput,
      'DAEMON_NOT_RUNNING',
      `Local Daemon is not running at "${socketPath}". Start it with "mb daemon start" or pass --remote.`,
    );
  }

  const tokenResult = await resolveCliToken({
    explicitTokenFile: tokenFileFlag,
    defaultTokenFile: path.join(path.dirname(socketPath), 'cli.token'),
    cwd: io.cwd,
    env: io.env,
  });
  if (!tokenResult.ok) {
    return emitError(io, jsonOutput, tokenResult.error.code, tokenResult.error.message);
  }

  const listed = await callDaemonCliNotifyList(socketPath, tokenResult.value, {
    ...(tenantIdFlag !== undefined ? { tenant_id: tenantIdFlag } : {}),
    ...(projectFlag !== undefined ? { project_id: projectFlag } : {}),
    ...(repoFlag !== undefined ? { repo_path: path.resolve(io.cwd, repoFlag) } : {}),
    include_acked: includeAcked,
    include_expired: includeExpired,
    ...(limit !== undefined ? { limit } : {}),
  });
  if (!listed.ok) {
    return emitError(
      io,
      jsonOutput,
      listed.error.remoteCode ?? listed.error.code,
      listed.error.message,
    );
  }

  const out: CliNotifyListOutput = listed.value;
  if (jsonOutput) {
    io.stdout(`${JSON.stringify({ ok: true, mode: 'local', ...out })}\n`);
  } else if (out.notifications.length === 0) {
    io.stdout('No pending notifications.\n');
  } else {
    io.stdout(
      `Notifications (${out.notifications.length}, tenant=${out.tenant_id}):\n${out.notifications.map(formatNotificationLine).join('\n')}\n`,
    );
  }
  return EXIT_OK;
}

export async function runAckCommand(args: readonly string[], io: CliIo): Promise<CliExitCode> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args,
      strict: true,
      allowPositionals: true,
      options: {
        queue: { type: 'boolean', default: false },
        'hub-url': { type: 'string' },
        'hub-token-file': { type: 'string' },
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
      `Invalid arguments for "mb ack": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    io.stderr(ACK_HELP);
    return EXIT_USAGE;
  }

  const values = parsed.values;
  const jsonOutput = values['json'] === true;

  if (values['help'] === true) {
    io.stdout(ACK_HELP);
    return EXIT_OK;
  }

  const notificationId = parsed.positionals[0]?.trim() ?? '';
  if (notificationId.length === 0 || parsed.positionals.length !== 1) {
    return emitError(
      io,
      jsonOutput,
      'INVALID_ARGS',
      'Usage: mb ack <notification_id> [options]',
      EXIT_USAGE,
    );
  }
  if (!UlidSchema.safeParse(notificationId).success) {
    return emitError(
      io,
      jsonOutput,
      'INVALID_ARGS',
      `Invalid notification ID "${notificationId}": expected a 26-character ULID.`,
      EXIT_USAGE,
    );
  }

  const queueOffline = values['queue'] === true;
  const tenantIdFlag =
    typeof values['tenant-id'] === 'string' ? values['tenant-id'].trim() : undefined;
  const baseDirFlag = typeof values['base-dir'] === 'string' ? values['base-dir'] : undefined;
  const socketFlag = typeof values['socket'] === 'string' ? values['socket'] : undefined;
  const tokenFileFlag = typeof values['token-file'] === 'string' ? values['token-file'] : undefined;
  const hubUrlFlag = typeof values['hub-url'] === 'string' ? values['hub-url'] : undefined;
  const hubTokenFileFlag =
    typeof values['hub-token-file'] === 'string' ? values['hub-token-file'] : undefined;

  const defaults = resolveDaemonPaths(io, { baseDirFlag });
  const socketPath =
    socketFlag !== undefined ? path.resolve(io.cwd, socketFlag) : defaults.socketPath;

  if (queueOffline) {
    if (!(await isDaemonSocketActive(socketPath))) {
      return emitError(
        io,
        jsonOutput,
        'DAEMON_NOT_RUNNING',
        `Local Daemon is not running at "${socketPath}". Start it with "mb daemon start" before queuing acks.`,
      );
    }

    const tokenResult = await resolveCliToken({
      explicitTokenFile: tokenFileFlag,
      defaultTokenFile: path.join(path.dirname(socketPath), 'cli.token'),
      cwd: io.cwd,
      env: io.env,
    });
    if (!tokenResult.ok) {
      return emitError(io, jsonOutput, tokenResult.error.code, tokenResult.error.message);
    }

    const res = await callDaemonCliNotifyAck(socketPath, tokenResult.value, {
      id: notificationId,
      ...(tenantIdFlag !== undefined ? { tenant_id: tenantIdFlag } : {}),
      enqueue_outbox: true,
    });
    if (!res.ok) {
      return emitError(io, jsonOutput, res.error.remoteCode ?? res.error.code, res.error.message);
    }

    const out: CliNotifyAckOutput = res.value;
    if (jsonOutput) {
      io.stdout(`${JSON.stringify({ ok: true, mode: 'queued', ...out })}\n`);
    } else {
      io.stdout(
        `Acknowledged notification ${out.id} locally (acked_at=${out.acked_at}${out.queued_for_sync ? `; outbox=${out.outbox_operation_id}` : ''})\n`,
      );
    }
    return EXIT_OK;
  }

  // Online mode: POST /v1/notifications/:id/ack on Sync Hub + best-effort local projection sync
  const hubConn = await resolveHubConnection({
    baseDir: defaults.baseDir,
    cwd: io.cwd,
    env: io.env,
    explicitHubUrl: hubUrlFlag,
    explicitTokenFile: hubTokenFileFlag,
    explicitTenantId: tenantIdFlag,
  });
  if (!hubConn.ok) {
    return emitError(io, jsonOutput, hubConn.code, hubConn.message);
  }

  const acked = await ackHubNotification({
    hubUrl: hubConn.value.hubUrl,
    authToken: hubConn.value.authToken,
    tenantId: hubConn.value.tenantId,
    fetchFn: io.fetchFn,
    notificationId,
  });
  if (!acked.ok) {
    return emitError(io, jsonOutput, acked.error.code, acked.error.message);
  }

  // Best-effort local projection update so next context_bootstrap hides it immediately.
  let localSynced = false;
  if (await isDaemonSocketActive(socketPath, 300)) {
    const tokenResult = await resolveCliToken({
      explicitTokenFile: tokenFileFlag,
      defaultTokenFile: path.join(path.dirname(socketPath), 'cli.token'),
      cwd: io.cwd,
      env: io.env,
    });
    if (tokenResult.ok) {
      const localRes = await callDaemonCliNotifyAck(socketPath, tokenResult.value, {
        id: notificationId,
        ...(hubConn.value.tenantId !== null ? { tenant_id: hubConn.value.tenantId } : {}),
        acked_at: acked.value.acked_at,
        enqueue_outbox: false,
      });
      localSynced = localRes.ok;
    }
  }

  if (jsonOutput) {
    io.stdout(
      `${JSON.stringify({ ok: true, mode: 'hub', local_synced: localSynced, ...acked.value })}\n`,
    );
  } else {
    io.stdout(
      `Acknowledged notification ${acked.value.id} (status=${acked.value.status}, seq=${acked.value.server_seq}, acked_at=${acked.value.acked_at})\n`,
    );
  }
  return EXIT_OK;
}
