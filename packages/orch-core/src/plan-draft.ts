import type {
  AcceptanceCheck,
  AuthorizedEffect,
  CheckerMode,
  PlanConstraint,
  PlanSpec,
  RiskLevel,
} from '@memorybox/contracts';
import { DEFAULT_GATE_CATALOG, type GateCatalog } from './gate-catalog.js';
import { createHash } from 'node:crypto';
import { validatePlan, type ValidatePlanResponse } from './plan-validation.js';

export const DEFAULT_PLAN_TASK_BUDGETS = Object.freeze({
  max_repair_attempts: 3,
  max_wall_minutes: 30,
  max_idle_minutes: 10,
  max_model_calls: 12,
});

export interface PlanDraftTaskInput {
  readonly id: string;
  readonly title: string;
  readonly objective: string;
  readonly non_goals?: readonly string[];
  readonly depends_on?: readonly string[];
  readonly touches_paths: readonly string[];
  readonly forbidden_paths?: readonly string[];
  readonly acceptance?: readonly AcceptanceCheck[];
  readonly authorized_effects?: readonly AuthorizedEffect[];
  readonly risk_override?: RiskLevel;
  readonly max_repair_attempts?: number;
  readonly max_wall_minutes?: number;
  readonly max_idle_minutes?: number;
  readonly max_model_calls?: number;
}

export interface PlanDraftInput {
  readonly plan_id?: string;
  readonly version?: number;
  readonly work_item_id?: string;
  readonly repo_path: string;
  readonly base_ref?: string;
  readonly base_sha: string;
  readonly checker_mode?: CheckerMode;
  readonly constraints?: readonly PlanConstraint[];
  readonly authorized_effects?: readonly AuthorizedEffect[];
  readonly tasks: readonly PlanDraftTaskInput[];
}

export interface PlanDraftResult {
  readonly draft: PlanSpec | Record<string, unknown>;
  readonly validation: ValidatePlanResponse;
  readonly available_gates: readonly string[];
}

function slugifyPlanId(seed: string, input: PlanDraftInput): string {
  const slug = seed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const suffix = createHash('sha256')
    .update(
      JSON.stringify([
        input.repo_path,
        input.base_sha,
        input.tasks.map((t) => [t.id, t.title, t.objective, t.touches_paths]),
      ]),
    )
    .digest('hex')
    .slice(0, 16);
  return slug.length > 0 ? `plan-${slug}-${suffix}` : `plan-${suffix}`;
}

/**
 * Builds a canonical `PlanSpec` draft (`schema_version: 1`) with safe defaults and runs
 * deterministic validation (`validatePlan`) against the closed named `GateCatalog` (`SEC-005`).
 * Does NOT persist or approve the plan (`SEC-002`).
 */
export function buildPlanDraft(
  input: PlanDraftInput,
  options?: { readonly catalog?: GateCatalog },
): PlanDraftResult {
  const catalog = options?.catalog ?? DEFAULT_GATE_CATALOG;
  const availableGates = Object.keys(catalog).sort();

  const defaultAcceptance: readonly AcceptanceCheck[] = [
    ...(catalog['typecheck'] !== undefined ? [{ cmd: 'typecheck', required: true }] : []),
    ...(catalog['test'] !== undefined ? [{ cmd: 'test', required: true }] : []),
  ];

  const firstCommandGate = availableGates.find((gateId) => catalog[gateId]?.kind === 'command');
  const fallbackAcceptance: readonly AcceptanceCheck[] =
    defaultAcceptance.length > 0
      ? defaultAcceptance
      : firstCommandGate !== undefined
        ? [{ cmd: firstCommandGate, required: true }]
        : [];

  const firstTitle = input.tasks[0]?.title ?? 'plan';
  const planId =
    input.plan_id !== undefined && input.plan_id.trim().length > 0
      ? input.plan_id.trim()
      : slugifyPlanId(firstTitle, input);

  const rawDraft: Record<string, unknown> = {
    schema_version: 1,
    plan_id: planId,
    version: input.version ?? 1,
    ...(input.work_item_id !== undefined ? { work_item_id: input.work_item_id } : {}),
    repo_path: input.repo_path,
    base_ref: input.base_ref ?? 'main',
    base_sha: input.base_sha,
    ...(input.checker_mode !== undefined ? { checker_mode: input.checker_mode } : {}),
    constraints: [...(input.constraints ?? [])],
    authorized_effects: [...(input.authorized_effects ?? [])],
    tasks: input.tasks.map((task) => ({
      id: task.id,
      title: task.title,
      objective: task.objective,
      non_goals: [...(task.non_goals ?? [])],
      depends_on: [...(task.depends_on ?? [])],
      touches_paths: [...task.touches_paths],
      forbidden_paths: [...(task.forbidden_paths ?? [])],
      acceptance:
        task.acceptance !== undefined && task.acceptance.length > 0
          ? task.acceptance.map((check) => ({ ...check }))
          : fallbackAcceptance.map((check) => ({ ...check })),
      authorized_effects: [...(task.authorized_effects ?? [])],
      ...(task.risk_override !== undefined ? { risk_override: task.risk_override } : {}),
      max_repair_attempts:
        task.max_repair_attempts ?? DEFAULT_PLAN_TASK_BUDGETS.max_repair_attempts,
      max_wall_minutes: task.max_wall_minutes ?? DEFAULT_PLAN_TASK_BUDGETS.max_wall_minutes,
      max_idle_minutes: task.max_idle_minutes ?? DEFAULT_PLAN_TASK_BUDGETS.max_idle_minutes,
      max_model_calls: task.max_model_calls ?? DEFAULT_PLAN_TASK_BUDGETS.max_model_calls,
    })),
  };

  const validation = validatePlan(rawDraft, { catalog });
  return {
    draft: validation.plan ?? rawDraft,
    validation,
    available_gates: availableGates,
  };
}
