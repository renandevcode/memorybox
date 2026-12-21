export { generateEntityId, generateUlid, type OrchestratorEntityPrefix } from './ids.js';

export {
  ACTIVE_TASK_RUN_STATES,
  ALLOWED_TASK_RUN_TRANSITIONS,
  CANCELLABLE_TASK_RUN_STATES,
  InvalidStateTransitionError,
  TASK_RUN_STATES,
  TERMINAL_TASK_RUN_STATES,
  assertValidTaskRunTransition,
  canTransitionTaskRun,
  isActiveTaskRunState,
  isTerminalTaskRunState,
  type StateTransitionOptions,
  type TaskRunState,
} from './state-machine.js';

export {
  DEFAULT_GATE_CATALOG,
  extendGateCatalog,
  validateAcceptanceCheckAgainstCatalog,
  type BuiltinGateDefinition,
  type CommandGateDefinition,
  type GateArgValue,
  type GateArgs,
  type GateCatalog,
  type GateDefinition,
  type GateValidationIssue,
} from './gate-catalog.js';

export {
  evaluateScopeGuard,
  isDependencyManifestPath,
  isGateConfigPath,
  isProtectedTestPath,
  isSchemaMigrationPath,
  matchesAnyPattern,
  matchesPathPattern,
  normalizeRepoRelativePath,
  pathPatternsOverlap,
  type EvaluateScopeGuardInput,
  type FileChangeStatus,
  type ScopeGuardResult,
  type ScopeViolation,
  type ScopeViolationCode,
  type WorktreeFileChange,
} from './path-scope.js';

export {
  computeCanonicalSpecHash,
  deriveTaskRiskLevel,
  lintPlanSpec,
  type LintPlanSpecOptions,
  type SpecLintIssue,
  type SpecLintResult,
  type TaskRiskAssessment,
} from './spec-linter.js';

export {
  canConsumeRepairAttempt,
  checkPreExecutionBudgets,
  computeDiffHash,
  computeFailureFingerprint,
  detectExecutionLoop,
  type BudgetCheckResult,
  type BudgetUsage,
  type LoopDetectionInput,
  type LoopDetectionResult,
  type TaskBudgets,
} from './budgets.js';

export {
  classifyDecisionLevel,
  type ClassifyDecisionLevelInput,
  type DecisionLevelClassification,
} from './autonomy-classifier.js';

export {
  resolveDecisionDeterministically,
  type ApprovedDecisionSnapshot,
  type DeterministicResolutionResult,
  type DeterministicResolutionSource,
  type GateRunEvidenceSnapshot,
  type ResolveDecisionInput,
} from './deterministic-resolver.js';

export {
  evaluateReviewDecision,
  validateExogenousChecker,
  type EvaluateReviewDecisionInput,
  type ExogenousCheckerValidation,
  type ReviewPolicyDecision,
  type ValidateExogenousCheckerInput,
} from './review-policy.js';

export {
  parseShadowCitation,
  validateShadowResolutionOutput,
  type ParsedShadowCitation,
  type ShadowCitationKind,
  type ShadowValidationResult,
  type ValidateShadowResolutionInput,
} from './shadow-validator.js';

export { validatePlan, type ValidatePlanResponse } from './plan-validation.js';
