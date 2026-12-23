export {
  CHECKER_REVIEW_DIR,
  ForbiddenSandboxEnvError,
  SandboxUnavailableError,
  buildExecutorSandboxCommand,
  probeBwrapAvailability,
  resolveSandboxEmptyDir,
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
  resolveWorktreesRoot,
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

export {
  ForbiddenUdsCapabilityError,
  OutboxDrainer,
  resolveDefaultMemoryBoxSocketPath,
  validateOrchestratorCapabilities,
  type OutboxDrainReport,
  type OutboxDrainerOptions,
} from './outbox-drainer.js';

export {
  ContextCompilerClient,
  buildOfflineFallbackContext,
  type ContextCompileFallbackInput,
  type ContextCompilerClientOptions,
  type ContextCompilerPort,
} from './context-client.js';

export {
  deriveOrchestratorRepoId,
  isOfflineTransportError,
  sendNdjsonOverUds,
  validateRequiredOrchestratorCapabilities,
  type UdsJsonResponse,
} from './uds-transport.js';

export {
  evaluateRepositoryLevel2Gate,
  runConditionalLevel2Resolution,
  runShadowConsultation,
  type ConditionalLevel2Result,
  type RunConditionalLevel2Input,
  type RunShadowConsultationInput,
  type ShadowArchitectInput,
  type ShadowArchitectPort,
  type ShadowArchitectResponse,
} from './shadow-resolver.js';

export {
  formatMorningDigestCli,
  generateMorningDigest,
  type DigestApprovedTaskItem,
  type DigestAttentionTaskItem,
  type DigestDecisionSummary,
  type DigestShadowAuditSummary,
  type GenerateMorningDigestOptions,
  type MorningDigestReport,
} from './digest.js';

export {
  PlanSubmissionService,
  PlanValidationError,
  type DraftPlanServiceInput,
  type DraftPlanServiceResult,
  type McpSubmitPlanResult,
  type PlanStatusQuery,
  type PlanStatusReport,
  type RequestPlanApprovalResult,
} from './plan-submission.js';

export * from './learning/index.js';

export * from './checker-pool.js';
export { CouncilService, type CouncilModel, type CouncilRunResult } from './council.js';

export * from './daemon-lock.js';

export { EXECUTOR_SKILL_DIR, prepareSkillGuidance } from './skill-packs.js';

export { validateConcurrency, type ConcurrencyLimits } from './worker-pool.js';
