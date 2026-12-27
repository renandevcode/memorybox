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
  buildGateCatalogForStack,
  detectZeroTestsExecuted,
  extendGateCatalog,
  validateAcceptanceCheckAgainstCatalog,
  type BuiltinGateDefinition,
  type CommandGateDefinition,
  type DetectedRepoStack,
  type GateArgValue,
  type GateArgs,
  type GateCatalog,
  type GateDefinition,
  type GateValidationIssue,
  type RepoStackKind,
} from './gate-catalog.js';

export {
  evaluateScopeGuard,
  isDependencyManifestPath,
  isGateConfigPath,
  isAgentInstructionPath,
  isProtectedTestPath,
  isSchemaMigrationPath,
  isSetupScriptPath,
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
  computeLoopSignature,
  detectExecutionLoop,
  type BudgetCheckResult,
  type BudgetUsage,
  type LoopDetectionInput,
  type LoopDetectionResult,
  type TaskBudgets,
} from './budgets.js';

export {
  ALLOWED_GATE_CONFIG_EXECUTABLES,
  OrchGateConfigError,
  applyOrchGateConfigToCatalog,
  parseOrchGateConfig,
  type OrchGateEntryConfig,
  type ParsedOrchGateConfig,
} from './gate-config.js';

export {
  MAX_TRANSIENT_RETRY_ATTEMPTS,
  TRANSIENT_BACKOFF_SCHEDULE_MS,
  classifyExecutionFailure,
  getTransientBackoffDelayMs,
  type ClassifiedExecutionFailure,
  type ExecutionFailureClass,
} from './failure-classification.js';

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
  type ModelIdentity,
  type ReviewPolicyDecision,
  type ValidateExogenousCheckerInput,
} from './review-policy.js';
export * from './auto-unlock-policy.js';

export {
  hasSelfOrDowngradeViolation,
  parseShadowCitation,
  validateShadowResolutionOutput,
  type ParsedShadowCitation,
  type ShadowCitationKind,
  type ShadowValidationResult,
  type ValidateShadowResolutionInput,
} from './shadow-validator.js';

export {
  DEFAULT_MAX_SEVERE_ERRORS,
  DEFAULT_MIN_AUDITED_SHADOW_DECISIONS,
  MAX_ACTIVE_L2_RESOLUTIONS_PER_WORK_ITEM,
  classifyShadowSevereError,
  evaluateLevel2ActivationGate,
  type Level2ActivationAssessment,
  type Level2ActivationGateOptions,
  type ResolutionMode,
  type SevereErrorClassification,
  type ShadowAuditEntry,
} from './level2-activation.js';

export { validatePlan, type ValidatePlanResponse } from './plan-validation.js';

export {
  COUNCIL_STATES,
  CouncilCardDiffItemSchema,
  CouncilReviewSchema,
  DecisionBriefSchema,
  anonymizeAndShuffleReviews,
  councilSuggestion,
  freezeDecisionBrief,
  needsCouncilCrossReview,
  synthesizeCouncil,
  type CouncilCardDiffItem,
  type CouncilReview,
  type CouncilState,
  type CouncilStrongestObjection,
  type CouncilSynthesis,
  type DecisionBrief,
} from './council.js';

export {
  DEFAULT_PLAN_TASK_BUDGETS,
  buildPlanDraft,
  type PlanDraftInput,
  type PlanDraftResult,
  type PlanDraftTaskInput,
} from './plan-draft.js';

export {
  affinityModelKey,
  affinityPreference,
  routingTaskClass,
  type AffinitySample,
} from './affinity.js';

export {
  ANTICIPATED_QUESTION_CONSTRAINT_PREFIX,
  CARD_STATUSES,
  DEFAULT_EXECUTION_PARALLELISM,
  MAX_ANTICIPATED_QUESTIONS,
  MAX_HANDOFF_NOTE_LINES,
  MAX_MEMORY_CANDIDATES_PER_PLAN,
  MAX_OPT_IN_PARALLELISM,
  buildAnticipatedQuestionConstraints,
  buildCardHandoffNote,
  buildPlanBranchName,
  buildPlanBranchRef,
  convertCardsToPlanDraftTasks,
  extractHandoffMemoryCandidates,
  formatCardCommitMessage,
  normalizeHandoffNote,
  parseAnticipatedQuestionConstraints,
  partitionIndependentCardGroups,
  renderCardsBoardMarkdown,
  taskRunStateToCardStatus,
  validateAnticipatedQuestions,
  validateCardDefinitions,
  type AnticipatedQuestionInput,
  type AnticipatedQuestionsValidationResult,
  type CardBoardRow,
  type CardBudgetInput,
  type CardDefinitionInput,
  type CardStatus,
  type CardValidationIssue,
  type CardValidationResult,
  type HandoffMemoryCandidate,
  type IndependentCardGroup,
  type NormalizedAnticipatedQuestion,
  type NormalizedCardDefinition,
  type PrGroupingMode,
} from './cards.js';
