import {
  EventReceiptSchema,
  OutboxEventEnvelopeSchema,
  deriveProvenanceFromCredential,
  type AuthenticatedCredential,
  type EventReceipt,
  type OutboxEventEnvelope,
} from '@memorybox/contracts';
import {
  MemoryItemSchema,
  computeMemoryContentHash,
  err,
  generateUlid,
  isValidUlid,
  ok,
  type MemoryItem,
  type Result,
  type WorkCheckpointDecision,
} from '@memorybox/core';
import { redactText } from '@memorybox/redaction';
import { StorageError, type LocalStorage } from '@memorybox/storage-local';
import { assertHasCapability } from '../auth/session.js';
import type { SessionRecord } from '../auth/token-store.js';
import { DaemonError } from '../errors.js';
import { deriveSummaryFromBody, truncateText } from '../token-budget.js';
import type { V2ServiceContext } from './work-item-service.js';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function redactSafe(value: string, maxChars: number): string {
  const redacted = redactText(value).redacted.trim();
  const clamped = truncateText(redacted, maxChars);
  return clamped.length > 0 ? clamped : 'REDACTED';
}

function buildAuthenticatedCredential(
  session: SessionRecord,
  envelope: OutboxEventEnvelope,
): AuthenticatedCredential {
  if (session.client_kind === 'orchestrator') {
    // SEC-003: Orchestrator UDS tokens NEVER produce origin: 'human' on their own;
    // any self-declared origin: 'human' in the payload is downgraded to 'system' / 'gate'.
    return {
      principal_type: 'orchestrator',
      channel: envelope.event_type === 'gate.finished' ? 'control_plane_gate' : 'uds_orchestrator',
    };
  }

  if (session.client_kind === 'cli') {
    const humanMessageId = envelope.provenance.human_message_id;
    const rawText = envelope.provenance.raw_text;
    if (
      typeof humanMessageId === 'string' &&
      humanMessageId.length > 0 &&
      typeof rawText === 'string'
    ) {
      return {
        principal_type: 'human',
        channel: 'interactive_verified',
        human_message_id: humanMessageId,
        raw_text: rawText,
      };
    }
    return {
      principal_type: 'agent',
      channel: 'agent_runtime',
    };
  }

  return {
    principal_type: 'agent',
    channel: 'agent_runtime',
  };
}

function resolveEventWorkItemId(
  storage: LocalStorage,
  envelope: OutboxEventEnvelope,
): string | null {
  switch (envelope.event_type) {
    case 'work.linked':
      return envelope.payload.work_item.work_item_id;
    case 'run.started':
      if (envelope.payload.work_item_id !== undefined) {
        return envelope.payload.work_item_id;
      }
      break;
    case 'checkpoint.recorded':
      return envelope.payload.work_item_id;
    default:
      break;
  }

  const byStream = storage.findWorkItemIdByStream(envelope.stream);
  if (byStream.ok && byStream.value !== null) {
    return byStream.value;
  }

  const activeOrch = storage.findLatestOrchestratorWorkItem();
  if (activeOrch.ok && activeOrch.value !== null) {
    return activeOrch.value.work_item_id;
  }

  return null;
}

function projectEventWithinTx(options: {
  readonly storage: LocalStorage;
  readonly session: SessionRecord;
  readonly envelope: OutboxEventEnvelope;
  readonly resolvedWorkItemId: string | null;
  readonly nowIso: string;
  readonly onDeduplicated?: (equivalentItemId: string) => void;
}): Result<{ readonly projected: boolean; readonly workItemId?: string | null }, StorageError> {
  const { storage, session, envelope, resolvedWorkItemId, nowIso } = options;

  switch (envelope.event_type) {
    case 'work.linked': {
      const ref = envelope.payload.work_item;
      const upsert = storage.upsertWorkItem({
        work_item_id: ref.work_item_id,
        workspace_id: ref.workspace_id,
        repo_id: ref.repo_id,
        epoch: ref.epoch ?? 0,
        title: redactSafe(ref.title ?? `WorkItem ${ref.work_item_id}`, 240),
        touches_paths: ref.touches_paths ?? [],
        status: 'active',
        lease_owner: 'orchestrator',
        caller_lease_owner: 'orchestrator',
        now: nowIso,
      });
      if (!upsert.ok) return upsert;
      return ok({ projected: true, workItemId: upsert.value.work_item.work_item_id });
    }

    case 'run.started': {
      const workItemId = envelope.payload.work_item_id ?? resolvedWorkItemId;
      if (workItemId === null) {
        return ok({ projected: true, workItemId: null });
      }
      const existing = storage.getWorkItemById(workItemId);
      if (!existing.ok) return existing;
      if (existing.value !== null) {
        const updated = storage.upsertWorkItem({
          work_item_id: workItemId,
          workspace_id: existing.value.workspace_id,
          repo_id: existing.value.repo_id,
          title: existing.value.title,
          lease_owner: 'orchestrator',
          lease_run_id: envelope.payload.run_id,
          caller_lease_owner: 'orchestrator',
          now: nowIso,
        });
        if (!updated.ok) return updated;
      }
      return ok({ projected: true, workItemId });
    }

    case 'checkpoint.recorded': {
      const payload = envelope.payload;
      const existingItem = storage.getWorkItemById(payload.work_item_id);
      if (!existingItem.ok) return existingItem;

      if (existingItem.value === null) {
        const created = storage.upsertWorkItem({
          work_item_id: payload.work_item_id,
          workspace_id: session.tenant_id ?? 'local',
          repo_id: 'unknown',
          epoch: envelope.epoch ?? 0,
          title: redactSafe(payload.summary, 240),
          lease_owner: 'orchestrator',
          caller_lease_owner: 'orchestrator',
          now: nowIso,
        });
        if (!created.ok) return created;
      }

      const prevCp = storage.getLatestWorkCheckpointByWorkItem(payload.work_item_id);
      if (!prevCp.ok) return prevCp;

      const nextSteps = payload.next_steps
        .map((step) => redactText(step).redacted.trim())
        .filter((step) => step.length > 0)
        .map((step) => truncateText(step, 240));

      const appended = storage.appendWorkCheckpoint({
        checkpoint_id: payload.checkpoint_id,
        work_item_id: payload.work_item_id,
        source: 'orchestrator_outbox',
        provider: 'orchestrator',
        base_commit: payload.head_sha ?? prevCp.value?.base_commit ?? null,
        workspace_digest: prevCp.value?.workspace_digest ?? null,
        objective: redactSafe(payload.summary, 600),
        verified: prevCp.value?.verified ?? [],
        changes: prevCp.value?.changes ?? [],
        pending: nextSteps,
        decisions: prevCp.value?.decisions ?? [],
        next_action: nextSteps[0] !== undefined ? truncateText(nextSteps[0], 320) : null,
        now: nowIso,
      });
      if (!appended.ok) return appended;
      return ok({ projected: true, workItemId: payload.work_item_id });
    }

    case 'decision.answered': {
      const payload = envelope.payload;
      if (resolvedWorkItemId === null) {
        return ok({ projected: true, workItemId: null });
      }
      const existingItem = storage.getWorkItemById(resolvedWorkItemId);
      if (!existingItem.ok) return existingItem;
      if (existingItem.value === null) {
        return ok({ projected: true, workItemId: null });
      }

      const prevCp = storage.getLatestWorkCheckpointByWorkItem(resolvedWorkItemId);
      if (!prevCp.ok) return prevCp;

      const decisionEntry: WorkCheckpointDecision = {
        decision_id: payload.decision_id,
        chosen_option_id: payload.chosen_option_id,
        scope: payload.scope,
        reusable: payload.reusable,
        answered_by: payload.answered_by,
        human_message_id: payload.human_message_id,
        recorded_at: envelope.occurred_at,
      };

      const prevDecisions = prevCp.value?.decisions ?? [];
      const mergedDecisions = [
        ...prevDecisions.filter((d) => d.decision_id !== decisionEntry.decision_id),
        decisionEntry,
      ];

      const appended = storage.appendWorkCheckpoint({
        work_item_id: resolvedWorkItemId,
        source: 'orchestrator_outbox',
        provider: 'orchestrator',
        base_commit: prevCp.value?.base_commit ?? null,
        workspace_digest: prevCp.value?.workspace_digest ?? null,
        objective: prevCp.value?.objective ?? existingItem.value.title,
        verified: prevCp.value?.verified ?? [],
        changes: prevCp.value?.changes ?? [],
        pending: prevCp.value?.pending ?? [],
        decisions: mergedDecisions,
        next_action: prevCp.value?.next_action ?? null,
        now: nowIso,
      });
      if (!appended.ok) return appended;
      return ok({ projected: true, workItemId: resolvedWorkItemId });
    }

    case 'rule.proposed': {
      const payload = envelope.payload;
      // SEC-001 / SEC-002 + v1 PERSONAL_DISALLOWED_LIFECYCLES:
      // Proposals from the Orchestrator ALWAYS enter quarantine (lifecycle = 'proposed', NEVER 'active').
      // Because v1 forbids scope='personal' with lifecycle='proposed', normalize personal -> project quarantine.
      const effectiveScope: 'project' | 'org' = payload.scope === 'org' ? 'org' : 'project';

      let projectId: string | null = null;
      if (resolvedWorkItemId !== null) {
        const itemRes = storage.getWorkItemById(resolvedWorkItemId);
        if (itemRes.ok && itemRes.value !== null && itemRes.value.repo_id !== 'unknown') {
          projectId = itemRes.value.repo_id;
        }
      }

      const safeTitle = redactSafe(payload.title, 200);
      const safeBody = redactText(payload.body_md).redacted.trim() || safeTitle;
      const safeSummary = deriveSummaryFromBody(safeBody, safeTitle);
      const itemId = isValidUlid(payload.proposal_id) ? payload.proposal_id : generateUlid();

      const itemCandidate: MemoryItem = {
        id: itemId,
        tenant_id: session.tenant_id,
        project_id: effectiveScope === 'org' ? null : projectId,
        scope: effectiveScope,
        epistemic_type: 'proposal',
        lifecycle: 'proposed',
        origin: 'agent',
        title: safeTitle,
        summary: safeSummary,
        body_md: safeBody,
        valid_from: nowIso,
        valid_to: null,
        replaces_id: null,
        authority: payload.authority,
        related_paths: payload.related_paths,
        commit_sha: null,
        provenance: {
          author_id: session.user_id,
          source_ref: `outbox:rule.proposed:${payload.proposal_id}`,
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

      const validated = MemoryItemSchema.safeParse(itemCandidate);
      if (!validated.success) {
        return err(
          new StorageError(
            'INVALID_QUERY',
            'Projected rule.proposed failed MemoryItem validation',
            {
              details: { issues: validated.error.issues },
            },
          ),
        );
      }

      // P4 idempotent dedup: never propose a rule equivalent to an existing active/proposed one.
      // The event is still persisted (auditable) and acknowledged as success so the Outbox
      // Drainer marks it SENT and never retries; only the projection is skipped.
      const equivalent = storage.findEquivalentRuleItem({
        scope: validated.data.scope,
        projectId: validated.data.project_id,
        contentHash: validated.data.content_hash,
        title: validated.data.title,
        excludeId: validated.data.id,
      });
      if (!equivalent.ok) return equivalent;
      if (equivalent.value !== null) {
        options.onDeduplicated?.(equivalent.value.id);
        return ok({ projected: false, workItemId: resolvedWorkItemId });
      }

      const upserted = storage.upsertIndexedItem(validated.data, null);
      if (!upserted.ok) return upserted;
      return ok({ projected: true, workItemId: resolvedWorkItemId });
    }

    case 'integration.finished': {
      const payload = envelope.payload;
      if (resolvedWorkItemId === null) {
        return ok({ projected: true, workItemId: null });
      }
      const existingItem = storage.getWorkItemById(resolvedWorkItemId);
      if (!existingItem.ok) return existingItem;
      if (existingItem.value === null) {
        return ok({ projected: true, workItemId: null });
      }

      if (payload.status !== 'integrated') {
        return ok({ projected: true, workItemId: resolvedWorkItemId });
      }

      const bumped = storage.incrementWorkItemEpoch(resolvedWorkItemId, {
        releaseRunId: true,
        now: nowIso,
      });
      if (!bumped.ok) return bumped;

      const prevCp = storage.getLatestWorkCheckpointByWorkItem(resolvedWorkItemId);
      if (!prevCp.ok) return prevCp;

      const verifiedNote = `integrated:${payload.target_ref}@${payload.candidate_commit}`;
      const prevVerified = prevCp.value?.verified ?? [];
      const nextVerified = prevVerified.includes(verifiedNote)
        ? prevVerified
        : [...prevVerified, verifiedNote];

      const appended = storage.appendWorkCheckpoint({
        work_item_id: resolvedWorkItemId,
        source: 'orchestrator_outbox',
        provider: 'orchestrator',
        base_commit: payload.candidate_commit,
        workspace_digest: prevCp.value?.workspace_digest ?? null,
        objective: prevCp.value?.objective ?? bumped.value.title,
        verified: nextVerified,
        changes: prevCp.value?.changes ?? [],
        pending: prevCp.value?.pending ?? [],
        decisions: prevCp.value?.decisions ?? [],
        next_action:
          prevCp.value?.next_action ??
          `Review integrated ref ${payload.target_ref} (${payload.candidate_commit.slice(0, 7)})`,
        now: nowIso,
      });
      if (!appended.ok) return appended;
      return ok({ projected: true, workItemId: resolvedWorkItemId });
    }

    case 'gate.finished': {
      const payload = envelope.payload;
      if (resolvedWorkItemId !== null && payload.status === 'passed') {
        const existingItem = storage.getWorkItemById(resolvedWorkItemId);
        if (existingItem.ok && existingItem.value !== null) {
          const prevCp = storage.getLatestWorkCheckpointByWorkItem(resolvedWorkItemId);
          if (prevCp.ok) {
            const gateTag = `gate:${payload.gate_id}=passed`;
            const prevVerified = prevCp.value?.verified ?? [];
            const nextVerified = prevVerified.includes(gateTag)
              ? prevVerified
              : [...prevVerified, gateTag];
            const appended = storage.appendWorkCheckpoint({
              work_item_id: resolvedWorkItemId,
              source: 'orchestrator_outbox',
              provider: 'orchestrator',
              base_commit: prevCp.value?.base_commit ?? null,
              workspace_digest: prevCp.value?.workspace_digest ?? null,
              objective: prevCp.value?.objective ?? existingItem.value.title,
              verified: nextVerified,
              changes: prevCp.value?.changes ?? [],
              pending: prevCp.value?.pending ?? [],
              decisions: prevCp.value?.decisions ?? [],
              next_action: prevCp.value?.next_action ?? null,
              now: nowIso,
            });
            if (!appended.ok) return appended;
          }
        }
      }
      return ok({ projected: true, workItemId: resolvedWorkItemId });
    }

    case 'checker.finished':
    case 'attempt.finished':
    case 'decision.requested':
      return ok({ projected: true, workItemId: resolvedWorkItemId });
  }
}

export function handleEventsAppend(
  ctx: V2ServiceContext,
  session: SessionRecord,
  params: unknown,
): Result<EventReceipt, DaemonError> {
  // Only orchestrator (with events:append capability) or authenticated human CLI may append outbox events.
  if (session.client_kind !== 'orchestrator' && session.client_kind !== 'cli') {
    return err(
      new DaemonError(
        'FORBIDDEN',
        `events.append is restricted to orchestrator or CLI sessions, got "${session.client_kind}"`,
      ),
    );
  }

  const capCheck = assertHasCapability(session, 'events:append');
  if (!capCheck.ok) {
    return capCheck;
  }

  if (isPlainRecord(params) && 'schema_version' in params && params['schema_version'] !== 1) {
    return err(
      new DaemonError(
        'UNSUPPORTED_SCHEMA_VERSION',
        `Unsupported OutboxEventEnvelope schema_version: ${String(params['schema_version'])} (expected 1)`,
      ),
    );
  }

  const parsed = OutboxEventEnvelopeSchema.safeParse(params);
  if (!parsed.success) {
    return err(
      new DaemonError('VALIDATION_ERROR', 'Invalid OutboxEventEnvelope payload', {
        details: { issues: parsed.error.issues },
      }),
    );
  }

  const envelope = parsed.data;
  const credential = buildAuthenticatedCredential(session, envelope);
  const derived = deriveProvenanceFromCredential(credential, {
    origin: envelope.provenance.origin,
    taint: envelope.provenance.taint,
    review: envelope.provenance.review,
  });

  const nowIso = ctx.now().toISOString();
  const resolvedWorkItemId = resolveEventWorkItemId(ctx.storage, envelope);

  // Redact serialized payload before persisting so no secret ever lands in ingested_events (SEC-008)
  const sanitizedPayloadJson = redactText(JSON.stringify(envelope.payload)).redacted;

  const dedup: { equivalentId: string | null } = { equivalentId: null };
  const receiptRes = ctx.storage.ingestOutboxEventTransaction(
    {
      source_id: envelope.source_id,
      event_id: envelope.event_id,
      stream: envelope.stream,
      seq: envelope.seq,
      event_type: envelope.event_type,
      work_item_id: resolvedWorkItemId,
      derived_origin: derived.provenance.origin,
      derived_integrity: derived.provenance.integrity,
      derived_taint: derived.provenance.taint,
      derived_review: derived.provenance.review,
      payload_json: sanitizedPayloadJson,
      now: nowIso,
    },
    ({ nowIso: txNow }) =>
      projectEventWithinTx({
        storage: ctx.storage,
        session,
        envelope,
        resolvedWorkItemId,
        nowIso: txNow,
        onDeduplicated: (id) => {
          dedup.equivalentId = id;
        },
      }),
  );

  if (!receiptRes.ok) {
    return err(
      new DaemonError(
        receiptRes.error.code === 'INVALID_QUERY' ? 'VALIDATION_ERROR' : 'STORAGE_ERROR',
        receiptRes.error.message,
        { cause: receiptRes.error },
      ),
    );
  }

  const validatedReceipt = EventReceiptSchema.safeParse(receiptRes.value);
  if (!validatedReceipt.success) {
    return err(
      new DaemonError('INTERNAL_ERROR', 'Constructed EventReceipt failed schema validation', {
        details: { issues: validatedReceipt.error.issues },
      }),
    );
  }

  if (dedup.equivalentId !== null && validatedReceipt.data.status === 'accepted') {
    return ok({
      ...validatedReceipt.data,
      reason: `deduplicated_equivalent_rule:${dedup.equivalentId}`,
    });
  }
  return ok(validatedReceipt.data);
}
