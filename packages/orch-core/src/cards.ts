import type {
  AcceptanceCheck,
  AuthorizedEffect,
  PlanConstraint,
  RiskLevel,
} from '@memorybox/contracts';
import { redactText } from '@memorybox/redaction';
import {
  DEFAULT_GATE_CATALOG,
  validateAcceptanceCheckAgainstCatalog,
  type GateCatalog,
} from './gate-catalog.js';
import { normalizeRepoRelativePath, pathPatternsOverlap } from './path-scope.js';
import type { PlanDraftTaskInput } from './plan-draft.js';
import type { TaskRunState } from './state-machine.js';

export const CARD_STATUSES = [
  'todo',
  'running',
  'verifying',
  'done',
  'waiting',
  'blocked',
] as const;
export type CardStatus = (typeof CARD_STATUSES)[number];

export const MAX_HANDOFF_NOTE_LINES = 10;
export const MAX_ANTICIPATED_QUESTIONS = 3;
export const MAX_MEMORY_CANDIDATES_PER_PLAN = 3;
export const DEFAULT_EXECUTION_PARALLELISM = 1;
export const MAX_OPT_IN_PARALLELISM = 2;
export const ANTICIPATED_QUESTION_CONSTRAINT_PREFIX = 'anticipated-q-';

export interface CardBudgetInput {
  readonly max_minutes?: number;
  readonly max_attempts?: number;
}

export interface CardDefinitionInput {
  readonly card_number?: number;
  readonly id?: string;
  readonly title: string;
  readonly goal: string;
  readonly done_when?: readonly AcceptanceCheck[];
  readonly depends_on?: readonly (string | number)[];
  readonly touches_paths: readonly string[];
  readonly out_of_scope?: string | readonly string[];
  readonly forbidden_paths?: readonly string[];
  readonly authorized_effects?: readonly AuthorizedEffect[];
  readonly risk_override?: RiskLevel;
  readonly budget?: CardBudgetInput;
  readonly max_idle_minutes?: number;
  readonly max_model_calls?: number;
}

export interface NormalizedCardDefinition {
  readonly card_number: number;
  readonly id: string;
  readonly title: string;
  readonly goal: string;
  readonly done_when: readonly AcceptanceCheck[];
  readonly depends_on: readonly string[];
  readonly depends_on_numbers: readonly number[];
  readonly touches_paths: readonly string[];
  readonly forbidden_paths: readonly string[];
  readonly out_of_scope: string;
  readonly non_goals: readonly string[];
  readonly authorized_effects: readonly AuthorizedEffect[];
  readonly risk_override?: RiskLevel;
  readonly max_minutes: number;
  readonly max_attempts: number;
  readonly max_idle_minutes: number;
  readonly max_model_calls: number;
}

export interface AnticipatedQuestionInput {
  readonly question: string;
  readonly suggested_default: string;
  readonly answer?: string;
}

export interface NormalizedAnticipatedQuestion {
  readonly question_index: number;
  readonly question: string;
  readonly suggested_default: string;
  readonly chosen_answer: string;
}

export interface CardValidationIssue {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

export interface CardValidationResult {
  readonly valid: boolean;
  readonly cards: readonly NormalizedCardDefinition[];
  readonly topological_order: readonly string[];
  readonly errors: readonly CardValidationIssue[];
}

export interface AnticipatedQuestionsValidationResult {
  readonly valid: boolean;
  readonly questions: readonly NormalizedAnticipatedQuestion[];
  readonly errors: readonly CardValidationIssue[];
}

export interface CardBoardRow {
  readonly card_number: number;
  readonly task_id: string;
  readonly title: string;
  readonly status: CardStatus;
  readonly depends_on: readonly string[];
  readonly commit_sha?: string | null;
  readonly branch_name?: string | null;
  readonly blocked_reason?: string | null;
}

export interface HandoffMemoryCandidate {
  readonly title: string;
  readonly body_md: string;
  readonly related_paths: readonly string[];
  readonly card_numbers: readonly number[];
}

export interface IndependentCardGroup {
  readonly group_index: number;
  readonly branch_name: string;
  readonly card_numbers: readonly number[];
  readonly task_ids: readonly string[];
}

export type PrGroupingMode = 'single' | 'independent_components';

function parseOutOfScope(value: string | readonly string[] | undefined): {
  readonly text: string;
  readonly list: readonly string[];
} {
  if (value === undefined) {
    return { text: '', list: [] };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return { text: '', list: [] };
    }
    const items = trimmed
      .split(/\r?\n|;/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    return { text: trimmed, list: items };
  }
  const items = value.map((item) => item.trim()).filter((item) => item.length > 0);
  return { text: items.join('; '), list: items };
}

function resolveCardDependencyRef(
  dep: string | number,
  byId: ReadonlyMap<string, NormalizedCardDefinition>,
  byNumber: ReadonlyMap<number, NormalizedCardDefinition>,
): NormalizedCardDefinition | null {
  if (typeof dep === 'number') {
    return byNumber.get(dep) ?? null;
  }
  const trimmed = dep.trim();
  if (trimmed.length === 0) return null;
  const direct = byId.get(trimmed);
  if (direct !== undefined) return direct;

  const hashMatch = /^#?(\d+)$/.exec(trimmed);
  if (hashMatch?.[1] !== undefined) {
    return byNumber.get(Number(hashMatch[1])) ?? null;
  }
  const cardPrefixMatch = /^card[-_#]?(\d+)$/i.exec(trimmed);
  if (cardPrefixMatch?.[1] !== undefined) {
    return byNumber.get(Number(cardPrefixMatch[1])) ?? null;
  }
  return null;
}

/**
 * Deterministic validation for sequential plan cards (`#1..#N`):
 * - Every card MUST define at least one required executable `done_when` check against the closed `GateCatalog`.
 * - `depends_on` MUST form a cycle-free DAG with no unknown or self-referential dependencies.
 * - `touches_paths` MUST be non-empty, repository-relative, and non-overlapping with `forbidden_paths`.
 */
export function validateCardDefinitions(
  rawCards: readonly CardDefinitionInput[],
  options?: { readonly catalog?: GateCatalog },
): CardValidationResult {
  const catalog = options?.catalog ?? DEFAULT_GATE_CATALOG;
  const errors: CardValidationIssue[] = [];

  if (rawCards.length === 0) {
    return {
      valid: false,
      cards: [],
      topological_order: [],
      errors: [
        {
          code: 'EMPTY_CARDS',
          path: 'cards',
          message: 'A plan must define at least one sequential card (#1..#N).',
        },
      ],
    };
  }

  const seenNumbers = new Set<number>();
  const seenIds = new Set<string>();
  const preliminary: NormalizedCardDefinition[] = [];

  for (let i = 0; i < rawCards.length; i += 1) {
    const raw = rawCards[i]!;
    const cardNumber = raw.card_number ?? i + 1;
    const cardPath = `cards[${i}] (#${cardNumber})`;

    if (!Number.isInteger(cardNumber) || cardNumber < 1) {
      errors.push({
        code: 'INVALID_CARD_NUMBER',
        path: `${cardPath}.card_number`,
        message: `card_number must be a positive integer (got ${String(cardNumber)}).`,
      });
    } else if (seenNumbers.has(cardNumber)) {
      errors.push({
        code: 'DUPLICATE_CARD_NUMBER',
        path: `${cardPath}.card_number`,
        message: `Duplicate card_number #${cardNumber}.`,
      });
    } else {
      seenNumbers.add(cardNumber);
    }

    const id =
      raw.id !== undefined && raw.id.trim().length > 0 ? raw.id.trim() : `card-${cardNumber}`;
    if (seenIds.has(id)) {
      errors.push({
        code: 'DUPLICATE_CARD_ID',
        path: `${cardPath}.id`,
        message: `Duplicate card id "${id}".`,
      });
    } else {
      seenIds.add(id);
    }

    const title = raw.title.trim();
    if (title.length === 0) {
      errors.push({
        code: 'EMPTY_CARD_TITLE',
        path: `${cardPath}.title`,
        message: `Card #${cardNumber} must have a non-empty title.`,
      });
    }

    const goal = raw.goal.trim();
    if (goal.length === 0) {
      errors.push({
        code: 'EMPTY_CARD_GOAL',
        path: `${cardPath}.goal`,
        message: `Card #${cardNumber} must have a non-empty goal.`,
      });
    }

    if (raw.touches_paths.length === 0) {
      errors.push({
        code: 'EMPTY_TOUCHES_PATHS',
        path: `${cardPath}.touches_paths`,
        message: `Card #${cardNumber} must declare at least one repository-relative touches_paths entry.`,
      });
    }
    for (let t = 0; t < raw.touches_paths.length; t += 1) {
      const tp = raw.touches_paths[t]!;
      if (normalizeRepoRelativePath(tp) === null) {
        errors.push({
          code: 'INVALID_TOUCHES_PATH',
          path: `${cardPath}.touches_paths[${t}]`,
          message: `Invalid touches_path "${tp}" (must be repository-relative, no ".." or ".git").`,
        });
      }
    }

    const forbiddenPaths = raw.forbidden_paths ?? [];
    for (let f = 0; f < forbiddenPaths.length; f += 1) {
      const fp = forbiddenPaths[f]!;
      if (normalizeRepoRelativePath(fp) === null) {
        errors.push({
          code: 'INVALID_FORBIDDEN_PATH',
          path: `${cardPath}.forbidden_paths[${f}]`,
          message: `Invalid forbidden_path "${fp}".`,
        });
      }
    }
    for (const tp of raw.touches_paths) {
      for (const fp of forbiddenPaths) {
        if (pathPatternsOverlap(tp, fp)) {
          errors.push({
            code: 'TOUCHES_FORBIDDEN_OVERLAP',
            path: `${cardPath}.touches_paths`,
            message: `touches_paths entry "${tp}" overlaps with forbidden_paths entry "${fp}".`,
          });
        }
      }
    }

    const doneWhen = raw.done_when ?? [];
    let requiredExecutableCount = 0;
    for (let d = 0; d < doneWhen.length; d += 1) {
      const check = doneWhen[d]!;
      const normalizedCheck: AcceptanceCheck = {
        ...check,
        required: check.required ?? true,
      };
      if (normalizedCheck.required) {
        requiredExecutableCount += 1;
      }
      const gateIssues = validateAcceptanceCheckAgainstCatalog(normalizedCheck, catalog);
      for (const gi of gateIssues) {
        errors.push({
          code: gi.code,
          path: `${cardPath}.done_when[${d}]`,
          message: gi.message,
        });
      }
    }
    if (doneWhen.length === 0 || requiredExecutableCount === 0) {
      errors.push({
        code: 'CARD_MISSING_VERIFIABLE_DONE_WHEN',
        path: `${cardPath}.done_when`,
        message: `Card #${cardNumber} ("${title || id}") must define at least one required executable done_when check.`,
      });
    }

    const maxMinutes = raw.budget?.max_minutes ?? 30;
    const maxAttempts = raw.budget?.max_attempts ?? 3;
    const maxIdleMinutes = raw.max_idle_minutes ?? Math.min(10, maxMinutes);
    const maxModelCalls = raw.max_model_calls ?? 12;

    if (!Number.isInteger(maxMinutes) || maxMinutes <= 0) {
      errors.push({
        code: 'INVALID_CARD_BUDGET',
        path: `${cardPath}.budget.max_minutes`,
        message: `budget.max_minutes must be a positive integer (got ${String(maxMinutes)}).`,
      });
    }
    if (!Number.isInteger(maxAttempts) || maxAttempts < 0) {
      errors.push({
        code: 'INVALID_CARD_BUDGET',
        path: `${cardPath}.budget.max_attempts`,
        message: `budget.max_attempts must be a non-negative integer (got ${String(maxAttempts)}).`,
      });
    }

    const outOfScope = parseOutOfScope(raw.out_of_scope);
    preliminary.push({
      card_number: cardNumber,
      id,
      title,
      goal,
      done_when: doneWhen.map((check) => ({ ...check, required: check.required ?? true })),
      depends_on: [],
      depends_on_numbers: [],
      touches_paths: [...raw.touches_paths],
      forbidden_paths: [...forbiddenPaths],
      out_of_scope: outOfScope.text,
      non_goals: outOfScope.list,
      authorized_effects: [...(raw.authorized_effects ?? [])],
      ...(raw.risk_override !== undefined ? { risk_override: raw.risk_override } : {}),
      max_minutes: maxMinutes,
      max_attempts: maxAttempts,
      max_idle_minutes: maxIdleMinutes,
      max_model_calls: maxModelCalls,
    });
  }

  const byId = new Map(preliminary.map((card) => [card.id, card]));
  const byNumber = new Map(preliminary.map((card) => [card.card_number, card]));
  const resolvedCards: NormalizedCardDefinition[] = [];

  for (let i = 0; i < preliminary.length; i += 1) {
    const baseCard = preliminary[i]!;
    const rawDeps = rawCards[i]?.depends_on ?? [];
    const cardPath = `cards[${i}] (#${baseCard.card_number})`;
    const resolvedDepIds: string[] = [];
    const resolvedDepNumbers: number[] = [];
    const seenDeps = new Set<string>();

    for (let j = 0; j < rawDeps.length; j += 1) {
      const depRef = rawDeps[j]!;
      const target = resolveCardDependencyRef(depRef, byId, byNumber);
      if (target === null) {
        errors.push({
          code: 'UNKNOWN_CARD_DEPENDENCY',
          path: `${cardPath}.depends_on[${j}]`,
          message: `Card #${baseCard.card_number} depends on unknown card "${String(depRef)}".`,
        });
        continue;
      }
      if (target.id === baseCard.id) {
        errors.push({
          code: 'CARD_DEPENDENCY_CYCLE',
          path: `${cardPath}.depends_on[${j}]`,
          message: `Card #${baseCard.card_number} ("${baseCard.id}") cannot depend on itself.`,
        });
        continue;
      }
      if (!seenDeps.has(target.id)) {
        seenDeps.add(target.id);
        resolvedDepIds.push(target.id);
        resolvedDepNumbers.push(target.card_number);
      }
    }

    resolvedCards.push({
      ...baseCard,
      depends_on: resolvedDepIds,
      depends_on_numbers: resolvedDepNumbers,
    });
  }

  // Cycle detection & topological ordering (3-color DFS)
  const resolvedMap = new Map(resolvedCards.map((card) => [card.id, card]));
  const color = new Map<string, number>();
  const stack: string[] = [];
  const topologicalOrder: string[] = [];

  function dfs(cardId: string): readonly string[] | null {
    color.set(cardId, 1);
    stack.push(cardId);
    const card = resolvedMap.get(cardId);
    if (card !== undefined) {
      for (const depId of card.depends_on) {
        const depColor = color.get(depId) ?? 0;
        if (depColor === 1) {
          const cycleStart = stack.indexOf(depId);
          return [...stack.slice(cycleStart), depId];
        }
        if (depColor === 0) {
          const found = dfs(depId);
          if (found !== null) return found;
        }
      }
    }
    stack.pop();
    color.set(cardId, 2);
    topologicalOrder.push(cardId);
    return null;
  }

  const orderedByNumber = [...resolvedCards].sort((a, b) => a.card_number - b.card_number);
  for (const card of orderedByNumber) {
    if ((color.get(card.id) ?? 0) === 0) {
      const cycle = dfs(card.id);
      if (cycle !== null) {
        errors.push({
          code: 'CARD_DEPENDENCY_CYCLE',
          path: 'cards',
          message: `Circular card dependency detected: ${cycle.join(' -> ')}`,
        });
        break;
      }
    }
  }

  return {
    valid: errors.length === 0,
    cards: orderedByNumber,
    topological_order: errors.length === 0 ? topologicalOrder : [],
    errors,
  };
}

/**
 * Validates up to 3 anticipated questions with suggested defaults approved together with the plan.
 */
export function validateAnticipatedQuestions(
  rawQuestions: readonly AnticipatedQuestionInput[] | undefined,
): AnticipatedQuestionsValidationResult {
  if (rawQuestions === undefined || rawQuestions.length === 0) {
    return { valid: true, questions: [], errors: [] };
  }

  const errors: CardValidationIssue[] = [];
  if (rawQuestions.length > MAX_ANTICIPATED_QUESTIONS) {
    errors.push({
      code: 'TOO_MANY_ANTICIPATED_QUESTIONS',
      path: 'anticipated_questions',
      message: `At most ${MAX_ANTICIPATED_QUESTIONS} anticipated questions may be bundled with plan approval (received ${rawQuestions.length}).`,
    });
  }

  const normalized: NormalizedAnticipatedQuestion[] = [];
  for (let i = 0; i < rawQuestions.length; i += 1) {
    const item = rawQuestions[i]!;
    const question = redactText(item.question.trim()).redacted;
    const suggestedDefault = redactText(item.suggested_default.trim()).redacted;
    const answer = item.answer !== undefined ? redactText(item.answer.trim()).redacted : '';

    if (question.length === 0) {
      errors.push({
        code: 'EMPTY_ANTICIPATED_QUESTION',
        path: `anticipated_questions[${i}].question`,
        message: `Anticipated question #${i + 1} must not be empty.`,
      });
    }
    if (suggestedDefault.length === 0) {
      errors.push({
        code: 'EMPTY_SUGGESTED_DEFAULT',
        path: `anticipated_questions[${i}].suggested_default`,
        message: `Anticipated question #${i + 1} must provide a non-empty suggested_default.`,
      });
    }
    normalized.push({
      question_index: i + 1,
      question,
      suggested_default: suggestedDefault,
      chosen_answer: answer.length > 0 ? answer : suggestedDefault,
    });
  }

  return {
    valid: errors.length === 0,
    questions: errors.length === 0 ? normalized : [],
    errors,
  };
}

export function buildAnticipatedQuestionConstraints(
  questions: readonly NormalizedAnticipatedQuestion[],
): readonly PlanConstraint[] {
  return questions.map((q) => ({
    id: `${ANTICIPATED_QUESTION_CONSTRAINT_PREFIX}${q.question_index}`,
    authority: 'decision',
    text: `Q${q.question_index}: ${q.question} | Default: ${q.suggested_default} | Approved: ${q.chosen_answer}`,
    source_ref: `plan_approval:anticipated_question:${q.question_index}`,
  }));
}

export function parseAnticipatedQuestionConstraints(
  constraints: readonly PlanConstraint[],
): readonly NormalizedAnticipatedQuestion[] {
  const results: NormalizedAnticipatedQuestion[] = [];
  for (const constraint of constraints) {
    if (!constraint.id.startsWith(ANTICIPATED_QUESTION_CONSTRAINT_PREFIX)) continue;
    const indexStr = constraint.id.slice(ANTICIPATED_QUESTION_CONSTRAINT_PREFIX.length);
    const questionIndex = Number(indexStr);
    if (
      !Number.isInteger(questionIndex) ||
      questionIndex < 1 ||
      questionIndex > MAX_ANTICIPATED_QUESTIONS
    ) {
      continue;
    }
    const match = /^Q\d+:\s*(.+?)\s*\|\s*Default:\s*(.+?)\s*\|\s*Approved:\s*(.+)$/.exec(
      constraint.text.trim(),
    );
    if (match?.[1] && match[2] && match[3]) {
      results.push({
        question_index: questionIndex,
        question: match[1].trim(),
        suggested_default: match[2].trim(),
        chosen_answer: match[3].trim(),
      });
    } else {
      results.push({
        question_index: questionIndex,
        question: constraint.text.trim(),
        suggested_default: constraint.text.trim(),
        chosen_answer: constraint.text.trim(),
      });
    }
  }
  return results.sort((a, b) => a.question_index - b.question_index);
}

export function convertCardsToPlanDraftTasks(
  cards: readonly NormalizedCardDefinition[],
): readonly PlanDraftTaskInput[] {
  return cards.map((card) => ({
    id: card.id,
    title: card.title,
    objective: card.goal,
    non_goals: [...card.non_goals],
    depends_on: [...card.depends_on],
    touches_paths: [...card.touches_paths],
    forbidden_paths: [...card.forbidden_paths],
    acceptance: card.done_when.map((check) => ({ ...check })),
    authorized_effects: [...card.authorized_effects],
    ...(card.risk_override !== undefined ? { risk_override: card.risk_override } : {}),
    max_repair_attempts: card.max_attempts,
    max_wall_minutes: card.max_minutes,
    max_idle_minutes: card.max_idle_minutes,
    max_model_calls: card.max_model_calls,
  }));
}

export function taskRunStateToCardStatus(state: TaskRunState): CardStatus {
  switch (state) {
    case 'QUEUED':
    case 'RETRY_QUEUED':
      return 'todo';
    case 'CLAIMED':
    case 'PREPARING':
    case 'EXECUTING':
    case 'RECOVERING':
      return 'running';
    case 'GATE_RUNNING':
    case 'REVIEWING':
    case 'INTEGRATING':
      return 'verifying';
    case 'APPROVED':
      return 'done';
    case 'WAITING_CAPACITY':
    case 'WAITING_QUOTA':
      return 'waiting';
    case 'BLOCKED_ON_DECISION':
    case 'BLOCKED_ON_HUMAN':
    case 'FAILED_TERMINAL':
    case 'CANCELLED':
      return 'blocked';
  }
}

/**
 * Sanitizes and enforces the strict `<= 10` lines cap on ephemeral inter-card handoff notes.
 */
export function normalizeHandoffNote(raw: string): string {
  const redacted = redactText(raw).redacted;
  const lines = redacted
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, MAX_HANDOFF_NOTE_LINES)
    .map((line) => (line.length > 240 ? `${line.slice(0, 237)}...` : line));
  return lines.join('\n');
}

export function buildCardHandoffNote(input: {
  readonly cardNumber: number;
  readonly title: string;
  readonly commitSha?: string | null;
  readonly changedPaths: readonly string[];
  readonly gateSummary?: string | null;
  readonly makerSummary?: string | null;
  readonly checkerSummary?: string | null;
}): string {
  const lines: string[] = [];
  const shortSha = input.commitSha ? ` (${input.commitSha.slice(0, 8)})` : '';
  lines.push(`Card #${input.cardNumber} concluído: ${input.title}${shortSha}`);

  const uniquePaths = Array.from(new Set(input.changedPaths)).sort();
  if (uniquePaths.length > 0) {
    const shown = uniquePaths.slice(0, 6).join(', ');
    const extra = uniquePaths.length > 6 ? ` (+${uniquePaths.length - 6})` : '';
    lines.push(`Arquivos alterados: ${shown}${extra}`);
  }

  if (input.gateSummary && input.gateSummary.trim().length > 0) {
    lines.push(`Gate verificado: ${input.gateSummary.trim().replace(/\s+/g, ' ')}`);
  }

  if (input.makerSummary && input.makerSummary.trim().length > 0) {
    const makerLines = input.makerSummary
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('{') && !l.startsWith('```'))
      .slice(0, 3);
    for (const ml of makerLines) {
      lines.push(`Nota: ${ml}`);
    }
  }

  if (input.checkerSummary && input.checkerSummary.trim().length > 0) {
    const compact = input.checkerSummary.trim().replace(/\s+/g, ' ');
    lines.push(`Revisão: ${compact}`);
  }

  return normalizeHandoffNote(lines.join('\n'));
}

/**
 * Distills at most 3 relevant memory candidates from ephemeral card handoff notes for
 * Memory Box human quarantine (`target_state: 'proposed'`, never auto-activated).
 */
export function extractHandoffMemoryCandidates(input: {
  readonly planId: string;
  readonly cards: readonly {
    readonly cardNumber: number;
    readonly title: string;
    readonly handoffNote: string | null;
    readonly touchesPaths: readonly string[];
  }[];
  readonly maxCandidates?: number;
}): readonly HandoffMemoryCandidate[] {
  const cap = Math.max(
    0,
    Math.min(input.maxCandidates ?? MAX_MEMORY_CANDIDATES_PER_PLAN, MAX_MEMORY_CANDIDATES_PER_PLAN),
  );
  if (cap === 0) return [];

  const candidates: HandoffMemoryCandidate[] = [];
  const seenKeys = new Set<string>();

  for (const card of input.cards) {
    if (candidates.length >= cap) break;
    if (card.handoffNote === null || card.handoffNote.trim().length === 0) continue;

    const normalized = normalizeHandoffNote(card.handoffNote);
    if (normalized.length === 0) continue;

    const dedupeKey = normalized.toLowerCase();
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    const safeTitle = redactText(`Descoberta do card #${card.cardNumber}: ${card.title}`)
      .redacted.replace(/\s+/g, ' ')
      .slice(0, 140);
    const bodyMd = redactText(
      [`Plano \`${input.planId}\` — Card #${card.cardNumber} (${card.title})`, '', normalized].join(
        '\n',
      ),
    ).redacted;

    candidates.push({
      title: safeTitle,
      body_md: bodyMd,
      related_paths: Array.from(new Set(card.touchesPaths)).slice(0, 20),
      card_numbers: [card.cardNumber],
    });
  }

  return candidates;
}

/**
 * Generates a read-only Markdown board projection (`[ ]` -> `[~]` -> `[x]`) from SQLite card state.
 * SQLite is the single source of truth; this board is never edited by AI or committed per card.
 */
export function renderCardsBoardMarkdown(input: {
  readonly planId: string;
  readonly planStatus: string;
  readonly branchName?: string | null;
  readonly prUrl?: string | null;
  readonly cards: readonly CardBoardRow[];
}): string {
  const sorted = [...input.cards].sort((a, b) => a.card_number - b.card_number);
  const doneCount = sorted.filter((c) => c.status === 'done').length;
  const lines: string[] = [
    '# Quadro do Plano (projeção somente leitura — não editar)',
    '',
    `- Plano: \`${input.planId}\``,
    `- Estado: \`${input.planStatus}\``,
    `- Progresso: ${doneCount}/${sorted.length} cards concluídos`,
  ];

  if (input.branchName) {
    lines.push(`- Branch local: \`${input.branchName}\``);
  }
  if (input.prUrl) {
    lines.push(`- PR: ${redactText(input.prUrl).redacted}`);
  }

  lines.push('', '## Cards');
  for (const card of sorted) {
    const marker =
      card.status === 'done'
        ? '[x]'
        : card.status === 'running' || card.status === 'verifying'
          ? '[~]'
          : card.status === 'blocked'
            ? '[!]'
            : '[ ]';
    const deps = card.depends_on.length > 0 ? ` (depende de: ${card.depends_on.join(', ')})` : '';
    const sha = card.commit_sha ? ` — \`${card.commit_sha.slice(0, 8)}\`` : '';
    const statusLabel =
      card.status === 'waiting'
        ? ' [aguardando cota]'
        : card.status === 'verifying'
          ? ' [verificando]'
          : card.status === 'blocked'
            ? ' [bloqueado]'
            : '';
    const blockedNote =
      card.status === 'blocked' && card.blocked_reason
        ? ` — ${redactText(card.blocked_reason).redacted.slice(0, 140)}`
        : '';
    lines.push(
      `- ${marker} #${card.card_number} ${redactText(card.title).redacted}${statusLabel}${deps}${sha}${blockedNote}`,
    );
  }

  return `${lines.join('\n')}\n`;
}

export function buildPlanBranchName(planId: string, groupIndex = 1): string {
  const safe = planId
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  const base = safe.length > 0 ? safe : 'plan';
  return groupIndex > 1 ? `orch/${base}-g${groupIndex}` : `orch/${base}`;
}

export function buildPlanBranchRef(branchName: string): string {
  if (!branchName.startsWith('orch/') || branchName.includes('..') || /\s/.test(branchName)) {
    throw new Error(
      `Refusing non-orchestrator branch name "${branchName}" (must start with "orch/")`,
    );
  }
  return `refs/heads/${branchName}`;
}

/**
 * Formats the short daemon commit message for an approved card:
 * `feat(#N): <título>` or `fix(#N): <título>`.
 */
export function formatCardCommitMessage(cardNumber: number, title: string): string {
  const cleanTitle = redactText(title)
    .redacted.replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const isFix = /^(?:fix|bug|hotfix|patch|corrig|corre[cç][aã]o)\b/i.test(cleanTitle);
  const prefix = isFix ? 'fix' : 'feat';
  const body = cleanTitle.length > 0 ? cleanTitle : `card ${cardNumber}`;
  const full = `${prefix}(#${cardNumber}): ${body}`;
  return full.length > 96 ? `${full.slice(0, 93)}...` : full;
}

/**
 * Partitions cards into publication branch groups:
 * - `'single'` (default): 1 branch `orch/<plan_id>` + 1 PR for the entire plan.
 * - `'independent_components'`: splits into multiple independent (never stacked) branches/PRs
 *   ONLY when components have zero `depends_on` edges AND zero overlapping `touches_paths`.
 */
export function partitionIndependentCardGroups(
  planId: string,
  cards: readonly {
    readonly card_number: number;
    readonly task_id: string;
    readonly depends_on: readonly string[];
    readonly touches_paths: readonly string[];
  }[],
  mode: PrGroupingMode = 'single',
): readonly IndependentCardGroup[] {
  const sorted = [...cards].sort((a, b) => a.card_number - b.card_number);
  if (sorted.length === 0) return [];

  if (mode === 'single' || sorted.length === 1) {
    return [
      {
        group_index: 1,
        branch_name: buildPlanBranchName(planId, 1),
        card_numbers: sorted.map((c) => c.card_number),
        task_ids: sorted.map((c) => c.task_id),
      },
    ];
  }

  // Build undirected adjacency across BOTH dependency edges and overlapping touches_paths
  const parent = new Map<string, string>(sorted.map((c) => [c.task_id, c.task_id]));
  const find = (x: string): string => {
    let curr = x;
    while (parent.get(curr) !== curr) {
      curr = parent.get(curr)!;
    }
    return curr;
  };
  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  for (const card of sorted) {
    for (const dep of card.depends_on) {
      if (parent.has(dep)) {
        union(card.task_id, dep);
      }
    }
  }

  for (let i = 0; i < sorted.length; i += 1) {
    for (let j = i + 1; j < sorted.length; j += 1) {
      const a = sorted[i]!;
      const b = sorted[j]!;
      let overlaps = false;
      for (const pa of a.touches_paths) {
        for (const pb of b.touches_paths) {
          if (pathPatternsOverlap(pa, pb)) {
            overlaps = true;
            break;
          }
        }
        if (overlaps) break;
      }
      if (overlaps) {
        union(a.task_id, b.task_id);
      }
    }
  }

  const buckets = new Map<string, (typeof sorted)[number][]>();
  for (const card of sorted) {
    const root = find(card.task_id);
    const bucket = buckets.get(root) ?? [];
    bucket.push(card);
    buckets.set(root, bucket);
  }

  const orderedBuckets = Array.from(buckets.values()).sort(
    (a, b) => a[0]!.card_number - b[0]!.card_number,
  );
  return orderedBuckets.map((bucket, idx) => ({
    group_index: idx + 1,
    branch_name: buildPlanBranchName(planId, idx + 1),
    card_numbers: bucket.map((c) => c.card_number),
    task_ids: bucket.map((c) => c.task_id),
  }));
}
