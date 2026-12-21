export {
  ForbiddenSandboxEnvError,
  SandboxUnavailableError,
  buildExecutorSandboxCommand,
  probeBwrapAvailability,
  type BwrapProbeResult,
  type ExecutorSandboxConfig,
  type SandboxCommandSpec,
} from './sandbox.js';

export { computeClockDelta, readClockSample, type ClockDelta, type ClockSample } from './clock.js';

export {
  isProcessAlive,
  isSameProcess,
  parseProcStat,
  readProcessIdentity,
  terminateProcessGroup,
  type ProcessIdentity,
  type TerminateProcessGroupResult,
} from './proc-identity.js';

export {
  ProcessSupervisor,
  type SupervisedExitReason,
  type SupervisedProcessResult,
  type SupervisedProcessSpec,
} from './supervisor.js';

export {
  GitCommandError,
  ZERO_GIT_OID,
  collectWorktreeChanges,
  createCandidateCommit,
  ensureDisposableWorktree,
  findModifiedGateConfigs,
  preserveWorktreeArtifacts,
  removeDisposableWorktree,
  resolveRefSha,
  runGit,
  updateRefConditional,
  type CollectedWorktreeChanges,
  type EnsureWorktreeInput,
  type PreservedRenameEntry,
  type PreservedWorktreeManifest,
} from './git-worktree.js';

export {
  runDeterministicGates,
  type DeterministicGateSuiteResult,
  type GateCheckOutcome,
  type RunDeterministicGatesInput,
} from './gate-runner.js';

export {
  recoverOrchestratorState,
  type BootRecoveryReport,
  type RecoverOrchestratorStateInput,
  type RecoveredRunReport,
} from './recovery.js';

export {
  DefaultCounterexampleExecutor,
  parseSafeCounterexampleCommand,
  runCounterexampleInDisposableWorktree,
  type CounterexampleExecutionResult,
  type CounterexampleExecutor,
  type CounterexampleStatus,
  type ParsedCounterexampleCommand,
  type RunCounterexampleInput,
} from './counterexample-runner.js';

export {
  DEFAULT_DECISION_TTL_MS,
  OrchestratorRunner,
  type CheckerExecutor,
  type CheckerInvocationContext,
  type CheckerInvocationResult,
  type CheckerOutcomeKind,
  type MakerExecutor,
  type MakerInvocationContext,
  type MakerInvocationResult,
  type MakerOutcomeKind,
  type OrchestratorRunSummary,
  type OrchestratorRunnerOptions,
  type RunnerLifecycleHooks,
} from './runner.js';
