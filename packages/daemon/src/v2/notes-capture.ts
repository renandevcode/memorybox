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
  type NotesCaptureAuthority,
  type NotesCaptureOutput,
  type Result,
} from '@memorybox/core';
import { redactText } from '@memorybox/redaction';
import { assertHasCapability, assertProjectAllowed, deriveWriteOrigin } from '../auth/session.js';
import type { SessionRecord } from '../auth/token-store.js';
import { DaemonError } from '../errors.js';
import { deriveRepoId } from '../repo-context.js';
import type { V2ServiceContext } from './work-item-service.js';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * SEC-003: Derives the effective authority for `notes.capture` strictly from the authenticated
 * session channel (`session.client_kind`), rejecting any attempt to escalate to binding
 * `policy` or `decision` authority (or `convention` from non-human channels).
 */
function resolveNotesCaptureAuthority(
  session: SessionRecord,
  requestedAuthority: unknown,
): Result<NotesCaptureAuthority, DaemonError> {
  if (requestedAuthority === undefined) {
    return ok('observation');
  }

  if (requestedAuthority === 'policy' || requestedAuthority === 'decision') {
    return err(
      new DaemonError(
        'FORBIDDEN',
        `notes.capture cannot assign binding authority "${requestedAuthority}" to personal notes (SEC-003)`,
        {
          details: {
            requested_authority: requestedAuthority,
            client_kind: session.client_kind,
            allowed_authorities:
              session.client_kind === 'cli' ? ['observation', 'convention'] : ['observation'],
          },
        },
      ),
    );
  }

  if (requestedAuthority === 'convention') {
    if (session.client_kind !== 'cli') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `Authenticated channel "${session.client_kind}" cannot assign authority "convention" in notes.capture (SEC-003)`,
          {
            details: {
              requested_authority: requestedAuthority,
              client_kind: session.client_kind,
              allowed_authorities: ['observation'],
            },
          },
        ),
      );
    }
    return ok('convention');
  }

  if (requestedAuthority === 'observation') {
    return ok('observation');
  }

  return err(
    new DaemonError('INVALID_REQUEST', 'Invalid notes.capture authority value', {
      details: { requested_authority: requestedAuthority },
    }),
  );
}

/**
 * Handles `notes.capture` over UDS (P2 / SEC-001 / SEC-003 / SEC-008):
 * - Enforces channel-derived authority ceiling (never `policy` or `decision`, SEC-003).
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

  // SEC-003: Explicitly reject forged authority escalation before schema coercion/persistence.
  if (isPlainRecord(params) && 'authority' in params) {
    const preCheck = resolveNotesCaptureAuthority(session, params['authority']);
    if (!preCheck.ok) {
      return preCheck;
    }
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
  const authorityRes = resolveNotesCaptureAuthority(session, input.authority);
  if (!authorityRes.ok) {
    return authorityRes;
  }
  const effectiveAuthority = authorityRes.value;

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
    authority: effectiveAuthority,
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
