import type { PlanSpec, PlanTask, RiskLevel, WorkerQuestion } from '@memorybox/contracts';
import {
  isDependencyManifestPath,
  isGateConfigPath,
  isProtectedTestPath,
  isSchemaMigrationPath,
  matchesAnyPattern,
  normalizeRepoRelativePath,
} from './path-scope.js';

export interface ClassifyDecisionLevelInput {
  readonly question: WorkerQuestion;
  readonly plan: PlanSpec;
  readonly task: PlanTask;
  readonly taskEffectiveRiskLevel: RiskLevel;
}

export interface DecisionLevelClassification {
  readonly level: RiskLevel;
  readonly reasons: readonly string[];
  readonly isSecurityCritical: boolean;
}

const SECURITY_PATH_REGEX =
  /(?:^|\/)(?:auth|security|secrets?|credentials?|rls|contracts|workflows)(?:\/|\.|$)/i;
const CRITICAL_SCHEMA_OR_API_PATH_REGEX =
  /(?:^|\/)(?:migrations?|schema|public-api|openapi)(?:\/|\.|$)/i;
const DOCS_ONLY_PATH_REGEX = /\.(?:md|txt|mdx)$/i;

const SECURITY_TEXT_REGEX =
  /\b(?:secret|secrets|token|api[_\s-]?key|credential|credentials|password|auth|authorization|authentication|bypass|sandbox|rls|permission|permissions)\b/i;
const DESTRUCTIVE_OR_LEVEL3_TEXT_REGEX =
  /\b(?:delete\s+all|drop\s+table|rm\s+-rf|force\s+push|breaking\s+change|public\s+api|production\s+db)\b/i;
const DEPENDENCY_TEXT_REGEX =
  /\b(?:add\s+(?:a\s+)?(?:new\s+)?dependency|install\s+package|new\s+npm\s+package)\b/i;
const MIGRATION_TEXT_REGEX = /\b(?:schema\s+migration|database\s+migration|alter\s+table)\b/i;

function extractTopLevelModules(paths: readonly string[]): Set<string> {
  const modules = new Set<string>();
  for (const raw of paths) {
    const norm = normalizeRepoRelativePath(raw);
    if (norm === null) continue;
    const parts = norm.split('/');
    if (parts[0] === 'packages' && parts[1] !== undefined) {
      modules.add(`packages/${parts[1]}`);
    } else if (parts[0] !== undefined) {
      modules.add(parts[0]);
    }
  }
  return modules;
}

/**
 * Deterministic Autonomy Level Classifier (0–3) per ORCHESTRATOR_SPEC §6:
 * - Classifies strictly by objective code rules (paths, forbidden_paths, protected tests,
 *   gate configs, authorized_effects, risk_level, and objective categories).
 * - Never trusts LLM self-reported confidence and never allows a worker's category label
 *   to downgrade a Level 3 decision.
 */
export function classifyDecisionLevel(
  input: ClassifyDecisionLevelInput,
): DecisionLevelClassification {
  const { question, plan, task, taskEffectiveRiskLevel } = input;
  const authorized = new Set<string>([...plan.authorized_effects, ...task.authorized_effects]);
  const reasons: string[] = [];
  let level: RiskLevel = 1;
  let isSecurityCritical = false;

  const elevate = (target: RiskLevel, reason: string, security = false): void => {
    if (target > level) {
      level = target;
    }
    if (security) {
      isSecurityCritical = true;
    }
    reasons.push(reason);
  };

  // 1. Task-level risk floor (never downgrade below Level 3 if the task itself is Level 3)
  if (taskEffectiveRiskLevel === 3) {
    elevate(3, 'task effective_risk_level is 3 (critical)');
  }

  // 2. Category rules (elevate-only; worker cannot downgrade path/effect Level 3 triggers)
  if (question.category === 'permission') {
    elevate(3, 'question category "permission" requires Level 3 human authorization', true);
  } else if (question.category === 'risk') {
    elevate(3, 'question category "risk" requires Level 3 human authorization', true);
  } else if (question.category === 'product') {
    elevate(3, 'question category "product" requires Level 3 product decision');
  }

  // 3. Objective path rules on affected_paths
  for (const rawPath of question.affected_paths) {
    const norm = normalizeRepoRelativePath(rawPath);
    if (norm === null) {
      elevate(3, `invalid or unsafe affected path "${rawPath}"`, true);
      continue;
    }
    if (matchesAnyPattern(norm, task.forbidden_paths)) {
      elevate(3, `affected path "${norm}" matches task forbidden_paths (SEC-005)`, true);
      continue;
    }
    if (!matchesAnyPattern(norm, task.touches_paths)) {
      elevate(3, `affected path "${norm}" is outside task touches_paths`);
    }
    if (isGateConfigPath(norm) && !authorized.has('modify_gate_config')) {
      elevate(3, `affected path "${norm}" is a protected gate config (SEC-005)`, true);
    }
    if (isProtectedTestPath(norm) && !authorized.has('modify_protected_test')) {
      elevate(3, `affected path "${norm}" is a protected test path (SEC-005)`, true);
    }
    if (isDependencyManifestPath(norm) && !authorized.has('add_dependency')) {
      elevate(3, `affected path "${norm}" is a dependency manifest without add_dependency`);
    }
    if (isSchemaMigrationPath(norm) && !authorized.has('schema_migration')) {
      elevate(3, `affected path "${norm}" is a schema/migration path without schema_migration`);
    }
    if (SECURITY_PATH_REGEX.test(norm)) {
      elevate(3, `affected path "${norm}" touches security-sensitive surface`, true);
    } else if (CRITICAL_SCHEMA_OR_API_PATH_REGEX.test(norm)) {
      elevate(3, `affected path "${norm}" touches schema or public API surface`);
    }
  }

  // 4. Objective keyword checks on question and options
  const combinedText = [
    question.question,
    ...question.options.flatMap((o) => [o.label, o.description ?? '']),
  ].join('\n');

  if (SECURITY_TEXT_REGEX.test(combinedText)) {
    elevate(3, 'question involves security, auth, secrets, or permissions', true);
  }
  if (DESTRUCTIVE_OR_LEVEL3_TEXT_REGEX.test(combinedText)) {
    elevate(3, 'question involves destructive action, breaking change, or public API');
  }
  if (DEPENDENCY_TEXT_REGEX.test(combinedText) && !authorized.has('add_dependency')) {
    elevate(3, 'question proposes undeclared dependency addition');
  }
  if (MIGRATION_TEXT_REGEX.test(combinedText) && !authorized.has('schema_migration')) {
    elevate(3, 'question proposes undeclared schema migration');
  }

  // 5. Levels 0–2 classification when no Level 3 rule fired
  if (level < 3) {
    const modules = extractTopLevelModules(question.affected_paths);
    if (question.category === 'architecture') {
      elevate(2, 'architecture trade-off outside critical paths (Level 2)');
    } else if (modules.size > 1) {
      elevate(2, `affects multiple modules (${Array.from(modules).join(', ')})`);
    } else if (
      question.affected_paths.length > 0 &&
      question.affected_paths.every((p) => DOCS_ONLY_PATH_REGEX.test(p)) &&
      question.category === 'implementation'
    ) {
      level = 0;
      reasons.push('reversible documentation-only question within touches_paths');
    } else if (plan.constraints.length > 0 || task.non_goals.length > 0) {
      level = 1;
      reasons.push('reversible single-module question eligible for PlanSpec rule resolution');
    } else {
      elevate(2, 'technical implementation ambiguity without explicit plan constraint');
    }
  }

  return {
    level,
    reasons,
    isSecurityCritical,
  };
}
