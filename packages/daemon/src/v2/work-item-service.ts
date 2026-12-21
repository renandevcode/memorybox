import {
  WorkCheckpointInputSchema,
  WorkLinkInputSchema,
  err,
  ok,
  type Result,
  type WorkCheckpointOutput,
  type WorkCheckpointSource,
  type WorkItemLeaseOwner,
  type WorkLinkOutput,
} from '@memorybox/core';
import { redactText } from '@memorybox/redaction';
import type { LocalStorage } from '@memorybox/storage-local';
import { assertHasCapability, assertProjectAllowed } from '../auth/session.js';
import type { SessionRecord } from '../auth/token-store.js';
import { DaemonError } from '../errors.js';
import { deriveRepoId } from '../repo-context.js';
import { truncateText } from '../token-budget.js';

export interface V2ServiceContext {
  readonly storage: LocalStorage;
  readonly now: () => Date;
}

function redactAndClamp(raw: string, maxChars: number): string {
  const redacted = redactText(raw).redacted.trim();
  const clamped = truncateText(redacted, maxChars);
  return clamped.length > 0 ? clamped : 'REDACTED';
}

function redactList(items: readonly string[] | undefined, maxChars = 240): string[] {
  if (items === undefined || items.length === 0) {
    return [];
  }
  const out: string[] = [];
  for (const entry of items) {
    const cleaned = redactText(entry).redacted.trim();
    if (cleaned.length > 0) {
      out.push(truncateText(cleaned, maxChars));
    }
  }
  return out;
}

export function handleWorkLink(
  ctx: V2ServiceContext,
  session: SessionRecord,
  params: unknown,
): Result<WorkLinkOutput, DaemonError> {
  const capCheck = assertHasCapability(session, 'work:link');
  if (!capCheck.ok) {
    return capCheck;
  }

  const parsed = WorkLinkInputSchema.safeParse(params);
  if (!parsed.success) {
    return err(
      new DaemonError('INVALID_REQUEST', 'Invalid work.link parameters', {
        details: { issues: parsed.error.issues },
      }),
    );
  }

  const input = parsed.data;
  const repoId = input.repo_id ?? deriveRepoId(input.repo_path!);
  const projectCheck = assertProjectAllowed(session, repoId);
  if (!projectCheck.ok) {
    return projectCheck;
  }

  const nowIso = ctx.now().toISOString();
  const workspaceId = input.workspace_id ?? session.tenant_id ?? 'local';
  const callerLeaseOwner: WorkItemLeaseOwner =
    session.client_kind === 'orchestrator' ? 'orchestrator' : 'human';
  const allowForceLease = input.force_lease === true && session.client_kind === 'cli';

  const upsertRes = ctx.storage.upsertWorkItem({
    work_item_id: input.work_item_id,
    workspace_id: workspaceId,
    repo_id: repoId,
    title: redactAndClamp(input.title, 240),
    touches_paths: input.touches_paths,
    status: input.status,
    lease_owner: input.lease_owner,
    lease_run_id: input.lease_run_id,
    alias_of: input.alias_of,
    force_lease: allowForceLease,
    caller_lease_owner: callerLeaseOwner,
    now: nowIso,
  });

  if (!upsertRes.ok) {
    return err(
      new DaemonError(
        upsertRes.error.code === 'NOT_FOUND'
          ? 'NOT_FOUND'
          : upsertRes.error.code === 'INVALID_QUERY'
            ? 'INVALID_REQUEST'
            : 'STORAGE_ERROR',
        upsertRes.error.message,
        { cause: upsertRes.error },
      ),
    );
  }

  return ok({
    as_of: nowIso,
    created: upsertRes.value.created,
    lease_conflict: upsertRes.value.lease_conflict,
    work_item: upsertRes.value.work_item,
  });
}

export function handleWorkCheckpoint(
  ctx: V2ServiceContext,
  session: SessionRecord,
  params: unknown,
): Result<WorkCheckpointOutput, DaemonError> {
  const capCheck = assertHasCapability(session, 'work:checkpoint');
  if (!capCheck.ok) {
    return capCheck;
  }

  const parsed = WorkCheckpointInputSchema.safeParse(params);
  if (!parsed.success) {
    return err(
      new DaemonError('INVALID_REQUEST', 'Invalid work.checkpoint parameters', {
        details: { issues: parsed.error.issues },
      }),
    );
  }

  const input = parsed.data;
  const nowIso = ctx.now().toISOString();
  let targetWorkItemId = input.work_item_id;

  if (targetWorkItemId !== undefined) {
    const existing = ctx.storage.getWorkItemById(targetWorkItemId);
    if (!existing.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', existing.error.message, { cause: existing.error }),
      );
    }
    if (existing.value === null) {
      if (input.repo_id === undefined && input.repo_path === undefined) {
        return err(new DaemonError('NOT_FOUND', `WorkItem "${targetWorkItemId}" was not found`));
      }
      const repoId = input.repo_id ?? deriveRepoId(input.repo_path!);
      const projectCheck = assertProjectAllowed(session, repoId);
      if (!projectCheck.ok) {
        return projectCheck;
      }
      const created = ctx.storage.upsertWorkItem({
        work_item_id: targetWorkItemId,
        workspace_id: input.workspace_id ?? session.tenant_id ?? 'local',
        repo_id: repoId,
        title: redactAndClamp(input.title ?? input.objective, 240),
        lease_owner: session.client_kind === 'orchestrator' ? 'orchestrator' : 'human',
        caller_lease_owner: session.client_kind === 'orchestrator' ? 'orchestrator' : 'human',
        now: nowIso,
      });
      if (!created.ok) {
        return err(
          new DaemonError('STORAGE_ERROR', created.error.message, { cause: created.error }),
        );
      }
    } else {
      const projectCheck = assertProjectAllowed(session, existing.value.repo_id);
      if (!projectCheck.ok) {
        return projectCheck;
      }
    }
  } else {
    const repoId = input.repo_id ?? deriveRepoId(input.repo_path!);
    const projectCheck = assertProjectAllowed(session, repoId);
    if (!projectCheck.ok) {
      return projectCheck;
    }

    const latestRes = ctx.storage.getLatestActiveWorkItemByRepo(repoId);
    if (!latestRes.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', latestRes.error.message, { cause: latestRes.error }),
      );
    }

    if (latestRes.value !== null) {
      targetWorkItemId = latestRes.value.work_item_id;
    } else {
      const created = ctx.storage.upsertWorkItem({
        workspace_id: input.workspace_id ?? session.tenant_id ?? 'local',
        repo_id: repoId,
        title: redactAndClamp(input.title ?? input.objective, 240),
        lease_owner: session.client_kind === 'orchestrator' ? 'orchestrator' : 'human',
        caller_lease_owner: session.client_kind === 'orchestrator' ? 'orchestrator' : 'human',
        now: nowIso,
      });
      if (!created.ok) {
        return err(
          new DaemonError('STORAGE_ERROR', created.error.message, { cause: created.error }),
        );
      }
      targetWorkItemId = created.value.work_item.work_item_id;
    }
  }

  let source: WorkCheckpointSource;
  let provider: string;
  if (session.client_kind === 'orchestrator') {
    source = 'orchestrator_outbox';
    provider = 'orchestrator';
  } else if (session.client_kind === 'cli') {
    source = input.source ?? 'manual';
    provider = input.provider ?? 'cli';
  } else {
    source = input.source ?? 'interactive_hook';
    provider = session.client_kind;
  }

  const redactedObjective = redactAndClamp(input.objective, 600);
  const redactedNextAction =
    input.next_action !== undefined && input.next_action !== null
      ? redactAndClamp(input.next_action, 320)
      : null;

  const appended = ctx.storage.appendWorkCheckpoint({
    work_item_id: targetWorkItemId,
    source,
    provider,
    base_commit: input.base_commit ?? null,
    workspace_digest: input.workspace_digest ?? null,
    objective: redactedObjective,
    verified: redactList(input.verified),
    changes: redactList(input.changes),
    pending: redactList(input.pending),
    decisions: input.decisions ?? [],
    next_action: redactedNextAction,
    now: nowIso,
  });

  if (!appended.ok) {
    return err(
      new DaemonError(
        appended.error.code === 'NOT_FOUND' ? 'NOT_FOUND' : 'STORAGE_ERROR',
        appended.error.message,
        { cause: appended.error },
      ),
    );
  }

  return ok({
    as_of: nowIso,
    lease_conflict: appended.value.lease_conflict,
    work_item: appended.value.work_item,
    checkpoint: appended.value.checkpoint,
  });
}

/**
 * Mirrors a captured interactive/explicit HandoffPacket into the active repository WorkItem
 * so WorkCheckpoint continuity stays up to date with zero extra UDS round-trips.
 */
export function mirrorHandoffToWorkCheckpoint(
  ctx: V2ServiceContext,
  input: {
    readonly repoId: string;
    readonly provider: string;
    readonly source: 'interactive_hook' | 'explicit_handoff';
    readonly baseCommit: string | null;
    readonly objective: string;
    readonly changes: readonly string[];
    readonly pending: readonly string[];
    readonly nextAction: string | null;
    readonly workspaceId?: string;
  },
): void {
  const nowIso = ctx.now().toISOString();
  const latestRes = ctx.storage.getLatestActiveWorkItemByRepo(input.repoId);
  if (!latestRes.ok) {
    return;
  }

  let workItemId = latestRes.value?.work_item_id;
  if (workItemId === undefined) {
    const created = ctx.storage.upsertWorkItem({
      workspace_id: input.workspaceId ?? 'local',
      repo_id: input.repoId,
      title: redactAndClamp(input.objective, 240),
      touches_paths: input.changes,
      lease_owner: 'human',
      caller_lease_owner: 'human',
      now: nowIso,
    });
    if (!created.ok) {
      return;
    }
    workItemId = created.value.work_item.work_item_id;
  }

  const prevCp = ctx.storage.getLatestWorkCheckpointByWorkItem(workItemId);
  const carryVerified = prevCp.ok && prevCp.value !== null ? prevCp.value.verified : [];
  const carryDecisions = prevCp.ok && prevCp.value !== null ? prevCp.value.decisions : [];

  ctx.storage.appendWorkCheckpoint({
    work_item_id: workItemId,
    source: input.source,
    provider: input.provider,
    base_commit: input.baseCommit,
    objective: redactAndClamp(input.objective, 600),
    verified: carryVerified,
    changes: redactList(input.changes),
    pending: redactList(input.pending),
    decisions: carryDecisions,
    next_action:
      input.nextAction !== null && input.nextAction.trim().length > 0
        ? redactAndClamp(input.nextAction, 320)
        : null,
    now: nowIso,
  });
}
