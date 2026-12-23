export const TASK_RUN_STATES = [
  'QUEUED',
  'CLAIMED',
  'PREPARING',
  'EXECUTING',
  'GATE_RUNNING',
  'REVIEWING',
  'INTEGRATING',
  'RETRY_QUEUED',
  'BLOCKED_ON_DECISION',
  'BLOCKED_ON_HUMAN',
  'WAITING_QUOTA',
  'WAITING_CAPACITY',
  'RECOVERING',
  'APPROVED',
  'FAILED_TERMINAL',
  'CANCELLED',
] as const;

export type TaskRunState = (typeof TASK_RUN_STATES)[number];

export const TERMINAL_TASK_RUN_STATES: ReadonlySet<TaskRunState> = new Set<TaskRunState>([
  'APPROVED',
  'FAILED_TERMINAL',
  'CANCELLED',
]);

/**
 * Active in-flight states that MUST enter `RECOVERING` on daemon restart (ORCHESTRATOR_SPEC §5).
 */
export const ACTIVE_TASK_RUN_STATES: ReadonlySet<TaskRunState> = new Set<TaskRunState>([
  'CLAIMED',
  'PREPARING',
  'EXECUTING',
  'GATE_RUNNING',
  'REVIEWING',
  'INTEGRATING',
  'RECOVERING',
]);

export const CANCELLABLE_TASK_RUN_STATES: ReadonlySet<TaskRunState> = new Set<TaskRunState>([
  'QUEUED',
  'RETRY_QUEUED',
  'BLOCKED_ON_DECISION',
  'BLOCKED_ON_HUMAN',
  'WAITING_QUOTA',
  'WAITING_CAPACITY',
]);

/**
 * Strict state transition matrix per ORCHESTRATOR_SPEC §2.
 */
export const ALLOWED_TASK_RUN_TRANSITIONS: Readonly<Record<TaskRunState, readonly TaskRunState[]>> =
  {
    QUEUED: ['CLAIMED', 'BLOCKED_ON_HUMAN', 'WAITING_CAPACITY', 'CANCELLED'],
    CLAIMED: ['PREPARING', 'RECOVERING'],
    PREPARING: ['EXECUTING', 'GATE_RUNNING', 'RECOVERING', 'BLOCKED_ON_HUMAN'],
    EXECUTING: [
      'GATE_RUNNING',
      'BLOCKED_ON_DECISION',
      'WAITING_QUOTA',
      'WAITING_CAPACITY',
      'RECOVERING',
    ],
    GATE_RUNNING: [
      'REVIEWING',
      'WAITING_CAPACITY',
      'RETRY_QUEUED',
      'BLOCKED_ON_HUMAN',
      'RECOVERING',
    ],
    REVIEWING: [
      'INTEGRATING',
      'RETRY_QUEUED',
      'BLOCKED_ON_HUMAN',
      'WAITING_QUOTA',
      'WAITING_CAPACITY',
      'RECOVERING',
    ],
    INTEGRATING: ['APPROVED', 'RECOVERING', 'BLOCKED_ON_HUMAN'],
    RETRY_QUEUED: [
      'CLAIMED',
      'BLOCKED_ON_HUMAN',
      'WAITING_CAPACITY',
      'FAILED_TERMINAL',
      'CANCELLED',
    ],
    BLOCKED_ON_DECISION: ['RETRY_QUEUED', 'BLOCKED_ON_HUMAN', 'CANCELLED'],
    BLOCKED_ON_HUMAN: ['RETRY_QUEUED', 'FAILED_TERMINAL', 'CANCELLED'],
    WAITING_CAPACITY: ['QUEUED', 'RETRY_QUEUED', 'CANCELLED'],
    WAITING_QUOTA: ['RETRY_QUEUED', 'CANCELLED'],
    RECOVERING: ['RETRY_QUEUED', 'APPROVED', 'BLOCKED_ON_HUMAN', 'FAILED_TERMINAL'],
    APPROVED: [],
    FAILED_TERMINAL: [],
    CANCELLED: [],
  };

export interface StateTransitionOptions {
  /**
   * P1A explicit opt-in: allows `GATE_RUNNING -> INTEGRATING` while the exogenous Checker
   * (`REVIEWING`, introduced in P1B) is not yet enabled. Defaults to `false` (strict spec).
   */
  readonly allowDirectIntegration?: boolean;
}

export class InvalidStateTransitionError extends Error {
  readonly from: TaskRunState;
  readonly to: TaskRunState;

  constructor(from: TaskRunState, to: TaskRunState, reason?: string) {
    super(
      reason ??
        `Invalid TaskRun state transition: ${from} -> ${to} (not permitted by ORCHESTRATOR_SPEC §2)`,
    );
    this.name = 'InvalidStateTransitionError';
    this.from = from;
    this.to = to;
  }
}

export function isTerminalTaskRunState(state: TaskRunState): boolean {
  return TERMINAL_TASK_RUN_STATES.has(state);
}

export function isActiveTaskRunState(state: TaskRunState): boolean {
  return ACTIVE_TASK_RUN_STATES.has(state);
}

export function canTransitionTaskRun(
  from: TaskRunState,
  to: TaskRunState,
  options?: StateTransitionOptions,
): boolean {
  if (options?.allowDirectIntegration === true && from === 'GATE_RUNNING' && to === 'INTEGRATING') {
    return true;
  }
  const allowed = ALLOWED_TASK_RUN_TRANSITIONS[from];
  return allowed.includes(to);
}

export function assertValidTaskRunTransition(
  from: TaskRunState,
  to: TaskRunState,
  options?: StateTransitionOptions,
): void {
  if (!canTransitionTaskRun(from, to, options)) {
    throw new InvalidStateTransitionError(from, to);
  }
}
