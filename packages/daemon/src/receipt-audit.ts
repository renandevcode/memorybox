import {
  ReceiptGetOutputSchema,
  ReceiptListOutputSchema,
  err,
  ok,
  type AgentKind,
  type HandoffPacket,
  type HandoffSummary,
  type ReceiptGetOutput,
  type ReceiptInjectedItemSummary,
  type ReceiptListOutput,
  type Result,
  type Scope,
} from '@memorybox/core';
import type { LocalStorage } from '@memorybox/storage-local';
import { DaemonError } from './errors.js';

export interface AuditReceiptListOptions {
  readonly storage: LocalStorage;
  readonly repoId?: string;
  readonly allowedRepoIds?: readonly string[] | null;
  readonly agent?: AgentKind;
  readonly sessionId?: string;
  readonly limit?: number;
}

export interface AuditReceiptGetOptions {
  readonly storage: LocalStorage;
  readonly id: string;
  readonly scopes: readonly Scope[];
  readonly tenantId?: string | null;
  readonly allowedProjectIds?: readonly string[] | null;
}

function toAuditHandoffSummary(packet: HandoffPacket): HandoffSummary {
  const trimmedDiffStat = packet.diff_stat.trim();
  return {
    id: packet.id,
    agent_from: packet.agent_from,
    branch: packet.branch,
    head_sha: packet.head_sha,
    ...(trimmedDiffStat.length > 0 ? { diff_stat: trimmedDiffStat } : {}),
    summary: packet.summary,
    next_steps: [...packet.next_steps],
    open_questions: [...packet.open_questions],
    blockers: [...packet.blockers],
    modified_files: [...packet.modified_files],
    failing_checks: [...packet.failing_checks],
    created_at: packet.created_at,
  };
}

export function listMemoryReceiptsForAudit(
  options: AuditReceiptListOptions,
): Result<ReceiptListOutput, DaemonError> {
  const listed = options.storage.listRecentMemoryReceipts({
    repoId: options.repoId,
    allowedRepoIds: options.allowedRepoIds,
    agent: options.agent,
    sessionId: options.sessionId,
    limit: options.limit ?? 20,
  });

  if (!listed.ok) {
    return err(
      new DaemonError('STORAGE_ERROR', listed.error.message, {
        cause: listed.error,
      }),
    );
  }

  const candidate: ReceiptListOutput = {
    as_of: new Date().toISOString(),
    receipts: listed.value,
  };

  const validated = ReceiptListOutputSchema.safeParse(candidate);
  if (!validated.success) {
    return err(
      new DaemonError('INTERNAL_ERROR', 'ReceiptListOutput failed schema validation', {
        details: { issues: validated.error.issues },
      }),
    );
  }

  return ok(validated.data);
}

export function inspectMemoryReceiptForAudit(
  options: AuditReceiptGetOptions,
): Result<ReceiptGetOutput, DaemonError> {
  const receiptResult = options.storage.getMemoryReceiptById(options.id);
  if (!receiptResult.ok) {
    return err(
      new DaemonError('STORAGE_ERROR', receiptResult.error.message, {
        cause: receiptResult.error,
      }),
    );
  }

  const receipt = receiptResult.value;
  if (receipt === null) {
    return err(new DaemonError('NOT_FOUND', `MemoryReceipt "${options.id}" not found`));
  }

  if (
    options.allowedProjectIds !== undefined &&
    options.allowedProjectIds !== null &&
    !options.allowedProjectIds.includes(receipt.repo_id)
  ) {
    return err(new DaemonError('NOT_FOUND', `MemoryReceipt "${options.id}" not found`));
  }

  const itemsResult = options.storage.getItemsForReceiptAudit(receipt.injected_item_ids, {
    scopes: options.scopes,
    tenantId: options.tenantId,
    allowedProjectIds: options.allowedProjectIds,
  });
  if (!itemsResult.ok) {
    return err(
      new DaemonError('STORAGE_ERROR', itemsResult.error.message, {
        cause: itemsResult.error,
      }),
    );
  }

  const injectedItems: ReceiptInjectedItemSummary[] = receipt.injected_item_ids.map((itemId) => {
    const foundItem = itemsResult.value.get(itemId);
    if (foundItem === undefined) {
      return { id: itemId, found: false as const };
    }
    return {
      id: foundItem.id,
      found: true as const,
      scope: foundItem.scope,
      epistemic_type: foundItem.epistemic_type,
      lifecycle: foundItem.lifecycle,
      title: foundItem.title,
      summary: foundItem.summary,
    };
  });

  let handoff: HandoffSummary | null = null;
  if (receipt.handoff_id !== null) {
    const handoffResult = options.storage.getHandoffPacketById(receipt.handoff_id);
    if (!handoffResult.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', handoffResult.error.message, {
          cause: handoffResult.error,
        }),
      );
    }
    if (handoffResult.value !== null) {
      handoff = toAuditHandoffSummary(handoffResult.value);
    }
  }

  const candidate: ReceiptGetOutput = {
    as_of: new Date().toISOString(),
    receipt,
    injected_items: injectedItems,
    handoff,
  };

  const validated = ReceiptGetOutputSchema.safeParse(candidate);
  if (!validated.success) {
    return err(
      new DaemonError('INTERNAL_ERROR', 'ReceiptGetOutput failed schema validation', {
        details: { issues: validated.error.issues },
      }),
    );
  }

  return ok(validated.data);
}
