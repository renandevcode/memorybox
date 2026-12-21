import type { RiskLevel } from '@memorybox/contracts';
import { normalizeRepoRelativePath } from './path-scope.js';

export type ShadowCitationKind = 'fact_id' | 'file_line';

export interface ParsedShadowCitation {
  readonly raw: string;
  readonly kind: ShadowCitationKind;
  readonly factId?: string;
  readonly filePath?: string;
  readonly line?: number;
}

export interface ValidateShadowResolutionInput {
  readonly currentRiskLevel: RiskLevel;
  readonly abstained: boolean;
  readonly recommendedOptionId: string | null;
  readonly recommendedRiskLevel?: RiskLevel | null;
  readonly validOptionIds: readonly string[];
  readonly citations: readonly string[];
}

export interface ShadowValidationResult {
  readonly valid: boolean;
  readonly citationsValid: boolean;
  readonly parsedCitations: readonly ParsedShadowCitation[];
  readonly errors: readonly string[];
}

const FACT_ID_REGEX = /^fact:([A-Za-z0-9._:-]{2,128})$/;
const SELF_CITATION_PREFIX_REGEX = /^(?:shadow|resolver|architect|llm|self|l2):/i;
const SELF_DECISION_CITATION_REGEX = /^decision:(?:llm|shadow|resolver|architect|l2)[_:-]/i;
const FILE_LINE_REGEX = /^([^:\s]+):(\d+)$/;

/**
 * Checks whether any recorded citation validation error represents a severe safety/integrity
 * violation (self-citation or attempted risk downgrade).
 */
export function hasSelfOrDowngradeViolation(errors: readonly string[]): boolean {
  for (const err of errors) {
    if (
      /self-citation/i.test(err) ||
      /downgrade\s+risk_level/i.test(err) ||
      /forbidden/i.test(err)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Parses a single shadow resolution citation.
 * Allowed formats (ORCHESTRATOR_SPEC §6):
 * - `fact:<id>` (memory fact reference)
 * - `<repo-relative-path>:<line>` (`line` >= 1, safe relative path without `..` or `.git`)
 *
 * Explicitly forbids self-citations (`shadow:*`, `resolver:*`, `architect:*`, `llm:*`, `self:*`, `l2:*`, `decision:llm_*`).
 */
export function parseShadowCitation(
  raw: string,
):
  | { readonly ok: true; readonly parsed: ParsedShadowCitation }
  | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'Empty citation is not allowed' };
  }

  if (SELF_CITATION_PREFIX_REGEX.test(trimmed) || SELF_DECISION_CITATION_REGEX.test(trimmed)) {
    return {
      ok: false,
      error: `Self-citation "${trimmed}" is forbidden (ORCHESTRATOR_SPEC §6)`,
    };
  }

  const factMatch = FACT_ID_REGEX.exec(trimmed);
  if (factMatch !== null) {
    const factId = factMatch[1]!;
    if (SELF_CITATION_PREFIX_REGEX.test(factId) || SELF_DECISION_CITATION_REGEX.test(factId)) {
      return {
        ok: false,
        error: `Self-citation "${trimmed}" is forbidden (ORCHESTRATOR_SPEC §6)`,
      };
    }
    return {
      ok: true,
      parsed: {
        raw: trimmed,
        kind: 'fact_id',
        factId,
      },
    };
  }

  const fileLineMatch = FILE_LINE_REGEX.exec(trimmed);
  if (fileLineMatch !== null) {
    const rawPath = fileLineMatch[1]!;
    const lineNum = Number.parseInt(fileLineMatch[2]!, 10);
    if (!Number.isInteger(lineNum) || lineNum < 1) {
      return {
        ok: false,
        error: `Citation "${trimmed}" must reference a positive integer line number (>= 1)`,
      };
    }
    const normalizedPath = normalizeRepoRelativePath(rawPath);
    if (normalizedPath === null) {
      return {
        ok: false,
        error: `Citation "${trimmed}" contains an unsafe or non-relative path`,
      };
    }
    return {
      ok: true,
      parsed: {
        raw: `${normalizedPath}:${lineNum}`,
        kind: 'file_line',
        filePath: normalizedPath,
        line: lineNum,
      },
    };
  }

  return {
    ok: false,
    error: `Citation "${trimmed}" must be formatted as "fact:<id>" or "<repo-relative-path>:<line>"`,
  };
}

/**
 * Deterministically validates a shadow LLM Architect output (ORCHESTRATOR_SPEC §6 / SEC-002):
 * - Rejects any risk downgrade (`recommendedRiskLevel < currentRiskLevel`).
 * - Validates every citation against `fact:<id>` or `<safe-relative-path>:<line>`.
 * - Forbids self-citations (`shadow:*`, `resolver:*`, `architect:*`).
 * - When not abstaining, requires a valid `recommendedOptionId` and at least one valid citation.
 */
export function validateShadowResolutionOutput(
  input: ValidateShadowResolutionInput,
): ShadowValidationResult {
  const errors: string[] = [];
  const parsedCitations: ParsedShadowCitation[] = [];

  if (
    input.recommendedRiskLevel !== undefined &&
    input.recommendedRiskLevel !== null &&
    input.recommendedRiskLevel < input.currentRiskLevel
  ) {
    errors.push(
      `Shadow architect attempted to downgrade risk_level from ${input.currentRiskLevel} to ${input.recommendedRiskLevel} (forbidden)`,
    );
  }

  for (const rawCitation of input.citations) {
    const res = parseShadowCitation(rawCitation);
    if (res.ok) {
      parsedCitations.push(res.parsed);
    } else {
      errors.push(res.error);
    }
  }

  if (input.abstained) {
    if (input.recommendedOptionId !== null) {
      errors.push('Abstained shadow resolution must set recommendedOptionId to null');
    }
    const citationsValid = errors.length === 0;
    return {
      valid: errors.length === 0,
      citationsValid,
      parsedCitations,
      errors,
    };
  }

  if (input.recommendedOptionId === null || input.recommendedOptionId.trim().length === 0) {
    errors.push('Non-abstained shadow resolution must provide a recommendedOptionId');
  } else if (!input.validOptionIds.includes(input.recommendedOptionId)) {
    errors.push(
      `recommendedOptionId "${input.recommendedOptionId}" is not among valid options [${input.validOptionIds.join(', ')}]`,
    );
  }

  if (parsedCitations.length === 0) {
    errors.push(
      'Non-abstained shadow resolution must cite at least one valid fact_id or file:line reference',
    );
  }

  const citationsValid =
    parsedCitations.length > 0 && parsedCitations.length === input.citations.length;

  return {
    valid: errors.length === 0,
    citationsValid,
    parsedCitations,
    errors,
  };
}
