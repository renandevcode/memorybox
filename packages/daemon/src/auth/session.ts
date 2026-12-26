import {
  err,
  ok,
  type AgentKind,
  type DaemonMethod,
  type Origin,
  type Result,
  type Scope,
  type SearchScope,
} from '@memorybox/core';
import { DaemonError } from '../errors.js';
import type { DaemonCapability, SessionRecord } from './token-store.js';

const ORCHESTRATOR_ALLOWED_METHODS: ReadonlySet<DaemonMethod> = new Set<DaemonMethod>([
  'health',
  'events.append',
  'work.link',
  'work.checkpoint',
  'notes.capture',
  'context.compile',
  'skills.resolve',
]);

const TELEGRAM_HITL_ALLOWED_METHODS: ReadonlySet<DaemonMethod> = new Set<DaemonMethod>([
  'health',
  'review_list',
  'review_approve',
  'review_reject',
]);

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

/**
 * SEC-001: Orchestrator sessions may ONLY call explicitly allowed v2 UDS methods
 * and may NEVER activate facts or invoke privileged human CLI review endpoints.
 */
export function assertOrchestratorMethodAllowed(
  session: SessionRecord,
  method: DaemonMethod,
): Result<void, DaemonError> {
  if (session.client_kind !== 'orchestrator') {
    return ok(undefined);
  }

  if (!ORCHESTRATOR_ALLOWED_METHODS.has(method)) {
    return err(
      new DaemonError(
        'FORBIDDEN',
        `Orchestrator session is not authorized to invoke method "${method}" (SEC-001)`,
        { details: { method, client_kind: session.client_kind } },
      ),
    );
  }

  return ok(undefined);
}

/**
 * SEC-001 / SEC-003: Dedicated `telegram_hitl` tokens are strictly confined to human
 * quarantine review endpoints (`review_list`, `review_approve`, `review_reject`) and `health`.
 * They can never read personal vault items, search memories, compile context, or append events.
 */
export function assertTelegramHitlMethodAllowed(
  session: SessionRecord,
  method: DaemonMethod,
): Result<void, DaemonError> {
  if (session.client_kind !== 'telegram_hitl') {
    return ok(undefined);
  }

  if (!TELEGRAM_HITL_ALLOWED_METHODS.has(method)) {
    return err(
      new DaemonError(
        'FORBIDDEN',
        `telegram_hitl session is not authorized to invoke method "${method}" (SEC-003)`,
        { details: { method, client_kind: session.client_kind } },
      ),
    );
  }

  return ok(undefined);
}

/**
 * Enforces capability-scoped access for v2 UDS RPCs (SEC-001).
 * Legacy v1 tokens without an explicit `capabilities` list remain backward compatible
 * for non-orchestrator clients, while orchestrator tokens MUST explicitly hold the required capability
 * and are unconditionally denied `facts:activate`.
 */
export function assertHasCapability(
  session: SessionRecord,
  capability: DaemonCapability,
): Result<void, DaemonError> {
  if (session.client_kind === 'orchestrator') {
    if (capability === 'facts:activate') {
      return err(
        new DaemonError(
          'FORBIDDEN',
          'Orchestrator tokens are forbidden from using "facts:activate" (SEC-001)',
        ),
      );
    }
    if (!session.capabilities?.includes(capability)) {
      return err(
        new DaemonError(
          'FORBIDDEN',
          `Orchestrator session lacks required capability "${capability}"`,
          {
            details: {
              required_capability: capability,
              granted_capabilities: session.capabilities ?? [],
            },
          },
        ),
      );
    }
    return ok(undefined);
  }

  if (session.capabilities !== undefined && !session.capabilities.includes(capability)) {
    return err(
      new DaemonError(
        'FORBIDDEN',
        `Session for "${session.client_kind}" lacks required capability "${capability}"`,
        {
          details: {
            required_capability: capability,
            granted_capabilities: session.capabilities,
          },
        },
      ),
    );
  }

  return ok(undefined);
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
