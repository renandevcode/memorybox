import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as path from 'node:path';
import {
  CliHandoffOutputSchema,
  CliNoteOutputSchema,
  CliNotifyAckOutputSchema,
  CliNotifyListOutputSchema,
  CliNotifySendOutputSchema,
  CliSummaryOutputSchema,
  ContextBootstrapOutputSchema,
  DaemonHealthOutputSchema,
  DaemonResponseSchema,
  LintRepoOutputSchema,
  MetricsSummaryOutputSchema,
  NotesCaptureOutputSchema,
  ReceiptGetOutputSchema,
  ReceiptListOutputSchema,
  ReindexOutputSchema,
  ReviewApproveOutputSchema,
  ReviewListOutputSchema,
  ReviewRejectOutputSchema,
  SessionStatusOutputSchema,
  SessionTaintOutputSchema,
  SessionUntaintOutputSchema,
  SyncRunOutputSchema,
  TelemetryResetOutputSchema,
  TelemetrySetOutputSchema,
  TelemetryStatusOutputSchema,
  WorkCheckpointOutputSchema,
  WorkLinkOutputSchema,
  err,
  ok,
  type CliHandoffInput,
  type CliHandoffOutput,
  type CliNoteInput,
  type CliNoteOutput,
  type CliNotifyAckInput,
  type CliNotifyAckOutput,
  type CliNotifyListInput,
  type CliNotifyListOutput,
  type CliNotifySendInput,
  type CliNotifySendOutput,
  type CliSummaryInput,
  type CliSummaryOutput,
  type ContextBootstrapInput,
  type ContextBootstrapOutput,
  type DaemonHealthOutput,
  type DaemonMethod,
  type DaemonRequest,
  type LintRepoInput,
  type LintRepoOutput,
  type MetricsSummaryInput,
  type MetricsSummaryOutput,
  type NotesCaptureInput,
  type NotesCaptureOutput,
  type ReceiptGetInput,
  type ReceiptGetOutput,
  type ReceiptListInput,
  type ReceiptListOutput,
  type ReindexInput,
  type ReindexOutput,
  type Result,
  type ReviewApproveInput,
  type ReviewApproveOutput,
  type ReviewListInput,
  type ReviewListOutput,
  type ReviewRejectInput,
  type ReviewRejectOutput,
  type SessionStatusInput,
  type SessionStatusOutput,
  type SessionTaintInput,
  type SessionTaintOutput,
  type SessionUntaintInput,
  type SessionUntaintOutput,
  type SyncRunInput,
  type SyncRunOutput,
  type TelemetryResetOutput,
  type TelemetrySetInput,
  type TelemetrySetOutput,
  type TelemetryStatusOutput,
  type WorkCheckpointInput,
  type WorkCheckpointOutput,
  type WorkLinkInput,
  type WorkLinkOutput,
  McpContextCompileOutputSchema,
  type McpContextCompileInput,
  type McpContextCompileOutput,
} from '@memorybox/core';
import { z } from 'zod';
import type { ZodType, ZodTypeDef } from 'zod';

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_FRAME_BYTES = 1024 * 1024;

export interface CliUdsError {
  readonly code:
    | 'TOKEN_MISSING'
    | 'TOKEN_INSECURE_PERMISSIONS'
    | 'TOKEN_READ_ERROR'
    | 'DAEMON_CONNECTION_ERROR'
    | 'DAEMON_TIMEOUT'
    | 'DAEMON_PROTOCOL_ERROR'
    | 'DAEMON_REMOTE_ERROR';
  readonly message: string;
  readonly remoteCode?: string;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

/**
 * Probes whether an active daemon is listening on the given Unix Domain Socket path.
 */
export async function isDaemonSocketActive(socketPath: string, timeoutMs = 500): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.createConnection({ path: socketPath });
    let settled = false;

    const finish = (active: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(active);
    };

    const timer = setTimeout(() => {
      finish(false);
    }, timeoutMs);

    socket.once('connect', () => {
      finish(true);
    });

    socket.once('error', () => {
      finish(false);
    });
  });
}

async function readTokenFromFile(tokenFilePath: string): Promise<Result<string, CliUdsError>> {
  const resolved = path.resolve(tokenFilePath);
  try {
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) {
      return err({
        code: 'TOKEN_READ_ERROR',
        message: `Token path "${resolved}" is not a regular file`,
      });
    }

    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      return err({
        code: 'TOKEN_INSECURE_PERMISSIONS',
        message: `Refusing to read token file "${resolved}" with insecure permissions (${(stat.mode & 0o777).toString(8)}); expected 0600`,
      });
    }

    const raw = (await fs.readFile(resolved, 'utf8')).trim();
    if (raw.length === 0) {
      return err({
        code: 'TOKEN_MISSING',
        message: `Token file "${resolved}" is empty`,
      });
    }

    return ok(raw);
  } catch (cause) {
    if (isErrnoException(cause) && cause.code === 'ENOENT') {
      return err({
        code: 'TOKEN_MISSING',
        message: `Token file not found: "${resolved}"`,
      });
    }
    return err({
      code: 'TOKEN_READ_ERROR',
      message: `Failed to read token file "${resolved}": ${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }
}

export interface ResolveCliTokenOptions {
  readonly explicitTokenFile?: string;
  readonly defaultTokenFile: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export async function resolveCliToken(
  options: ResolveCliTokenOptions,
): Promise<Result<string, CliUdsError>> {
  if (options.explicitTokenFile !== undefined) {
    return readTokenFromFile(path.resolve(options.cwd, options.explicitTokenFile));
  }

  const envTokenFile = options.env['MEMORYBOX_TOKEN_FILE']?.trim();
  if (envTokenFile !== undefined && envTokenFile.length > 0) {
    return readTokenFromFile(path.resolve(options.cwd, envTokenFile));
  }

  const envToken = options.env['MEMORYBOX_TOKEN']?.trim();
  if (envToken !== undefined && envToken.length > 0) {
    return ok(envToken);
  }

  return readTokenFromFile(options.defaultTokenFile);
}

async function sendDaemonRequest<TOutput>(
  socketPath: string,
  token: string,
  method: DaemonMethod,
  params: unknown,
  outputSchema: ZodType<TOutput, ZodTypeDef, unknown>,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<TOutput, CliUdsError>> {
  const requestId = randomUUID();
  const request: DaemonRequest = {
    id: requestId,
    token,
    method,
    params,
  };

  const payload = `${JSON.stringify(request)}\n`;
  if (Buffer.byteLength(payload, 'utf8') > MAX_FRAME_BYTES) {
    return err({
      code: 'DAEMON_PROTOCOL_ERROR',
      message: `Serialized ${method} request exceeds maximum UDS frame size`,
    });
  }

  return new Promise<Result<TOutput, CliUdsError>>((resolve) => {
    const socket = net.createConnection({ path: socketPath });
    let settled = false;
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    const finish = (result: Result<TOutput, CliUdsError>): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish(
        err({
          code: 'DAEMON_TIMEOUT',
          message: `Daemon ${method} request timed out after ${timeoutMs}ms`,
        }),
      );
    }, timeoutMs);

    socket.once('connect', () => {
      socket.write(payload, 'utf8');
    });

    socket.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_FRAME_BYTES) {
        finish(
          err({
            code: 'DAEMON_PROTOCOL_ERROR',
            message: 'Daemon response exceeded maximum UDS frame size',
          }),
        );
        return;
      }

      chunks.push(chunk);
      const newlineIdx = chunk.indexOf(0x0a);
      if (newlineIdx === -1) {
        return;
      }

      const raw = Buffer.concat(chunks).toString('utf8');
      const firstLine = raw.split('\n', 1)[0]?.trim() ?? '';

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(firstLine);
      } catch {
        finish(
          err({
            code: 'DAEMON_PROTOCOL_ERROR',
            message: 'Daemon returned invalid JSON frame',
          }),
        );
        return;
      }

      const parsedEnvelope = DaemonResponseSchema.safeParse(parsedJson);
      if (!parsedEnvelope.success) {
        finish(
          err({
            code: 'DAEMON_PROTOCOL_ERROR',
            message: 'Daemon response did not match protocol envelope',
          }),
        );
        return;
      }

      if (parsedEnvelope.data.id !== requestId) {
        finish(
          err({
            code: 'DAEMON_PROTOCOL_ERROR',
            message: 'Daemon response id mismatch',
          }),
        );
        return;
      }

      if (!parsedEnvelope.data.ok) {
        finish(
          err({
            code: 'DAEMON_REMOTE_ERROR',
            remoteCode: parsedEnvelope.data.error.code,
            message: `[${parsedEnvelope.data.error.code}] ${parsedEnvelope.data.error.message}`,
          }),
        );
        return;
      }

      const parsedResult = outputSchema.safeParse(parsedEnvelope.data.result);
      if (!parsedResult.success) {
        finish(
          err({
            code: 'DAEMON_PROTOCOL_ERROR',
            message: `Daemon ${method} response failed schema validation`,
          }),
        );
        return;
      }

      finish(ok(parsedResult.data));
    });

    socket.once('error', (cause) => {
      finish(
        err({
          code: 'DAEMON_CONNECTION_ERROR',
          message: `Failed to communicate with daemon at "${socketPath}": ${cause.message}`,
        }),
      );
    });

    socket.once('end', () => {
      finish(
        err({
          code: 'DAEMON_PROTOCOL_ERROR',
          message: 'Daemon closed connection before sending a response',
        }),
      );
    });
  });
}

export async function callDaemonHealth(
  socketPath: string,
  token: string,
  timeoutMs = 3_000,
): Promise<Result<DaemonHealthOutput, CliUdsError>> {
  return sendDaemonRequest(socketPath, token, 'health', {}, DaemonHealthOutputSchema, timeoutMs);
}

export async function callDaemonReindex(
  socketPath: string,
  token: string,
  params: ReindexInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<ReindexOutput, CliUdsError>> {
  return sendDaemonRequest(socketPath, token, 'reindex', params, ReindexOutputSchema, timeoutMs);
}

export async function callDaemonHandoff(
  socketPath: string,
  token: string,
  params: CliHandoffInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<CliHandoffOutput, CliUdsError>> {
  return sendDaemonRequest(
    socketPath,
    token,
    'cli_handoff',
    params,
    CliHandoffOutputSchema,
    timeoutMs,
  );
}

/** MCP-shaped `context_compile`: the same ContextCompileEngine path agents use. */
export async function callDaemonContextCompile(
  socketPath: string,
  token: string,
  params: McpContextCompileInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<McpContextCompileOutput, CliUdsError>> {
  return sendDaemonRequest(
    socketPath,
    token,
    'context_compile',
    params,
    McpContextCompileOutputSchema,
    timeoutMs,
  );
}

export const CliSessionCaptureOutputSchema = z.object({
  queued: z.boolean(),
  job_id: z.string().nullable(),
  reason: z.enum(['queued', 'trivial', 'queue_full', 'already_captured']),
});
export type CliSessionCaptureOutput = z.infer<typeof CliSessionCaptureOutputSchema>;

/** Enqueues a Stop-hook transcript for background silent capture (returns right after enqueue). */
export async function callDaemonCliSessionCapture(
  socketPath: string,
  token: string,
  params: { readonly repo_path: string; readonly transcript_text: string },
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<CliSessionCaptureOutput, CliUdsError>> {
  return sendDaemonRequest(
    socketPath,
    token,
    'cli_session_capture',
    params,
    CliSessionCaptureOutputSchema,
    timeoutMs,
  );
}

export async function callDaemonCliNote(
  socketPath: string,
  token: string,
  params: CliNoteInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<CliNoteOutput, CliUdsError>> {
  return sendDaemonRequest(socketPath, token, 'cli_note', params, CliNoteOutputSchema, timeoutMs);
}

export async function callDaemonCliNotifySend(
  socketPath: string,
  token: string,
  params: CliNotifySendInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<CliNotifySendOutput, CliUdsError>> {
  return sendDaemonRequest(
    socketPath,
    token,
    'cli_notify_send',
    params,
    CliNotifySendOutputSchema,
    timeoutMs,
  );
}

export async function callDaemonCliNotifyList(
  socketPath: string,
  token: string,
  params: CliNotifyListInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<CliNotifyListOutput, CliUdsError>> {
  return sendDaemonRequest(
    socketPath,
    token,
    'cli_notify_list',
    params,
    CliNotifyListOutputSchema,
    timeoutMs,
  );
}

export async function callDaemonCliNotifyAck(
  socketPath: string,
  token: string,
  params: CliNotifyAckInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<CliNotifyAckOutput, CliUdsError>> {
  return sendDaemonRequest(
    socketPath,
    token,
    'cli_notify_ack',
    params,
    CliNotifyAckOutputSchema,
    timeoutMs,
  );
}

export async function callDaemonReviewList(
  socketPath: string,
  token: string,
  params: ReviewListInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<ReviewListOutput, CliUdsError>> {
  return sendDaemonRequest(
    socketPath,
    token,
    'review_list',
    params,
    ReviewListOutputSchema,
    timeoutMs,
  );
}

export async function callDaemonReviewApprove(
  socketPath: string,
  token: string,
  params: ReviewApproveInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<ReviewApproveOutput, CliUdsError>> {
  return sendDaemonRequest(
    socketPath,
    token,
    'review_approve',
    params,
    ReviewApproveOutputSchema,
    timeoutMs,
  );
}

export async function callDaemonReviewReject(
  socketPath: string,
  token: string,
  params: ReviewRejectInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<ReviewRejectOutput, CliUdsError>> {
  return sendDaemonRequest(
    socketPath,
    token,
    'review_reject',
    params,
    ReviewRejectOutputSchema,
    timeoutMs,
  );
}

export async function callDaemonSessionStatus(
  socketPath: string,
  token: string,
  params: SessionStatusInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<SessionStatusOutput, CliUdsError>> {
  return sendDaemonRequest(
    socketPath,
    token,
    'session_status',
    params,
    SessionStatusOutputSchema,
    timeoutMs,
  );
}

export async function callDaemonSessionTaint(
  socketPath: string,
  token: string,
  params: SessionTaintInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<SessionTaintOutput, CliUdsError>> {
  return sendDaemonRequest(
    socketPath,
    token,
    'session_taint',
    params,
    SessionTaintOutputSchema,
    timeoutMs,
  );
}

export async function callDaemonSessionUntaint(
  socketPath: string,
  token: string,
  params: SessionUntaintInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<SessionUntaintOutput, CliUdsError>> {
  return sendDaemonRequest(
    socketPath,
    token,
    'session_untaint',
    params,
    SessionUntaintOutputSchema,
    timeoutMs,
  );
}

export async function callDaemonReceiptList(
  socketPath: string,
  token: string,
  params: ReceiptListInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<ReceiptListOutput, CliUdsError>> {
  return sendDaemonRequest(
    socketPath,
    token,
    'receipt_list',
    params,
    ReceiptListOutputSchema,
    timeoutMs,
  );
}

export async function callDaemonReceiptGet(
  socketPath: string,
  token: string,
  params: ReceiptGetInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<ReceiptGetOutput, CliUdsError>> {
  return sendDaemonRequest(
    socketPath,
    token,
    'receipt_get',
    params,
    ReceiptGetOutputSchema,
    timeoutMs,
  );
}

export async function callDaemonLintRepo(
  socketPath: string,
  token: string,
  params: LintRepoInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<LintRepoOutput, CliUdsError>> {
  return sendDaemonRequest(socketPath, token, 'lint_repo', params, LintRepoOutputSchema, timeoutMs);
}

export async function callDaemonSyncRun(
  socketPath: string,
  token: string,
  params: SyncRunInput,
  timeoutMs = 30_000,
): Promise<Result<SyncRunOutput, CliUdsError>> {
  return sendDaemonRequest(socketPath, token, 'sync_run', params, SyncRunOutputSchema, timeoutMs);
}

export async function callDaemonContextBootstrap(
  socketPath: string,
  token: string,
  params: ContextBootstrapInput,
  timeoutMs = 3_500,
): Promise<Result<ContextBootstrapOutput, CliUdsError>> {
  return sendDaemonRequest(
    socketPath,
    token,
    'context_bootstrap',
    params,
    ContextBootstrapOutputSchema,
    timeoutMs,
  );
}

export async function callDaemonCliSummary(
  socketPath: string,
  token: string,
  params: CliSummaryInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<CliSummaryOutput, CliUdsError>> {
  return sendDaemonRequest(
    socketPath,
    token,
    'cli_summary',
    params,
    CliSummaryOutputSchema,
    timeoutMs,
  );
}

export async function callDaemonTelemetryStatus(
  socketPath: string,
  token: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<TelemetryStatusOutput, CliUdsError>> {
  return sendDaemonRequest(
    socketPath,
    token,
    'telemetry_status',
    {},
    TelemetryStatusOutputSchema,
    timeoutMs,
  );
}

export async function callDaemonTelemetrySet(
  socketPath: string,
  token: string,
  params: TelemetrySetInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<TelemetrySetOutput, CliUdsError>> {
  return sendDaemonRequest(
    socketPath,
    token,
    'telemetry_set',
    params,
    TelemetrySetOutputSchema,
    timeoutMs,
  );
}

export async function callDaemonTelemetryReset(
  socketPath: string,
  token: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<TelemetryResetOutput, CliUdsError>> {
  return sendDaemonRequest(
    socketPath,
    token,
    'telemetry_reset',
    {},
    TelemetryResetOutputSchema,
    timeoutMs,
  );
}

export async function callDaemonMetricsSummary(
  socketPath: string,
  token: string,
  params: MetricsSummaryInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<MetricsSummaryOutput, CliUdsError>> {
  return sendDaemonRequest(
    socketPath,
    token,
    'metrics_summary',
    params,
    MetricsSummaryOutputSchema,
    timeoutMs,
  );
}

export async function callDaemonWorkLink(
  socketPath: string,
  token: string,
  params: WorkLinkInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<WorkLinkOutput, CliUdsError>> {
  return sendDaemonRequest(socketPath, token, 'work.link', params, WorkLinkOutputSchema, timeoutMs);
}

export async function callDaemonWorkCheckpoint(
  socketPath: string,
  token: string,
  params: WorkCheckpointInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<WorkCheckpointOutput, CliUdsError>> {
  return sendDaemonRequest(
    socketPath,
    token,
    'work.checkpoint',
    params,
    WorkCheckpointOutputSchema,
    timeoutMs,
  );
}

export async function callDaemonNotesCapture(
  socketPath: string,
  token: string,
  params: NotesCaptureInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Result<NotesCaptureOutput, CliUdsError>> {
  return sendDaemonRequest(
    socketPath,
    token,
    'notes.capture',
    params,
    NotesCaptureOutputSchema,
    timeoutMs,
  );
}
