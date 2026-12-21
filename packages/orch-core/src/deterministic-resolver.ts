import type {
  Authority,
  PlanConstraint,
  PlanSpec,
  PlanTask,
  WorkerQuestion,
  WorkerQuestionOption,
} from '@memorybox/contracts';
import type { DecisionLevelClassification } from './autonomy-classifier.js';
import { matchesAnyPattern, normalizeRepoRelativePath } from './path-scope.js';

export interface ApprovedDecisionSnapshot {
  readonly decision_id: string;
  readonly question_text: string;
  readonly chosen_option_id: string;
  readonly chosen_option_label?: string;
  readonly affected_paths: readonly string[];
}

export interface GateRunEvidenceSnapshot {
  readonly gate_run_id: string;
  readonly gate_id: string;
  readonly status: string;
  readonly output_redacted: string;
}

export interface ResolveDecisionInput {
  readonly question: WorkerQuestion;
  readonly classification: DecisionLevelClassification;
  readonly plan: PlanSpec;
  readonly task: PlanTask;
  readonly approvedDecisions?: readonly ApprovedDecisionSnapshot[];
  readonly recentGateRuns?: readonly GateRunEvidenceSnapshot[];
}

export type DeterministicResolutionSource =
  'approved_decision' | 'plan_constraint' | 'plan_non_goals' | 'gate_evidence';

export type DeterministicResolutionResult =
  | {
      readonly resolved: true;
      readonly chosen_option_id: string;
      readonly chosen_option_label: string;
      readonly source: DeterministicResolutionSource;
      readonly evidence_refs: readonly string[];
      readonly rationale: string;
    }
  | {
      readonly resolved: false;
      readonly reason:
        'LEVEL_3_REQUIRES_HUMAN_APPROVAL' | 'NO_DETERMINISTIC_EVIDENCE' | 'CONFLICTING_RULES';
      readonly detail: string;
    };

const AUTHORITY_RANK: Readonly<Record<Authority, number>> = {
  policy: 4,
  decision: 3,
  convention: 2,
  observation: 1,
};

const NEGATION_REGEX =
  /\b(?:do\s+not|don't|never|avoid|forbid|prohibit|must\s+not|nao|não|nunca|evitar|proibido|sem)\b/i;

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9._/\s-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeSignificant(value: string): string[] {
  const stopWords = new Set([
    'the',
    'and',
    'for',
    'with',
    'from',
    'that',
    'this',
    'use',
    'using',
    'option',
    'should',
    'para',
    'com',
    'que',
    'uma',
    'por',
    'usar',
    'keep',
    'add',
  ]);
  return normalizeText(value)
    .split(' ')
    .filter((tok) => tok.length >= 3 && !stopWords.has(tok));
}

function optionMatchesText(option: WorkerQuestionOption, rawText: string): boolean {
  const normText = normalizeText(rawText);
  const normId = normalizeText(option.id);
  const normLabel = normalizeText(option.label);

  if (normLabel.length >= 3 && normText.includes(normLabel)) {
    return true;
  }
  // Match option.id only if it's descriptive (not generic like "opt_1", "a", "b")
  if (normId.length >= 4 && !/^opt[_-]?\d+$/.test(normId) && normText.includes(normId)) {
    return true;
  }

  const labelTokens = tokenizeSignificant(option.label);
  if (labelTokens.length >= 2) {
    const matched = labelTokens.filter((tok) => normText.includes(tok));
    if (matched.length === labelTokens.length) {
      return true;
    }
  }
  return false;
}

function optionMentionsForbiddenPath(
  option: WorkerQuestionOption,
  forbiddenPaths: readonly string[],
): boolean {
  if (forbiddenPaths.length === 0) {
    return false;
  }
  const text = `${option.label} ${option.description ?? ''}`;
  const pathCandidates = text.match(/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+/g) ?? [];
  for (const candidate of pathCandidates) {
    const norm = normalizeRepoRelativePath(candidate);
    if (norm !== null && matchesAnyPattern(norm, forbiddenPaths)) {
      return true;
    }
  }
  return false;
}

function pathsOverlap(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === 0 || b.length === 0) {
    return false;
  }
  const setA = new Set(a.map((p) => normalizeRepoRelativePath(p) ?? p));
  for (const raw of b) {
    const norm = normalizeRepoRelativePath(raw) ?? raw;
    if (setA.has(norm)) {
      return true;
    }
  }
  return false;
}

function resolveFromApprovedDecisions(
  question: WorkerQuestion,
  approvedDecisions: readonly ApprovedDecisionSnapshot[],
): DeterministicResolutionResult | null {
  const normQuestion = normalizeText(question.question);
  const matches: Array<{
    readonly decision: ApprovedDecisionSnapshot;
    readonly option: WorkerQuestionOption;
  }> = [];

  for (const prev of approvedDecisions) {
    const matchingOpt = question.options.find(
      (opt) =>
        opt.id === prev.chosen_option_id ||
        (prev.chosen_option_label !== undefined &&
          normalizeText(opt.label) === normalizeText(prev.chosen_option_label)),
    );
    if (matchingOpt === undefined) {
      continue;
    }
    const sameQuestion = normalizeText(prev.question_text) === normQuestion;
    const sharedPath = pathsOverlap(question.affected_paths, prev.affected_paths);
    if (sameQuestion || sharedPath) {
      matches.push({ decision: prev, option: matchingOpt });
    }
  }

  if (matches.length === 0) {
    return null;
  }

  const distinctOptionIds = new Set(matches.map((m) => m.option.id));
  if (distinctOptionIds.size > 1) {
    return {
      resolved: false,
      reason: 'CONFLICTING_RULES',
      detail: 'Multiple previously approved decisions conflict on the chosen option',
    };
  }

  const winner = matches[0]!;
  return {
    resolved: true,
    chosen_option_id: winner.option.id,
    chosen_option_label: winner.option.label,
    source: 'approved_decision',
    evidence_refs: [`decision:${winner.decision.decision_id}`],
    rationale: `Matched previously approved decision ${winner.decision.decision_id} (${winner.option.label})`,
  };
}

function resolveFromConstraints(
  question: WorkerQuestion,
  constraints: readonly PlanConstraint[],
): DeterministicResolutionResult | null {
  if (constraints.length === 0) {
    return null;
  }

  const byRank = [...constraints].sort(
    (a, b) => AUTHORITY_RANK[b.authority] - AUTHORITY_RANK[a.authority],
  );
  const tiers: Authority[] = ['policy', 'decision', 'convention', 'observation'];

  for (const tier of tiers) {
    const tierConstraints = byRank.filter((c) => c.authority === tier);
    if (tierConstraints.length === 0) continue;

    const supported = new Map<string, string[]>();
    const prohibited = new Map<string, string[]>();

    for (const c of tierConstraints) {
      const clauses = c.text
        .split(/(?:[.;,]|\b(?:and|but|instead\s+of|rather\s+than|mas|e\s+n[ãa]o)\b)/i)
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      const segments = clauses.length > 0 ? clauses : [c.text];

      for (const segment of segments) {
        const isNegated = NEGATION_REGEX.test(segment);
        for (const opt of question.options) {
          if (!optionMatchesText(opt, segment)) {
            continue;
          }
          const targetMap = isNegated ? prohibited : supported;
          const refs = targetMap.get(opt.id) ?? [];
          refs.push(`constraint:${c.id}`);
          targetMap.set(opt.id, refs);
        }
      }
    }

    // Direct positive match on exactly one option (and not prohibited at same tier)
    const positiveIds = Array.from(supported.keys()).filter((id) => !prohibited.has(id));
    if (positiveIds.length === 1) {
      const optId = positiveIds[0]!;
      const opt = question.options.find((o) => o.id === optId)!;
      return {
        resolved: true,
        chosen_option_id: opt.id,
        chosen_option_label: opt.label,
        source: 'plan_constraint',
        evidence_refs: supported.get(optId)!,
        rationale: `Selected option "${opt.label}" via PlanSpec [${tier}] constraint (${supported.get(optId)!.join(', ')})`,
      };
    }

    if (positiveIds.length > 1) {
      return {
        resolved: false,
        reason: 'CONFLICTING_RULES',
        detail: `Conflicting [${tier}] constraints match multiple options: ${positiveIds.join(', ')}`,
      };
    }

    // Elimination via negation: if all options except one are prohibited
    if (prohibited.size > 0) {
      const surviving = question.options.filter((opt) => !prohibited.has(opt.id));
      if (surviving.length === 1) {
        const opt = surviving[0]!;
        const refs = Array.from(new Set(Array.from(prohibited.values()).flat()));
        return {
          resolved: true,
          chosen_option_id: opt.id,
          chosen_option_label: opt.label,
          source: 'plan_constraint',
          evidence_refs: refs,
          rationale: `Eliminated prohibited alternative(s) via PlanSpec [${tier}] constraint (${refs.join(', ')})`,
        };
      }
    }
  }

  return null;
}

function resolveFromNonGoalsAndScope(
  question: WorkerQuestion,
  task: PlanTask,
): DeterministicResolutionResult | null {
  const eliminated = new Set<string>();
  const evidenceRefs: string[] = [];

  for (const opt of question.options) {
    if (optionMentionsForbiddenPath(opt, task.forbidden_paths)) {
      eliminated.add(opt.id);
      evidenceRefs.push('task:forbidden_paths');
      continue;
    }
    for (const nonGoal of task.non_goals) {
      if (optionMatchesText(opt, nonGoal)) {
        eliminated.add(opt.id);
        evidenceRefs.push('task:non_goals');
        break;
      }
    }
  }

  if (eliminated.size > 0) {
    const surviving = question.options.filter((opt) => !eliminated.has(opt.id));
    if (surviving.length === 1) {
      const winner = surviving[0]!;
      return {
        resolved: true,
        chosen_option_id: winner.id,
        chosen_option_label: winner.label,
        source: 'plan_non_goals',
        evidence_refs: Array.from(new Set(evidenceRefs)),
        rationale: `Eliminated out-of-scope option(s) via task non_goals/forbidden_paths; remaining valid option is "${winner.label}"`,
      };
    }
  }

  return null;
}

function resolveFromGateRuns(
  question: WorkerQuestion,
  recentGateRuns: readonly GateRunEvidenceSnapshot[],
): DeterministicResolutionResult | null {
  const failedGates = recentGateRuns.filter((g) => g.status === 'failed' || g.status === 'errored');
  if (failedGates.length === 0) {
    return null;
  }

  const matchedOptions = new Map<string, string[]>();
  for (const gate of failedGates) {
    for (const opt of question.options) {
      if (optionMatchesText(opt, gate.output_redacted)) {
        const refs = matchedOptions.get(opt.id) ?? [];
        refs.push(`gate_run:${gate.gate_run_id}`);
        matchedOptions.set(opt.id, refs);
      }
    }
  }

  if (matchedOptions.size === 1) {
    const [optId, refs] = Array.from(matchedOptions.entries())[0]!;
    const winner = question.options.find((o) => o.id === optId)!;
    return {
      resolved: true,
      chosen_option_id: winner.id,
      chosen_option_label: winner.label,
      source: 'gate_evidence',
      evidence_refs: Array.from(new Set(refs)),
      rationale: `Resolved via deterministic gate output (${refs.join(', ')}) matching "${winner.label}"`,
    };
  }

  return null;
}

/**
 * Deterministic Resolver — Stage A (ORCHESTRATOR_SPEC §6):
 * Zero LLM calls. Resolves Level 0–2 WorkerQuestions solely from objective persisted sources:
 * 1. Already-approved decisions on the same Plan / WorkItem
 * 2. PlanSpec.constraints[] ordered by authority (policy > decision > convention > observation)
 * 3. PlanTask.non_goals[] and forbidden_paths[]
 * 4. Recent deterministic gate_runs outputs
 * Never resolves Level 3 (always escalates to ApprovalChallenge / Telegram HITL).
 */
export function resolveDecisionDeterministically(
  input: ResolveDecisionInput,
): DeterministicResolutionResult {
  if (input.classification.level === 3) {
    return {
      resolved: false,
      reason: 'LEVEL_3_REQUIRES_HUMAN_APPROVAL',
      detail: `Level 3 decision cannot be auto-resolved (${input.classification.reasons.join('; ')})`,
    };
  }

  const fromApproved = resolveFromApprovedDecisions(input.question, input.approvedDecisions ?? []);
  if (fromApproved !== null) {
    return fromApproved;
  }

  const fromConstraints = resolveFromConstraints(input.question, input.plan.constraints);
  if (fromConstraints !== null) {
    return fromConstraints;
  }

  const fromNonGoals = resolveFromNonGoalsAndScope(input.question, input.task);
  if (fromNonGoals !== null) {
    return fromNonGoals;
  }

  const fromGates = resolveFromGateRuns(input.question, input.recentGateRuns ?? []);
  if (fromGates !== null) {
    return fromGates;
  }

  return {
    resolved: false,
    reason: 'NO_DETERMINISTIC_EVIDENCE',
    detail:
      'No unambiguous PlanSpec constraint, prior approved decision, or gate evidence resolves this question',
  };
}
