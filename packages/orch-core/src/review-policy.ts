import {
  CheckerResultSchema,
  type CheckerEvidence,
  type CheckerMode,
  type CheckerResult,
  type RiskLevel,
} from '@memorybox/contracts';

export interface ModelIdentity {
  readonly adapter: 'claude' | 'codex' | 'agy';
  readonly model_provider: string;
  readonly model_id: string;
  readonly quota_pool_id: string;
  readonly identity_verified: boolean;
}

export interface ValidateExogenousCheckerInput {
  readonly candidate: ModelIdentity | null | undefined;
  readonly diffAuthors: readonly (string | null)[];
  /**
   * Explicit plan review mode (`'exogenous'` by default). Only when the approved plan opts into
   * `'same_provider_clean_session'` is same-provider review in a clean isolated session permitted.
   */
  readonly checkerMode?: CheckerMode;
}

export type ExogenousCheckerValidation =
  | { readonly eligible: true; readonly normalizedCheckerProvider: string }
  | { readonly eligible: false; readonly reason: string };

function normalizeProvider(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Invariant SEC-006 (`ORCHESTRATOR_SPEC §4`):
 * `checker.model_provider ∉ diff_authors`.
 * If no eligible exogenous reviewer exists, integration MUST be held without integrating.
 */
export function validateExogenousChecker(
  input: ValidateExogenousCheckerInput,
): ExogenousCheckerValidation {
  if (input.candidate == null) {
    return {
      eligible: false,
      reason: 'No exogenous checker adapter configured (SEC-006)',
    };
  }

  if (
    input.candidate.identity_verified !== true ||
    input.candidate.model_id.trim().length === 0 ||
    input.candidate.quota_pool_id.trim().length === 0 ||
    input.diffAuthors.includes(null)
  ) {
    return {
      eligible: false,
      reason: 'Checker or diff author model identity is unverified (SEC-006)',
    };
  }

  const normalizedChecker = normalizeProvider(input.candidate.model_provider);
  if (normalizedChecker.length === 0) {
    return {
      eligible: false,
      reason: 'Checker provider identifier cannot be empty (SEC-006)',
    };
  }

  const normalizedAuthors = new Set(
    input.diffAuthors.flatMap((author) => (author === null ? [] : [normalizeProvider(author)])),
  );

  if (
    input.checkerMode !== 'same_provider_clean_session' &&
    normalizedAuthors.has(normalizedChecker)
  ) {
    return {
      eligible: false,
      reason: `SEC-006 violation: checker provider "${input.candidate.model_provider}" is in diff_authors [${Array.from(normalizedAuthors).join(', ')}]`,
    };
  }

  return {
    eligible: true,
    normalizedCheckerProvider: normalizedChecker,
  };
}

export interface EvaluateReviewDecisionInput {
  readonly gatesPassed: boolean;
  readonly scopeCompliant: boolean;
  readonly taskEffectiveRiskLevel: RiskLevel;
  readonly checkerResult: CheckerResult;
  /**
   * Effective risk level at or above which `CONCERNS` holds for human review instead of
   * integrating automatically. Defaults to `3` (critical).
   */
  readonly holdConcernsAtRiskLevel?: RiskLevel;
}

export type ReviewPolicyDecision =
  | {
      readonly action: 'INTEGRATE';
      readonly recordConcernsForDigest: boolean;
      readonly concerns: readonly string[];
    }
  | {
      readonly action: 'RETRY_MAKER';
      readonly consumeRepairBudget: true;
      readonly evidence: readonly CheckerEvidence[];
      readonly summary: string;
    }
  | {
      readonly action: 'HOLD_FOR_HUMAN';
      readonly consumeRepairBudget: false;
      readonly recordConcernsForDigest: boolean;
      readonly reason: 'CONCERNS_ON_CRITICAL_RISK' | 'CHECKER_UNAVAILABLE';
      readonly detail: string;
    }
  | {
      readonly action: 'REJECT_INVALID_APPROVAL';
      readonly reason: 'APPROVED_WITH_RED_GATE' | 'CONCERNS_WITH_RED_GATE';
      readonly detail: string;
    };

/**
 * Control-plane enforcement of the 4 Checker verdicts (`ORCHESTRATOR_SPEC §4`, `CONTRACTS_SPEC §7`):
 * `GatesPassed ∧ AcceptancePassed ∧ ScopeCompliant ∧ (CheckerVerdict ∈ {'APPROVED', 'CONCERNS'})`.
 * Explicitly rejects any Checker attempt to approve when deterministic gates or scope_guard failed.
 */
export function evaluateReviewDecision(input: EvaluateReviewDecisionInput): ReviewPolicyDecision {
  const result = CheckerResultSchema.parse(input.checkerResult);
  const holdThreshold = input.holdConcernsAtRiskLevel ?? 3;

  if (result.verdict === 'APPROVED') {
    if (!input.gatesPassed || !input.scopeCompliant || !result.scope_compliant) {
      return {
        action: 'REJECT_INVALID_APPROVAL',
        reason: 'APPROVED_WITH_RED_GATE',
        detail: `Checker returned APPROVED but control-plane gate invariants failed (gatesPassed=${String(input.gatesPassed)}, scopeCompliant=${String(input.scopeCompliant)}, checker.scope_compliant=${String(result.scope_compliant)})`,
      };
    }
    return {
      action: 'INTEGRATE',
      recordConcernsForDigest: false,
      concerns: result.concerns,
    };
  }

  if (result.verdict === 'CONCERNS') {
    if (!input.gatesPassed || !input.scopeCompliant || !result.scope_compliant) {
      return {
        action: 'REJECT_INVALID_APPROVAL',
        reason: 'CONCERNS_WITH_RED_GATE',
        detail: `Checker returned CONCERNS but deterministic gates/scope failed (gatesPassed=${String(input.gatesPassed)}, scopeCompliant=${String(input.scopeCompliant)})`,
      };
    }
    if (input.taskEffectiveRiskLevel >= holdThreshold) {
      return {
        action: 'HOLD_FOR_HUMAN',
        consumeRepairBudget: false,
        recordConcernsForDigest: true,
        reason: 'CONCERNS_ON_CRITICAL_RISK',
        detail: `Checker raised CONCERNS on critical-risk task (effective_risk_level=${input.taskEffectiveRiskLevel}): ${result.concerns.join('; ') || result.summary}`,
      };
    }
    return {
      action: 'INTEGRATE',
      recordConcernsForDigest: true,
      concerns: result.concerns.length > 0 ? result.concerns : [result.summary],
    };
  }

  if (result.verdict === 'REJECTED_WITH_EVIDENCE') {
    return {
      action: 'RETRY_MAKER',
      consumeRepairBudget: true,
      evidence: result.evidence,
      summary: result.summary,
    };
  }

  // UNAVAILABLE
  return {
    action: 'HOLD_FOR_HUMAN',
    consumeRepairBudget: false,
    recordConcernsForDigest: false,
    reason: 'CHECKER_UNAVAILABLE',
    detail: `Checker unavailable (${result.unavailable_reason ?? result.summary}); holding integration without consuming repair_budget`,
  };
}
