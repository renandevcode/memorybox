import {
  err,
  ok,
  type AgentKind,
  type Origin,
  type Result,
  type Scope,
  type SearchScope,
} from '@memorybox/core';
import { DaemonError } from '../errors.js';
import type { SessionRecord } from './token-store.js';

/**
 * Invariant 5: Scope and identity derive strictly from the authenticated session.
 * Parameters supplied by the LLM may only restrict scope, never widen or escalate privileges.
 */
export function resolveEffectiveSearchScopes(
  session: SessionRecord,
  requestedScope?: SearchScope,
): Result<readonly Scope[], DaemonError> {
  if (requestedScope === undefined || requestedScope === 'all') {
    return ok(session.allowed_scopes);
  }

  if (!session.allowed_scopes.includes(requestedScope)) {
    return err(
      new DaemonError(
        'SCOPE_VIOLATION',
        `Session for "${session.client_kind}" is not authorized to query scope "${requestedScope}"`,
        {
          details: {
            requested_scope: requestedScope,
            allowed_scopes: session.allowed_scopes,
          },
        },
      ),
    );
  }

  return ok([requestedScope]);
}

export function assertCanWriteScope(
  session: SessionRecord,
  targetScope: Scope,
): Result<void, DaemonError> {
  if (!session.allowed_scopes.includes(targetScope)) {
    return err(
      new DaemonError(
        'SCOPE_VIOLATION',
        `Session for "${session.client_kind}" is not authorized to write to scope "${targetScope}"`,
        {
          details: {
            target_scope: targetScope,
            allowed_scopes: session.allowed_scopes,
          },
        },
      ),
    );
  }

  return ok(undefined);
}

/**
 * Invariant 4 & 5: Origin is derived from authenticated client_kind, never from LLM payload.
 */
export function deriveWriteOrigin(session: SessionRecord): Origin {
  return session.client_kind === 'cli' ? 'human' : 'agent';
}

/**
 * Ensures an authenticated agent token cannot impersonate another agent kind.
 */
export function assertAgentIdentity(
  session: SessionRecord,
  requestedAgent: AgentKind,
): Result<AgentKind, DaemonError> {
  if (session.client_kind === 'cli') {
    return ok(requestedAgent);
  }

  if (session.client_kind !== requestedAgent) {
    return err(
      new DaemonError(
        'IDENTITY_MISMATCH',
        `Authenticated client "${session.client_kind}" cannot impersonate agent "${requestedAgent}"`,
        {
          details: {
            session_client: session.client_kind,
            requested_agent: requestedAgent,
          },
        },
      ),
    );
  }

  return ok(session.client_kind);
}

export function assertProjectAllowed(
  session: SessionRecord,
  projectId: string | null | undefined,
): Result<void, DaemonError> {
  if (projectId === undefined || projectId === null || session.allowed_project_ids === null) {
    return ok(undefined);
  }

  if (!session.allowed_project_ids.includes(projectId)) {
    return err(
      new DaemonError(
        'SCOPE_VIOLATION',
        `Session is not authorized to access project "${projectId}"`,
        { details: { project_id: projectId } },
      ),
    );
  }

  return ok(undefined);
}
