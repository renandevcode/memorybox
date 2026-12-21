import type { ContentHash, PlanSpec } from '@memorybox/contracts';
import {
  lintPlanSpec,
  type LintPlanSpecOptions,
  type SpecLintIssue,
  type TaskRiskAssessment,
} from './spec-linter.js';

export interface ValidatePlanResponse {
  readonly valid: boolean;
  readonly spec_hash?: ContentHash;
  readonly plan?: PlanSpec;
  readonly topological_order?: readonly string[];
  readonly task_risks: readonly TaskRiskAssessment[];
  readonly errors: readonly SpecLintIssue[];
  readonly warnings: readonly SpecLintIssue[];
}

/**
 * Pure programmatic entry point for `plan.validate` (P1C; ready to be exposed via MCP in P3B).
 * Performs schema validation, DAG cycle detection, closed gate catalog enforcement (SEC-005),
 * scope overlap checks, automatic risk derivation and canonical SHA-256 `spec_hash` computation.
 */
export function validatePlan(
  rawInput: unknown,
  options?: LintPlanSpecOptions,
): ValidatePlanResponse {
  const result = lintPlanSpec(rawInput, options);
  return {
    valid: result.valid,
    spec_hash: result.spec_hash,
    plan: result.plan,
    topological_order: result.topological_order,
    task_risks: result.task_risks,
    errors: result.errors,
    warnings: result.warnings,
  };
}
