import { createHash } from 'node:crypto';
import {
  PlanSpecSchema,
  type ContentHash,
  type PlanSpec,
  type PlanTask,
  type RiskLevel,
} from '@memorybox/contracts';
import { ANTICIPATED_QUESTION_CONSTRAINT_PREFIX, MAX_ANTICIPATED_QUESTIONS } from './cards.js';
import {
  DEFAULT_GATE_CATALOG,
  validateAcceptanceCheckAgainstCatalog,
  type GateCatalog,
} from './gate-catalog.js';
import {
  isAgentInstructionPath,
  isDependencyManifestPath,
  isGateConfigPath,
  isSchemaMigrationPath,
  isSetupScriptPath,
  normalizeRepoRelativePath,
  pathPatternsOverlap,
} from './path-scope.js';

export interface SpecLintIssue {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

export interface TaskRiskAssessment {
  readonly task_id: string;
  readonly derived_risk_level: RiskLevel;
  readonly effective_risk_level: RiskLevel;
  readonly reasons: readonly string[];
}

export interface SpecLintResult {
  readonly valid: boolean;
  readonly plan?: PlanSpec;
  readonly spec_hash?: ContentHash;
  readonly topological_order?: readonly string[];
  readonly task_risks: readonly TaskRiskAssessment[];
  readonly errors: readonly SpecLintIssue[];
  readonly warnings: readonly SpecLintIssue[];
}

export interface LintPlanSpecOptions {
  readonly catalog?: GateCatalog;
}

const HIGH_RISK_PATH_REGEX =
  /(?:^|\/)(?:auth|security|secrets?|credentials?|migrations?|schema|contracts|workflows|rls)(?:\/|\.|$)/i;
const DOCS_ONLY_PATH_REGEX = /\.(?:md|txt|mdx)$/i;

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const sorted: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      sorted[k] = canonicalizeJsonValue(v);
    }
    return sorted;
  }
  return value;
}

/**
 * Computes a deterministic `sha256:<64 hex>` canonical spec_hash for a validated PlanSpec.
 */
export function computeCanonicalSpecHash(plan: PlanSpec): ContentHash {
  const canonicalJson = JSON.stringify(canonicalizeJsonValue(plan));
  const digest = createHash('sha256').update(canonicalJson, 'utf8').digest('hex');
  return `sha256:${digest}`;
}

function detectDependencyCyclesAndSort(
  tasks: readonly PlanTask[],
):
  | { readonly ok: true; readonly order: readonly string[] }
  | { readonly ok: false; readonly cycle: readonly string[] } {
  const taskMap = new Map<string, PlanTask>();
  for (const task of tasks) {
    taskMap.set(task.id, task);
  }

  // 0 = unvisited, 1 = visiting, 2 = visited
  const color = new Map<string, number>();
  const stack: string[] = [];
  const order: string[] = [];

  function dfs(taskId: string): readonly string[] | null {
    color.set(taskId, 1);
    stack.push(taskId);
    const task = taskMap.get(taskId);
    if (task !== undefined) {
      for (const dep of task.depends_on) {
        const depColor = color.get(dep) ?? 0;
        if (depColor === 1) {
          const cycleStart = stack.indexOf(dep);
          return [...stack.slice(cycleStart), dep];
        }
        if (depColor === 0) {
          const found = dfs(dep);
          if (found !== null) {
            return found;
          }
        }
      }
    }
    stack.pop();
    color.set(taskId, 2);
    order.push(taskId);
    return null;
  }

  for (const task of tasks) {
    if ((color.get(task.id) ?? 0) === 0) {
      const cycle = dfs(task.id);
      if (cycle !== null) {
        return { ok: false, cycle };
      }
    }
  }

  return { ok: true, order };
}

function extractTopLevelPackages(paths: readonly string[]): Set<string> {
  const pkgs = new Set<string>();
  for (const raw of paths) {
    const norm = normalizeRepoRelativePath(raw);
    if (norm === null) continue;
    const parts = norm.split('/');
    if (parts[0] === 'packages' && parts[1] !== undefined) {
      pkgs.add(`packages/${parts[1]}`);
    } else if (parts[0] !== undefined) {
      pkgs.add(parts[0]);
    }
  }
  return pkgs;
}

export function deriveTaskRiskLevel(
  task: PlanTask,
  planAuthorizedEffects: readonly string[],
): { readonly level: RiskLevel; readonly reasons: readonly string[] } {
  const reasons: string[] = [];
  let level: RiskLevel = 1;

  const combinedEffects = new Set<string>([...planAuthorizedEffects, ...task.authorized_effects]);
  const level3Effects = [
    'add_dependency',
    'schema_migration',
    'modify_protected_test',
    'modify_gate_config',
    'modify_setup_script',
    'network_access',
    'env_change',
  ];

  for (const eff of level3Effects) {
    if (combinedEffects.has(eff)) {
      level = 3;
      reasons.push(`authorized_effect "${eff}" is classified Level 3`);
    }
  }

  for (const rawPath of task.touches_paths) {
    const norm = normalizeRepoRelativePath(rawPath);
    if (norm === null) continue;

    if (
      isGateConfigPath(norm) ||
      isDependencyManifestPath(norm) ||
      isSchemaMigrationPath(norm) ||
      isSetupScriptPath(norm) ||
      isAgentInstructionPath(norm) ||
      HIGH_RISK_PATH_REGEX.test(norm)
    ) {
      level = 3;
      reasons.push(`touches sensitive/protected path "${norm}"`);
    }
  }

  if (level < 3) {
    const touchedPackages = extractTopLevelPackages(task.touches_paths);
    if (touchedPackages.size > 1) {
      level = 2;
      reasons.push(
        `touches multiple top-level modules (${Array.from(touchedPackages).join(', ')})`,
      );
    } else if (task.touches_paths.every((p) => DOCS_ONLY_PATH_REGEX.test(p))) {
      level = 0;
      reasons.push('touches documentation files only');
    } else {
      reasons.push('reversible single-module change within explicit touches_paths');
    }
  }

  return { level, reasons };
}

/**
 * Deterministic Spec Linter (P1A / ORCHESTRATOR_SPEC §3 / CONTRACTS_SPEC §7).
 */
export function lintPlanSpec(rawInput: unknown, options?: LintPlanSpecOptions): SpecLintResult {
  const catalog = options?.catalog ?? DEFAULT_GATE_CATALOG;
  const parsed = PlanSpecSchema.safeParse(rawInput);

  if (!parsed.success) {
    const errors: SpecLintIssue[] = parsed.error.issues.map((issue) => ({
      code: 'SCHEMA_VALIDATION_ERROR',
      path: issue.path.length > 0 ? issue.path.join('.') : '$',
      message: issue.message,
    }));
    return {
      valid: false,
      task_risks: [],
      errors,
      warnings: [],
    };
  }

  const plan = parsed.data;
  const errors: SpecLintIssue[] = [];
  const warnings: SpecLintIssue[] = [];
  const taskRisks: TaskRiskAssessment[] = [];

  // 1. Cycle detection & topological ordering
  const dag = detectDependencyCyclesAndSort(plan.tasks);
  if (!dag.ok) {
    errors.push({
      code: 'DEPENDENCY_CYCLE',
      path: 'tasks',
      message: `Circular task dependency detected: ${dag.cycle.join(' -> ')}`,
    });
  }

  // 1b. Anticipated questions cap (max 3 approved with the plan)
  const anticipatedQuestions = plan.constraints.filter((c) =>
    c.id.startsWith(ANTICIPATED_QUESTION_CONSTRAINT_PREFIX),
  );
  if (anticipatedQuestions.length > MAX_ANTICIPATED_QUESTIONS) {
    errors.push({
      code: 'TOO_MANY_ANTICIPATED_QUESTIONS',
      path: 'constraints',
      message: `At most ${MAX_ANTICIPATED_QUESTIONS} anticipated questions may be bundled with a plan (got ${anticipatedQuestions.length})`,
    });
  }

  // 2. Per-task validations
  for (let i = 0; i < plan.tasks.length; i += 1) {
    const task = plan.tasks[i]!;
    const taskPath = `tasks[${i}] (${task.id})`;

    // 2a. Validate touches_paths & forbidden_paths
    for (let t = 0; t < task.touches_paths.length; t += 1) {
      const tp = task.touches_paths[t]!;
      if (normalizeRepoRelativePath(tp) === null) {
        errors.push({
          code: 'INVALID_TOUCHES_PATH',
          path: `${taskPath}.touches_paths[${t}]`,
          message: `Invalid touches_path "${tp}" (must be repository-relative, no ".." or ".git")`,
        });
      }
    }

    for (let f = 0; f < task.forbidden_paths.length; f += 1) {
      const fp = task.forbidden_paths[f]!;
      if (normalizeRepoRelativePath(fp) === null) {
        errors.push({
          code: 'INVALID_FORBIDDEN_PATH',
          path: `${taskPath}.forbidden_paths[${f}]`,
          message: `Invalid forbidden_path "${fp}" (must be repository-relative, no ".." or ".git")`,
        });
      }
    }

    for (const tp of task.touches_paths) {
      for (const fp of task.forbidden_paths) {
        if (pathPatternsOverlap(tp, fp)) {
          errors.push({
            code: 'TOUCHES_FORBIDDEN_OVERLAP',
            path: `${taskPath}.touches_paths`,
            message: `touches_paths entry "${tp}" overlaps with forbidden_paths entry "${fp}"`,
          });
        }
      }
    }

    // 2b. Validate acceptance checks against closed named GateCatalog (SEC-005)
    let requiredCount = 0;
    for (let a = 0; a < task.acceptance.length; a += 1) {
      const check = task.acceptance[a]!;
      if (check.required) {
        requiredCount += 1;
      }
      const gateIssues = validateAcceptanceCheckAgainstCatalog(check, catalog);
      for (const gi of gateIssues) {
        errors.push({
          code: gi.code,
          path: `${taskPath}.acceptance[${a}]`,
          message: gi.message,
        });
      }
    }

    if (requiredCount === 0) {
      errors.push({
        code: 'NO_REQUIRED_ACCEPTANCE_CHECK',
        path: `${taskPath}.acceptance`,
        message: `Task "${task.id}" must define at least one required executable acceptance check`,
      });
    }

    // 2c. Automatic risk derivation & risk_override (elevate-only!)
    const derived = deriveTaskRiskLevel(task, plan.authorized_effects);
    let effectiveRisk: RiskLevel = derived.level;
    if (task.risk_override !== undefined) {
      if (task.risk_override < derived.level) {
        errors.push({
          code: 'RISK_DOWNGRADE_FORBIDDEN',
          path: `${taskPath}.risk_override`,
          message: `Task "${task.id}" attempted to downgrade risk_level from derived ${derived.level} to ${task.risk_override} (risk_override may only elevate)`,
        });
      } else {
        effectiveRisk = task.risk_override;
      }
    }

    if (task.max_idle_minutes > task.max_wall_minutes) {
      warnings.push({
        code: 'IDLE_EXCEEDS_WALL',
        path: `${taskPath}.max_idle_minutes`,
        message: `max_idle_minutes (${task.max_idle_minutes}) exceeds max_wall_minutes (${task.max_wall_minutes})`,
      });
    }

    taskRisks.push({
      task_id: task.id,
      derived_risk_level: derived.level,
      effective_risk_level: effectiveRisk,
      reasons: derived.reasons,
    });
  }

  if (errors.length > 0 || !dag.ok) {
    return {
      valid: false,
      task_risks: taskRisks,
      errors,
      warnings,
    };
  }

  return {
    valid: true,
    plan,
    spec_hash: computeCanonicalSpecHash(plan),
    topological_order: dag.order,
    task_risks: taskRisks,
    errors: [],
    warnings,
  };
}
