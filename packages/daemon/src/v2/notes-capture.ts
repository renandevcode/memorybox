import {
  MemoryItemSchema,
  NotesCaptureInputSchema,
  computeMemoryContentHash,
  deriveNoteSummary,
  deriveNoteTitle,
  err,
  generateUlid,
  ok,
  type MemoryItem,
  type NotesCaptureOutput,
  type Result,
} from '@memorybox/core';
import { redactText } from '@memorybox/redaction';
import { assertHasCapability, assertProjectAllowed, deriveWriteOrigin } from '../auth/session.js';
import type { SessionRecord } from '../auth/token-store.js';
import { DaemonError } from '../errors.js';
import { deriveRepoId } from '../repo-context.js';
import type { V2ServiceContext } from './work-item-service.js';

/**
 * Handles `notes.capture` over UDS (P2 / SEC-001 / SEC-008):
 * - Sanitizes and masks secrets deterministically via `@memorybox/redaction` (`redactText`).
 * - Stores personal textual notes as canonical Markdown in `~/.memorybox/personal/` + SQLite index.
 * - Never activates or mutates shared (`project` / `org`) facts.
 */
export async function handleNotesCapture(
  ctx: V2ServiceContext,
  session: SessionRecord,
  params: unknown,
): Promise<Result<NotesCaptureOutput, DaemonError>> {
  const capCheck = assertHasCapability(session, 'notes:capture');
  if (!capCheck.ok) {
    return capCheck;
  }

  if (!session.allowed_scopes.includes('personal')) {
    return err(
      new DaemonError(
        'SCOPE_VIOLATION',
        `Session for "${session.client_kind}" is not authorized to capture personal notes`,
      ),
    );
  }

  const parsed = NotesCaptureInputSchema.safeParse(params);
  if (!parsed.success) {
    return err(
      new DaemonError('INVALID_REQUEST', 'Invalid notes.capture parameters', {
        details: { issues: parsed.error.issues },
      }),
    );
  }

  const input = parsed.data;
  const projectId =
    input.project_id ?? (input.repo_path !== undefined ? deriveRepoId(input.repo_path) : null);
  const projectCheck = assertProjectAllowed(session, projectId);
  if (!projectCheck.ok) {
    return projectCheck;
  }

  // SEC-008: Deterministically redact all secrets before persistence
  const textRedaction = redactText(input.text);
  const titleRedaction = input.title !== undefined ? redactText(input.title) : null;
  const totalRedactions = textRedaction.findings.length + (titleRedaction?.findings.length ?? 0);
  const redacted = textRedaction.changed || (titleRedaction?.changed ?? false);

  const safeBody = textRedaction.redacted.trim() || '[REDACTED]';
  const safeTitle =
    titleRedaction !== null && titleRedaction.redacted.trim().length > 0
      ? titleRedaction.redacted.trim().slice(0, 200)
      : deriveNoteTitle(safeBody);
  const safeSummary = deriveNoteSummary(safeBody, safeTitle);

  const nowIso = ctx.now().toISOString();
  const id = generateUlid();
  const origin = deriveWriteOrigin(session);
  const sourceRef =
    input.source_ref ??
    (input.channel !== undefined
      ? `notes.capture:${input.channel}:${session.client_kind}`
      : `notes.capture:${session.client_kind}`);

  const candidate: MemoryItem = {
    id,
    tenant_id: null,
    project_id: projectId,
    scope: 'personal',
    epistemic_type: 'observation',
    lifecycle: 'active',
    origin,
    title: safeTitle,
    summary: safeSummary,
    body_md: safeBody,
    valid_from: nowIso,
    valid_to: null,
    replaces_id: null,
    authority: input.authority ?? 'observation',
    ...(input.anchor !== undefined ? { anchor: input.anchor } : {}),
    ...(input.audience !== undefined ? { audience: input.audience } : {}),
    related_paths: input.related_paths ?? [],
    commit_sha: null,
    provenance: {
      author_id: session.user_id,
      source_ref: sourceRef,
      session_id: session.token_id,
    },
    version: 1,
    content_hash: computeMemoryContentHash({
      title: safeTitle,
      summary: safeSummary,
      body_md: safeBody,
    }),
    updated_at: nowIso,
  };

  const validated = MemoryItemSchema.safeParse(candidate);
  if (!validated.success) {
    return err(
      new DaemonError('INVALID_REQUEST', 'Constructed personal note failed validation', {
        details: { issues: validated.error.issues },
      }),
    );
  }

  const saved = await ctx.storage.savePersonalItem(validated.data);
  if (!saved.ok) {
    return err(new DaemonError('STORAGE_ERROR', saved.error.message, { cause: saved.error }));
  }

  return ok({
    as_of: nowIso,
    id: validated.data.id,
    scope: 'personal',
    lifecycle: 'active',
    title: validated.data.title,
    summary: validated.data.summary,
    file_path: saved.value.relativePath,
    redacted,
    redaction_count: totalRedactions,
  });
}
