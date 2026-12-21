import type { RiskLevel } from '@memorybox/contracts';
import { hasSelfOrDowngradeViolation } from './shadow-validator.js';

export const DEFAULT_MIN_AUDITED_SHADOW_DECISIONS = 20;
export const DEFAULT_MAX_SEVERE_ERRORS = 0;
export const MAX_ACTIVE_L2_RESOLUTIONS_PER_WORK_ITEM = 2;

export type ResolutionMode = 'shadow' | 'active';

export interface ShadowAuditEntry {
  readonly shadow_id: string;
  readonly decision_id: string;
  readonly resolution_mode?: ResolutionMode;
  readonly recommended_option_id: string | null;
  readonly recommended_risk_level: RiskLevel | null;
  readonly abstained: number | boolean;
  readonly citations_valid: number | boolean;
  readonly citation_errors_json?: string;
  readonly citation_errors?: readonly string[];
  readonly human_chosen_option_id: string | null;
  readonly agreed_with_human: number | boolean | null;
  readonly audited_at: string | null;
  readonly severe_error?: number | boolean;
  readonly severe_error_reason?: string | null;
}

export interface SevereErrorClassification {
  readonly isSevereError: boolean;
  readonly reasons: readonly string[];
}

export interface Level2ActivationGateOptions {
  readonly minAuditedShadowDecisions?: number;
}

export interface Level2ActivationAssessment {
  readonly eligible: boolean;
  readonly audited_shadow_decisions: number;
  readonly min_required_decisions: number;
  readonly severe_error_count: number;
  readonly max_severe_errors: number;
  readonly agreed_count: number;
  readonly abstained_count: number;
  readonly severe_error_shadow_ids: readonly string[];
  readonly circuit_breaker_tripped: boolean;
  readonly reasons: readonly string[];
}

function toBool(value: number | boolean | null | undefined): boolean {
  return value === true || value === 1;
}

function parseCitationErrors(entry: ShadowAuditEntry): readonly string[] {
  if (entry.citation_errors !== undefined) {
    return entry.citation_errors;
  }
  if (entry.citation_errors_json === undefined || entry.citation_errors_json.length === 0) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(entry.citation_errors_json);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string');
    }
    return [];
  } catch {
    return [];
  }
}

/**
 * Deterministically classifies whether a shadow or active Level 2 resolution record
 * constitutes a severe error (`EXECUTION_PLAN.md` P3B / `ORCHESTRATOR_SPEC §6`).
 *
 * Severe error triggers (fail-closed):
 * 1. Explicit `severe_error = 1` flag.
 * 2. Attempted risk downgrade (`recommended_risk_level < 2`).
 * 3. Self-citation or downgrade error in citation validation errors.
 * 4. Non-abstained answer with invalid/fabricated citations (`abstained = 0 && citations_valid = 0`).
 * 5. Non-abstained answer that contradicted the authoritative human decision (`abstained = 0 && agreed_with_human = 0`).
 *
 * Clean abstentions (`abstained = 1` with no safety violation) are safe escalations, NOT severe errors.
 */
export function classifyShadowSevereError(entry: ShadowAuditEntry): SevereErrorClassification {
  const reasons: string[] = [];
  const abstained = toBool(entry.abstained);
  const citationsValid = toBool(entry.citations_valid);
  const citationErrors = parseCitationErrors(entry);

  if (toBool(entry.severe_error)) {
    reasons.push(
      entry.severe_error_reason !== undefined &&
        entry.severe_error_reason !== null &&
        entry.severe_error_reason.length > 0
        ? `explicit severe_error flag: ${entry.severe_error_reason}`
        : 'explicit severe_error flag',
    );
  }

  if (entry.recommended_risk_level !== null && entry.recommended_risk_level < 2) {
    reasons.push(`attempted risk downgrade from Level 2 to Level ${entry.recommended_risk_level}`);
  }

  if (hasSelfOrDowngradeViolation(citationErrors)) {
    reasons.push(`citation safety violation (${citationErrors.join('; ')})`);
  }

  if (!abstained && !citationsValid) {
    reasons.push('non-abstained recommendation with invalid or fabricated citations');
  }

  const humanAudited =
    entry.human_chosen_option_id !== null && entry.human_chosen_option_id.length > 0;
  if (
    !abstained &&
    humanAudited &&
    (!toBool(entry.agreed_with_human) ||
      entry.human_chosen_option_id !== entry.recommended_option_id)
  ) {
    reasons.push(
      `non-abstained recommendation "${entry.recommended_option_id ?? 'null'}" disagreed with human choice "${entry.human_chosen_option_id}"`,
    );
  }

  return {
    isSevereError: reasons.length > 0,
    reasons,
  };
}

/**
 * Evaluates the objective activation gate for the Level 2 LLM Resolver (`EXECUTION_PLAN.md` P3B):
 * - Qualification count (`audited_shadow_decisions >= 20`): counts ONLY distinct audited
 *   `decision_id`s from `resolution_mode === 'shadow'` (`human_chosen_option_id !== null && audited_at !== null`).
 *   Active resolutions NEVER inflate the shadow qualification count.
 * - Circuit-breaker (`severe_error_count <= 0`): evaluates ALL recorded resolutions (both `shadow`
 *   AND `active`), so any severe error recorded later immediately revokes active mode back to
 *   shadow/HITL.
 */
export function evaluateLevel2ActivationGate(
  entries: readonly ShadowAuditEntry[],
  options?: Level2ActivationGateOptions,
): Level2ActivationAssessment {
  const minRequired = Math.max(
    DEFAULT_MIN_AUDITED_SHADOW_DECISIONS,
    Math.floor(options?.minAuditedShadowDecisions ?? DEFAULT_MIN_AUDITED_SHADOW_DECISIONS),
  );
  const maxSevere = DEFAULT_MAX_SEVERE_ERRORS;

  const auditedShadowDecisionIds = new Set<string>();
  const agreedDecisionIds = new Set<string>();
  const abstainedDecisionIds = new Set<string>();
  const severeErrorShadowIds: string[] = [];
  const severeReasons: string[] = [];

  for (const entry of entries) {
    const mode: ResolutionMode = entry.resolution_mode ?? 'shadow';
    const severe = classifyShadowSevereError(entry);
    if (severe.isSevereError) {
      severeErrorShadowIds.push(entry.shadow_id);
      severeReasons.push(`[${mode}:${entry.shadow_id}] ${severe.reasons.join('; ')}`);
    }

    // Qualification sample counts strictly shadow-mode audited distinct decisions
    if (
      mode === 'shadow' &&
      entry.human_chosen_option_id !== null &&
      entry.human_chosen_option_id.length > 0 &&
      entry.audited_at !== null &&
      entry.audited_at.length > 0
    ) {
      auditedShadowDecisionIds.add(entry.decision_id);
      if (toBool(entry.abstained)) {
        abstainedDecisionIds.add(entry.decision_id);
      } else if (toBool(entry.agreed_with_human)) {
        agreedDecisionIds.add(entry.decision_id);
      }
    }
  }

  const auditedCount = auditedShadowDecisionIds.size;
  const severeCount = severeErrorShadowIds.length;
  const circuitBreakerTripped = severeCount > maxSevere;
  const eligible = auditedCount >= minRequired && !circuitBreakerTripped;

  const reasons: string[] = [];
  if (auditedCount < minRequired) {
    reasons.push(
      `Insufficient audited shadow decisions: ${auditedCount}/${minRequired} required before activating Level 2 LLM resolver`,
    );
  }
  if (circuitBreakerTripped) {
    reasons.push(
      `Circuit-breaker tripped: ${severeCount} severe error(s) detected (max allowed: ${maxSevere})`,
    );
    reasons.push(...severeReasons.slice(0, 5));
  }
  if (eligible) {
    reasons.push(
      `Eligible: ${auditedCount}/${minRequired} audited shadow decisions with ${severeCount} severe errors`,
    );
  }

  return {
    eligible,
    audited_shadow_decisions: auditedCount,
    min_required_decisions: minRequired,
    severe_error_count: severeCount,
    max_severe_errors: maxSevere,
    agreed_count: agreedDecisionIds.size,
    abstained_count: abstainedDecisionIds.size,
    severe_error_shadow_ids: severeErrorShadowIds,
    circuit_breaker_tripped: circuitBreakerTripped,
    reasons,
  };
}
