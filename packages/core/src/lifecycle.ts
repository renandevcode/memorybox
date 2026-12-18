import type { ActorKind, Lifecycle, Origin, Scope } from './enums.js';
import {
  err,
  InvalidLifecycleTransitionError,
  ok,
  ScopeViolationError,
  type Result,
} from './result.js';

export const TERMINAL_LIFECYCLES: ReadonlySet<Lifecycle> = new Set<Lifecycle>([
  'rejected',
  'superseded',
  'expired',
]);

export const PERSONAL_DISALLOWED_LIFECYCLES: ReadonlySet<Lifecycle> = new Set<Lifecycle>([
  'proposed',
  'rejected',
  'contested',
]);

export interface InitialLifecycleOptions {
  readonly asProposal?: boolean;
}

/**
 * Computes the mandatory initial lifecycle state for a newly created MemoryItem.
 *
 * Invariants enforced:
 * - Invariant 3: `personal` scope is 100% local and starts directly as `active`.
 * - Invariant 4: Any `agent`-originated write in `project` or `org` scope ALWAYS
 *   starts as `proposed` (quarantine), regardless of caller options.
 * - `human`-originated writes in `project` or `org` default to `active`, or
 *   `proposed` when `asProposal: true` is explicitly requested.
 */
export function getInitialLifecycle(
  scope: Scope,
  origin: Origin,
  options?: InitialLifecycleOptions,
): Lifecycle {
  if (scope === 'personal') {
    return 'active';
  }

  if (origin === 'agent') {
    return 'proposed';
  }

  return options?.asProposal ? 'proposed' : 'active';
}

interface TransitionRule {
  readonly allowedActors: readonly ActorKind[];
  readonly disallowedScopes?: readonly Scope[];
}

const TRANSITION_TABLE: Readonly<Record<Lifecycle, Partial<Record<Lifecycle, TransitionRule>>>> = {
  proposed: {
    active: { allowedActors: ['human'], disallowedScopes: ['personal'] },
    rejected: { allowedActors: ['human'], disallowedScopes: ['personal'] },
    contested: { allowedActors: ['system'], disallowedScopes: ['personal'] },
  },
  active: {
    superseded: { allowedActors: ['human', 'system'] },
    expired: { allowedActors: ['human', 'system'] },
    contested: { allowedActors: ['system'], disallowedScopes: ['personal'] },
  },
  contested: {
    active: { allowedActors: ['human'], disallowedScopes: ['personal'] },
    superseded: { allowedActors: ['human'], disallowedScopes: ['personal'] },
    rejected: { allowedActors: ['human'], disallowedScopes: ['personal'] },
  },
  rejected: {},
  superseded: {},
  expired: {},
};

export interface LifecycleTransitionInput {
  readonly current: Lifecycle;
  readonly next: Lifecycle;
  readonly actor: ActorKind;
  readonly scope: Scope;
}

export function transitionLifecycle(
  input: LifecycleTransitionInput,
): Result<Lifecycle, InvalidLifecycleTransitionError | ScopeViolationError> {
  const { current, next, actor, scope } = input;

  if (scope === 'personal' && PERSONAL_DISALLOWED_LIFECYCLES.has(current)) {
    return err(
      new ScopeViolationError(`Personal scope items cannot be in lifecycle '${current}'`, {
        current,
        next,
        actor,
        scope,
      }),
    );
  }

  if (scope === 'personal' && PERSONAL_DISALLOWED_LIFECYCLES.has(next)) {
    return err(
      new ScopeViolationError(`Personal scope items cannot transition to lifecycle '${next}'`, {
        current,
        next,
        actor,
        scope,
      }),
    );
  }

  if (TERMINAL_LIFECYCLES.has(current)) {
    return err(
      new InvalidLifecycleTransitionError(
        `Cannot transition from terminal lifecycle '${current}' to '${next}'`,
        { current, next, actor, scope },
      ),
    );
  }

  const rule = TRANSITION_TABLE[current][next];
  if (rule === undefined) {
    return err(
      new InvalidLifecycleTransitionError(
        `Transition from '${current}' to '${next}' is not allowed`,
        { current, next, actor, scope },
      ),
    );
  }

  if (rule.disallowedScopes?.includes(scope)) {
    return err(
      new ScopeViolationError(
        `Transition from '${current}' to '${next}' is disallowed for scope '${scope}'`,
        { current, next, actor, scope },
      ),
    );
  }

  if (!rule.allowedActors.includes(actor)) {
    return err(
      new InvalidLifecycleTransitionError(
        `Actor '${actor}' is not authorized to transition lifecycle from '${current}' to '${next}'`,
        { current, next, actor, scope, allowedActors: rule.allowedActors },
      ),
    );
  }

  return ok(next);
}

export function canTransitionLifecycle(input: LifecycleTransitionInput): boolean {
  return transitionLifecycle(input).ok;
}

export function isSearchableLifecycle(lifecycle: Lifecycle): boolean {
  return lifecycle === 'active';
}

export function requiresContestedAlert(lifecycle: Lifecycle): boolean {
  return lifecycle === 'contested';
}

export function isTerminalLifecycle(lifecycle: Lifecycle): boolean {
  return TERMINAL_LIFECYCLES.has(lifecycle);
}
