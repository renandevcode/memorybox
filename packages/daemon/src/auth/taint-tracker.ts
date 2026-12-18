import type { ClientKind, SessionTaintState } from '@memorybox/core';

const UNTRUSTED_SOURCE_REF_PREFIXES = ['untrusted:', 'external:'] as const;

export interface MarkTaintedInput {
  readonly tokenId: string;
  readonly clientKind: ClientKind;
  readonly reason: string;
  readonly source?: string;
  readonly now?: string;
}

export interface ClearTaintResult {
  readonly cleared: boolean;
  readonly state: SessionTaintState;
}

/**
 * Checks whether a MemoryItem provenance source_ref marks content originating
 * from an untrusted/external boundary (ARCHITECTURE.md §3.2).
 */
export function isUntrustedSourceRef(sourceRef: string | null | undefined): boolean {
  if (typeof sourceRef !== 'string') {
    return false;
  }
  const normalized = sourceRef.trim().toLowerCase();
  return UNTRUSTED_SOURCE_REF_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/**
 * In-memory per-session taint state tracker owned by the single local Daemon process.
 * Tracks taint status keyed by authenticated token_id.
 */
export class SessionTaintTracker {
  private readonly statesByTokenId = new Map<string, SessionTaintState>();

  public getState(tokenId: string, clientKind: ClientKind): SessionTaintState {
    const existing = this.statesByTokenId.get(tokenId);
    if (existing !== undefined) {
      return existing;
    }
    return {
      token_id: tokenId,
      client_kind: clientKind,
      tainted: false,
      taint_reason: null,
      tainted_at: null,
      taint_source: null,
    };
  }

  public isTainted(tokenId: string): boolean {
    return this.statesByTokenId.get(tokenId)?.tainted === true;
  }

  public markTainted(input: MarkTaintedInput): SessionTaintState {
    const nextState: SessionTaintState = {
      token_id: input.tokenId,
      client_kind: input.clientKind,
      tainted: true,
      taint_reason: input.reason.trim(),
      tainted_at: input.now ?? new Date().toISOString(),
      taint_source:
        input.source !== undefined && input.source.trim().length > 0 ? input.source.trim() : null,
    };
    this.statesByTokenId.set(input.tokenId, nextState);
    return nextState;
  }

  public clearTaint(tokenId: string, clientKind: ClientKind): ClearTaintResult {
    const existing = this.statesByTokenId.get(tokenId);
    const wasTainted = existing?.tainted === true;
    const cleanState: SessionTaintState = {
      token_id: tokenId,
      client_kind: existing?.client_kind ?? clientKind,
      tainted: false,
      taint_reason: null,
      tainted_at: null,
      taint_source: null,
    };
    this.statesByTokenId.delete(tokenId);
    return {
      cleared: wasTainted,
      state: cleanState,
    };
  }

  public clearAll(): { clearedCount: number; sessions: SessionTaintState[] } {
    const cleared: SessionTaintState[] = [];
    let clearedCount = 0;
    for (const [tokenId, existing] of this.statesByTokenId.entries()) {
      if (existing.tainted) {
        clearedCount += 1;
      }
      cleared.push({
        token_id: tokenId,
        client_kind: existing.client_kind,
        tainted: false,
        taint_reason: null,
        tainted_at: null,
        taint_source: null,
      });
    }
    this.statesByTokenId.clear();
    return { clearedCount, sessions: cleared };
  }

  public listTrackedStates(): SessionTaintState[] {
    return [...this.statesByTokenId.values()];
  }
}
