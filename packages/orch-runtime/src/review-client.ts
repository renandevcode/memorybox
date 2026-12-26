import { generateUlid } from '@memorybox/orch-core';
import { redactText } from '@memorybox/redaction';
import {
  resolveDefaultMemoryBoxSocketPath,
  sendNdjsonOverUds,
  type UdsJsonResponse,
} from './uds-transport.js';

export interface PendingMemoryReviewItem {
  readonly id: string;
  readonly scope: 'project' | 'org';
  readonly epistemic_type: string;
  readonly lifecycle: 'proposed' | 'contested';
  readonly origin: string;
  readonly title: string;
  readonly summary: string;
  readonly replaces_id: string | null;
  readonly related_paths: readonly string[];
  readonly project_id: string | null;
  readonly author_id: string | null;
  readonly source_ref: string | null;
  readonly updated_at: string;
}

export interface MemoryReviewApproveRequest {
  readonly id: string;
  readonly approvedBy: string;
  readonly humanMessageId: string;
  readonly note?: string;
  readonly resolveConflict?: boolean;
}

export interface MemoryReviewRejectRequest {
  readonly id: string;
  readonly approvedBy: string;
  readonly humanMessageId: string;
  readonly reason?: string;
}

export interface MemoryReviewActionResult {
  readonly status: 'approved' | 'rejected' | 'contested' | 'already_resolved' | 'error';
  readonly lifecycle?: string;
  readonly message: string;
}

export interface MemoryBoxReviewPort {
  listPendingReview(options?: {
    readonly limit?: number;
  }): Promise<readonly PendingMemoryReviewItem[]>;
  approveItem(input: MemoryReviewApproveRequest): Promise<MemoryReviewActionResult>;
  rejectItem(input: MemoryReviewRejectRequest): Promise<MemoryReviewActionResult>;
}

export interface MemoryBoxReviewClientOptions {
  readonly socketPath?: string;
  /** Dedicated `telegram_hitl` token (`ORCH_REVIEW_TOKEN`, 0600, never exposed to bwrap/MCP). */
  readonly token: string;
  readonly transportTimeoutMs?: number;
}

export interface ResolvedMemoryBoxReviewConfig {
  readonly token: string | undefined;
  readonly socketPath: string;
}

/**
 * Resolves the dedicated `ORCH_REVIEW_TOKEN` (`telegram_hitl`) config.
 * Never falls back to `ORCH_CONTEXT_TOKEN` or `ORCH_EVENTS_TOKEN` to preserve strict
 * privilege separation (`SEC-001` / `SEC-003`).
 */
export function resolveMemoryBoxReviewConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedMemoryBoxReviewConfig {
  const socketPath = env['MEMORYBOX_SOCKET_PATH']?.trim() || resolveDefaultMemoryBoxSocketPath();
  const reviewToken = env['ORCH_REVIEW_TOKEN']?.trim();
  return {
    token: reviewToken && reviewToken.length > 0 ? reviewToken : undefined,
    socketPath,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parsePendingItem(raw: unknown): PendingMemoryReviewItem | null {
  const rec = asRecord(raw);
  if (rec === null) return null;
  const id = typeof rec['id'] === 'string' ? rec['id'] : null;
  const scope = rec['scope'] === 'project' || rec['scope'] === 'org' ? rec['scope'] : null;
  const lifecycle =
    rec['lifecycle'] === 'proposed' || rec['lifecycle'] === 'contested' ? rec['lifecycle'] : null;
  const title = typeof rec['title'] === 'string' ? rec['title'] : null;
  const summary = typeof rec['summary'] === 'string' ? rec['summary'] : null;
  const epistemicType =
    typeof rec['epistemic_type'] === 'string' ? rec['epistemic_type'] : 'proposal';
  const origin = typeof rec['origin'] === 'string' ? rec['origin'] : 'agent';
  const updatedAt = typeof rec['updated_at'] === 'string' ? rec['updated_at'] : '';
  if (!id || !scope || !lifecycle || !title || !summary) return null;

  const prov = asRecord(rec['provenance']);
  const relatedPaths = Array.isArray(rec['related_paths'])
    ? rec['related_paths'].filter((p): p is string => typeof p === 'string')
    : [];

  return {
    id,
    scope,
    epistemic_type: epistemicType,
    lifecycle,
    origin,
    title,
    summary,
    replaces_id: typeof rec['replaces_id'] === 'string' ? rec['replaces_id'] : null,
    related_paths: relatedPaths,
    project_id: typeof rec['project_id'] === 'string' ? rec['project_id'] : null,
    author_id: typeof prov?.['author_id'] === 'string' ? prov['author_id'] : null,
    source_ref: typeof prov?.['source_ref'] === 'string' ? prov['source_ref'] : null,
    updated_at: updatedAt,
  };
}

/**
 * Minimal UDS client (`ADR-001`) communicating exclusively over `daemon.sock` (NDJSON)
 * with a dedicated `telegram_hitl` token (`ORCH_REVIEW_TOKEN`).
 * Exposes ONLY `listPendingReview`, `approveItem`, and `rejectItem`.
 */
export class MemoryBoxReviewClient implements MemoryBoxReviewPort {
  private readonly socketPath: string;
  private readonly token: string;
  private readonly transportTimeoutMs: number;

  constructor(options: MemoryBoxReviewClientOptions) {
    this.socketPath = options.socketPath ?? resolveDefaultMemoryBoxSocketPath();
    this.token = options.token;
    this.transportTimeoutMs = Math.max(200, Math.floor(options.transportTimeoutMs ?? 2_000));
  }

  private async invoke(method: string, params: Record<string, unknown>): Promise<UdsJsonResponse> {
    const id = generateUlid();
    const payloadLine = JSON.stringify({
      id,
      method,
      token: this.token,
      params,
    });
    const rawLine = await sendNdjsonOverUds({
      socketPath: this.socketPath,
      payloadLine,
      timeoutMs: this.transportTimeoutMs,
    });
    return JSON.parse(rawLine) as UdsJsonResponse;
  }

  async listPendingReview(options?: {
    readonly limit?: number;
  }): Promise<readonly PendingMemoryReviewItem[]> {
    const limit = Math.min(200, Math.max(1, Math.floor(options?.limit ?? 20)));
    const resp = await this.invoke('review_list', {
      status: 'all',
      limit,
    });
    if (resp.ok !== true) {
      const code = typeof resp.error?.code === 'string' ? resp.error.code : 'DAEMON_ERROR';
      const msg =
        typeof resp.error?.message === 'string' ? resp.error.message : 'review_list failed';
      throw new Error(`Memory Box review_list failed (${code}): ${redactText(msg).redacted}`);
    }
    const result = asRecord(resp.result);
    const rawItems = Array.isArray(result?.['items']) ? result['items'] : [];
    const parsed: PendingMemoryReviewItem[] = [];
    for (const raw of rawItems) {
      const item = parsePendingItem(raw);
      if (item !== null) {
        parsed.push(item);
      }
    }
    return parsed;
  }

  async approveItem(input: MemoryReviewApproveRequest): Promise<MemoryReviewActionResult> {
    const params: Record<string, unknown> = {
      id: input.id,
      approved_by: input.approvedBy,
      human_message_id: input.humanMessageId,
      ...(input.note !== undefined && input.note.trim().length > 0
        ? { reason: redactText(input.note.trim()).redacted }
        : {}),
      ...(input.resolveConflict === true ? { resolve_conflict: true } : {}),
    };
    const resp = await this.invoke('review_approve', params);
    if (resp.ok === true) {
      const result = asRecord(resp.result);
      const outcome = result?.['outcome'];
      const item = asRecord(result?.['item']);
      const lifecycle = typeof item?.['lifecycle'] === 'string' ? item['lifecycle'] : undefined;
      if (outcome === 'contested') {
        const conflictReason =
          typeof result?.['conflict_reason'] === 'string'
            ? redactText(result['conflict_reason']).redacted
            : 'Conflito detectado ao aprovar.';
        return {
          status: 'contested',
          lifecycle: lifecycle ?? 'contested',
          message: conflictReason,
        };
      }
      return {
        status: 'approved',
        lifecycle: lifecycle ?? 'active',
        message: 'Memória aprovada e ativada.',
      };
    }

    const code = typeof resp.error?.code === 'string' ? resp.error.code : 'DAEMON_ERROR';
    const msg = typeof resp.error?.message === 'string' ? resp.error.message : 'Erro ao aprovar.';
    if (code === 'INVALID_LIFECYCLE_TRANSITION' || code === 'NOT_FOUND') {
      return {
        status: 'already_resolved',
        message: 'Item já foi resolvido anteriormente.',
      };
    }
    if (code === 'CONFLICT_RESOLUTION_REQUIRED') {
      return {
        status: 'contested',
        lifecycle: 'contested',
        message: redactText(msg).redacted,
      };
    }
    return {
      status: 'error',
      message: `${code}: ${redactText(msg).redacted}`,
    };
  }

  async rejectItem(input: MemoryReviewRejectRequest): Promise<MemoryReviewActionResult> {
    const params: Record<string, unknown> = {
      id: input.id,
      approved_by: input.approvedBy,
      human_message_id: input.humanMessageId,
      ...(input.reason !== undefined && input.reason.trim().length > 0
        ? { reason: redactText(input.reason.trim()).redacted }
        : {}),
    };
    const resp = await this.invoke('review_reject', params);
    if (resp.ok === true) {
      const result = asRecord(resp.result);
      const item = asRecord(result?.['item']);
      const lifecycle = typeof item?.['lifecycle'] === 'string' ? item['lifecycle'] : 'rejected';
      return {
        status: 'rejected',
        lifecycle,
        message: 'Memória rejeitada.',
      };
    }

    const code = typeof resp.error?.code === 'string' ? resp.error.code : 'DAEMON_ERROR';
    const msg = typeof resp.error?.message === 'string' ? resp.error.message : 'Erro ao rejeitar.';
    if (code === 'INVALID_LIFECYCLE_TRANSITION' || code === 'NOT_FOUND') {
      return {
        status: 'already_resolved',
        message: 'Item já foi resolvido anteriormente.',
      };
    }
    return {
      status: 'error',
      message: `${code}: ${redactText(msg).redacted}`,
    };
  }
}
