import { createHash } from 'node:crypto';
import { err, ok, type Result } from '@memorybox/core';
import { redactText } from '@memorybox/redaction';
import { z } from 'zod';
import { assertProjectAllowed } from '../../auth/session.js';
import type { SessionRecord } from '../../auth/token-store.js';
import { DaemonError } from '../../errors.js';
import { deriveRepoId } from '../../repo-context.js';
import { CAPTURE_MIN_CANDIDATE_CHARS } from './candidate-extractor.js';
import type { SessionCaptureWorker } from './capture-worker.js';

export const CAPTURE_TRANSCRIPT_MAX_CHARS = 200_000;

/**
 * Only `repo_path` and `transcript_text` are read. Any other field in the payload (provider,
 * session_id, captured_at, origin, trust...) is stripped by the schema and never used (SEC-003).
 */
export const CliSessionCaptureInputSchema = z.object({
  repo_path: z.string().trim().min(1).max(1000),
  transcript_text: z.string().max(CAPTURE_TRANSCRIPT_MAX_CHARS),
});

export interface CliSessionCaptureOutput {
  readonly queued: boolean;
  readonly job_id: string | null;
  readonly reason: 'queued' | 'trivial' | 'queue_full' | 'already_captured';
}

/**
 * `cli_session_capture` (Etapa 2a): called by the Stop hook through the CLI channel. It only
 * validates, redacts (SEC-008) and enqueues; extraction and quarantine writes happen later in the
 * background worker, so the hook never waits on them.
 */
export function handleCliSessionCapture(
  worker: SessionCaptureWorker,
  session: SessionRecord,
  params: unknown,
): Result<CliSessionCaptureOutput, DaemonError> {
  // SEC-001 / SEC-003: only the authenticated human CLI channel may enqueue session captures.
  if (session.client_kind !== 'cli') {
    return err(
      new DaemonError(
        'FORBIDDEN',
        `cli_session_capture is restricted to the cli channel, got "${session.client_kind}"`,
      ),
    );
  }

  const parsed = CliSessionCaptureInputSchema.safeParse(params);
  if (!parsed.success) {
    return err(
      new DaemonError('INVALID_REQUEST', 'Invalid cli_session_capture parameters', {
        details: { issues: parsed.error.issues },
      }),
    );
  }

  const projectId = deriveRepoId(parsed.data.repo_path);
  const projectCheck = assertProjectAllowed(session, projectId);
  if (!projectCheck.ok) {
    return projectCheck;
  }

  // SEC-008: redaction happens before anything is persisted, including the queue row.
  const redacted = redactText(parsed.data.transcript_text).redacted;
  if (redacted.trim().length < CAPTURE_MIN_CANDIDATE_CHARS) {
    return ok({ queued: false, job_id: null, reason: 'trivial' });
  }

  const sourceHash = createHash('sha256').update(redacted, 'utf8').digest('hex');
  if (worker.isAlreadyCaptured(session.token_id, sourceHash)) {
    return ok({ queued: false, job_id: null, reason: 'already_captured' });
  }
  const enqueued = worker.enqueue({
    token_id: session.token_id,
    client_kind: session.client_kind,
    user_id: session.user_id,
    tenant_id: session.tenant_id,
    project_id: projectId,
    text_redacted: redacted,
    source_hash: sourceHash,
    captured_at: new Date().toISOString(),
  });
  if (!enqueued.ok) {
    if (enqueued.error.code === 'CAPTURE_QUEUE_FULL') {
      return ok({ queued: false, job_id: null, reason: 'queue_full' });
    }
    return err(new DaemonError('STORAGE_ERROR', enqueued.error.message, { cause: enqueued.error }));
  }
  return ok({ queued: true, job_id: enqueued.value, reason: 'queued' });
}
