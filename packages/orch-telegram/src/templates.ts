import type { PlanSpec, RiskLevel, WorkerQuestion } from '@memorybox/contracts';
import type { TaskRiskAssessment } from '@memorybox/orch-core';
import { redactText } from '@memorybox/redaction';
import type { TelegramInlineKeyboardButton, TelegramInlineKeyboardMarkup } from './bot-api.js';

export const MAX_TELEGRAM_CALLBACK_BYTES = 64;
export const DEFER_OPTION_TOKEN = '__defer';

export type ParsedTelegramCallback =
  | { readonly kind: 'option'; readonly decisionId: string; readonly optionToken: string }
  | { readonly kind: 'defer'; readonly decisionId: string }
  | { readonly kind: 'propose_rule'; readonly decisionId: string }
  | { readonly kind: 'plan_approve'; readonly challengeId: string }
  | { readonly kind: 'plan_deny'; readonly challengeId: string }
  | { readonly kind: 'run_retry'; readonly runId: string }
  | { readonly kind: 'run_skip'; readonly runId: string }
  | { readonly kind: 'run_abort'; readonly runId: string }
  | { readonly kind: 'memory_approve'; readonly itemId: string }
  | { readonly kind: 'memory_reject'; readonly itemId: string }
  | { readonly kind: 'invalid'; readonly raw: string };

/**
 * Strips fenced code blocks, git diffs, stack traces, and raw code lines, then runs
 * `@memorybox/redaction` (`SEC-008`) so Telegram cards NEVER contain raw code, logs, or secrets.
 */
export function sanitizeForTelegramTemplate(raw: string): string {
  // 1. Remove fenced code blocks completely
  let cleaned = raw.replace(/```[\s\S]*?```/g, '[código omitido]');

  // 2. Remove raw diff lines, stack trace frames, and inline code blocks
  const filteredLines = cleaned
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) return false;
      if (/^(?:diff --git|index [0-9a-f]+\.\.[0-9a-f]+|@@\s.*@@|\+\+\+\s|---\s)/.test(trimmed)) {
        return false;
      }
      if (/^at\s+.+\(.+:\d+:\d+\)$/.test(trimmed) || /^at\s+file:\/\/.+:\d+:\d+$/.test(trimmed)) {
        return false;
      }
      if (
        /^(?:import|export|const|let|var|function|class|SELECT|INSERT|UPDATE|DELETE)\b.*[;{(]$/.test(
          trimmed,
        )
      ) {
        return false;
      }
      return true;
    })
    .map((line) => line.replace(/`[^`]+`/g, '[trecho omitido]').trim());

  cleaned = filteredLines.join('\n');
  cleaned = cleaned
    .replace(
      /\[(?:BLOCKED_ON_HUMAN|BLOCKED_ON_DECISION|FAILED_TERMINAL|ENVIRONMENT_ERROR(?::[A-Z0-9_]+)?|[A-Z_]{3,})\]/g,
      '',
    )
    .replace(
      /\b(?:BLOCKED_ON_HUMAN|BLOCKED_ON_DECISION|FAILED_TERMINAL|CLI_ERROR|INFRA_FAILURE|AUTH_ERROR|QUOTA_EXHAUSTED|ENVIRONMENT_ERROR)\b/g,
      '',
    )
    .replace(/\b(?:run|chl|att|exec|dec)_01[A-Z0-9]+\b/g, '')
    .replace(/\bsha256:[a-f0-9]{16,}\b/gi, '')
    .replace(/\b[a-f0-9]{40}\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return redactText(cleaned).redacted;
}

function truncateLine(line: string, maxLen: number): string {
  const single = line.replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function humanizeIdentifier(value: string): string {
  return humanizeName(sanitizeForTelegramTemplate(value).replace(/^(?:plan|run|task)[_-]/i, ''));
}

function humanizeName(value: string): string {
  const cleaned = value
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'Plano';
  return (cleaned[0]!.toLocaleUpperCase('pt-BR') + cleaned.slice(1)).replace(/\bcli\b/gi, 'CLI');
}

function formatTaskCount(count: number, participle: 'concluída' | 'pausada'): string {
  const noun = count === 1 ? 'tarefa' : 'tarefas';
  const adjective = count === 1 ? participle : `${participle}s`;
  return `${count} ${noun} ${adjective}`;
}

/**
 * Encodes `d:<decision_id>:<opt>` strictly within Telegram's 64-byte `callback_data` limit.
 * Falls back deterministically to `d:<decision_id>:#<optionIndex>` when `optionId` is too long.
 */
export function encodeDecisionCallbackData(
  decisionId: string,
  optionId: string,
  optionIndex: number,
): string {
  const direct = `d:${decisionId}:${optionId}`;
  if (Buffer.byteLength(direct, 'utf8') <= MAX_TELEGRAM_CALLBACK_BYTES) {
    return direct;
  }
  const compact = `d:${decisionId}:#${optionIndex}`;
  if (Buffer.byteLength(compact, 'utf8') <= MAX_TELEGRAM_CALLBACK_BYTES) {
    return compact;
  }
  throw new Error(
    `Cannot fit callback_data for decision "${decisionId}" within ${MAX_TELEGRAM_CALLBACK_BYTES} bytes`,
  );
}

export function encodeDeferCallbackData(decisionId: string): string {
  const data = `d:${decisionId}:${DEFER_OPTION_TOKEN}`;
  if (Buffer.byteLength(data, 'utf8') > MAX_TELEGRAM_CALLBACK_BYTES) {
    throw new Error(
      `Defer callback_data for "${decisionId}" exceeds ${MAX_TELEGRAM_CALLBACK_BYTES} bytes`,
    );
  }
  return data;
}

export function encodeRuleProposalCallbackData(decisionId: string): string {
  const data = `r:${decisionId}`;
  if (Buffer.byteLength(data, 'utf8') > MAX_TELEGRAM_CALLBACK_BYTES) {
    throw new Error(
      `Rule proposal callback_data for "${decisionId}" exceeds ${MAX_TELEGRAM_CALLBACK_BYTES} bytes`,
    );
  }
  return data;
}

export function encodePlanApprovalCallbackData(
  challengeId: string,
  action: 'approve' | 'deny',
): string {
  const suffix = action === 'approve' ? 'ok' : 'no';
  const data = `p:${challengeId}:${suffix}`;
  if (Buffer.byteLength(data, 'utf8') > MAX_TELEGRAM_CALLBACK_BYTES) {
    throw new Error(
      `Plan approval callback_data for "${challengeId}" exceeds ${MAX_TELEGRAM_CALLBACK_BYTES} bytes`,
    );
  }
  return data;
}

export function encodeRunActionCallbackData(
  runId: string,
  action: 'retry' | 'skip' | 'abort',
): string {
  const code = action === 'retry' ? 'r' : action === 'skip' ? 's' : 'x';
  const data = `a:${runId}:${code}`;
  if (Buffer.byteLength(data, 'utf8') > MAX_TELEGRAM_CALLBACK_BYTES) {
    throw new Error(
      `Run action callback_data for "${runId}" exceeds ${MAX_TELEGRAM_CALLBACK_BYTES} bytes`,
    );
  }
  return data;
}

export function encodeMemoryReviewCallbackData(
  itemId: string,
  action: 'approve' | 'reject',
): string {
  const code = action === 'approve' ? 'a' : 'r';
  const data = `mbq:${itemId}:${code}`;
  if (Buffer.byteLength(data, 'utf8') > MAX_TELEGRAM_CALLBACK_BYTES) {
    throw new Error(
      `Memory review callback_data for "${itemId}" exceeds ${MAX_TELEGRAM_CALLBACK_BYTES} bytes`,
    );
  }
  return data;
}

export function parseTelegramCallbackData(raw: string): ParsedTelegramCallback {
  if (Buffer.byteLength(raw, 'utf8') > MAX_TELEGRAM_CALLBACK_BYTES) {
    return { kind: 'invalid', raw };
  }

  if (raw.startsWith('mbq:')) {
    const parts = raw.split(':');
    if (parts.length !== 3) {
      return { kind: 'invalid', raw };
    }
    const itemId = parts[1]!;
    const action = parts[2]!;
    if (itemId.length === 0) {
      return { kind: 'invalid', raw };
    }
    if (action === 'a') return { kind: 'memory_approve', itemId };
    if (action === 'r') return { kind: 'memory_reject', itemId };
    return { kind: 'invalid', raw };
  }

  if (raw.startsWith('a:')) {
    const parts = raw.split(':');
    if (parts.length !== 3) {
      return { kind: 'invalid', raw };
    }
    const runId = parts[1]!;
    const action = parts[2]!;
    if (runId.length === 0) {
      return { kind: 'invalid', raw };
    }
    if (action === 'r') return { kind: 'run_retry', runId };
    if (action === 's') return { kind: 'run_skip', runId };
    if (action === 'x') return { kind: 'run_abort', runId };
    return { kind: 'invalid', raw };
  }

  if (raw.startsWith('p:')) {
    const parts = raw.split(':');
    if (parts.length !== 3) {
      return { kind: 'invalid', raw };
    }
    const challengeId = parts[1]!;
    const action = parts[2]!;
    if (challengeId.length === 0) {
      return { kind: 'invalid', raw };
    }
    if (action === 'ok') {
      return { kind: 'plan_approve', challengeId };
    }
    if (action === 'no') {
      return { kind: 'plan_deny', challengeId };
    }
    return { kind: 'invalid', raw };
  }

  if (raw.startsWith('r:')) {
    const decisionId = raw.slice(2);
    if (decisionId.length > 0 && !decisionId.includes(':')) {
      return { kind: 'propose_rule', decisionId };
    }
    return { kind: 'invalid', raw };
  }

  if (raw.startsWith('d:')) {
    const parts = raw.split(':');
    if (parts.length !== 3) {
      return { kind: 'invalid', raw };
    }
    const decisionId = parts[1]!;
    const optionToken = parts[2]!;
    if (decisionId.length === 0 || optionToken.length === 0) {
      return { kind: 'invalid', raw };
    }
    if (optionToken === DEFER_OPTION_TOKEN) {
      return { kind: 'defer', decisionId };
    }
    return { kind: 'option', decisionId, optionToken };
  }

  return { kind: 'invalid', raw };
}

export interface RenderDecisionCardInput {
  readonly decisionId: string;
  readonly planId: string;
  readonly taskId: string;
  readonly taskTitle: string;
  readonly projectTitle?: string;
  readonly riskLevel: RiskLevel;
  readonly isSecurityCritical: boolean;
  readonly question: WorkerQuestion;
  readonly contextLines?: readonly string[];
  readonly recommendedOptionId?: string;
  readonly isResend?: boolean;
}

export interface RenderedTelegramCard {
  readonly text: string;
  readonly replyMarkup: TelegramInlineKeyboardMarkup;
}

/**
 * Closed Telegram HITL template (`SEC-008` / `ORCHESTRATOR_SPEC §6`):
 * - Short question
 * - Max 3 context lines (zero raw code, zero raw logs, redacted via `@memorybox/redaction`)
 * - 2–3 options with recommended choice marked + "Adiar" button
 * - `callback_data <= 64` bytes guaranteed
 */
export function renderDecisionCard(input: RenderDecisionCardInput): RenderedTelegramCard {
  const safeTitle = truncateLine(sanitizeForTelegramTemplate(input.taskTitle), 100);
  const safeProject = input.projectTitle
    ? truncateLine(humanizeName(sanitizeForTelegramTemplate(input.projectTitle)), 70)
    : undefined;
  const safeQuestion = truncateLine(sanitizeForTelegramTemplate(input.question.question), 200);

  const recommendedId = input.recommendedOptionId ?? input.question.options[0]?.id;

  const optionLines: string[] = [];
  const keyboardRows: TelegramInlineKeyboardButton[][] = [];

  for (let i = 0; i < input.question.options.length; i += 1) {
    const opt = input.question.options[i]!;
    const safeLabel = truncateLine(sanitizeForTelegramTemplate(opt.label), 60);
    const isRecommended = opt.id === recommendedId;
    const marker = isRecommended ? ' (recomendada)' : '';
    const safeDesc =
      opt.description !== undefined
        ? ` — ${truncateLine(sanitizeForTelegramTemplate(opt.description), 80)}`
        : '';

    optionLines.push(`${i + 1}. ${safeLabel}${marker}${safeDesc}`);

    const cbData = encodeDecisionCallbackData(input.decisionId, opt.id, i);
    keyboardRows.push([
      {
        text: isRecommended ? `★ ${safeLabel}` : safeLabel,
        callback_data: cbData,
      },
    ]);
  }

  keyboardRows.push([{ text: 'Depois', callback_data: encodeDeferCallbackData(input.decisionId) }]);

  const textLines: string[] = [
    '🤔 Preciso da sua decisão',
    '',
    ...(safeProject ? [`${safeProject} · ${safeTitle}`] : [safeTitle]),
    safeQuestion,
    ...(optionLines.length > 0 ? ['', 'Opções:', ...optionLines] : []),
  ];

  const finalText = redactText(textLines.join('\n')).redacted;

  return {
    text: finalText,
    replyMarkup: {
      inline_keyboard: keyboardRows,
    },
  };
}

export function renderResolvedDecisionMessage(input: {
  readonly decisionId: string;
  readonly planId: string;
  readonly taskId: string;
  readonly chosenOptionLabel: string;
  readonly showRuleProposalButton?: boolean;
}): RenderedTelegramCard {
  const safeChoice = truncateLine(sanitizeForTelegramTemplate(input.chosenOptionLabel), 100);
  const text = redactText(
    [
      '[Orquestrador] Decisão registrada',
      `Tarefa: ${input.planId}/${input.taskId}`,
      `Escolha: ${safeChoice}`,
      'Escopo padrão: apenas este WorkItem (não reutilizável automaticamente).',
    ].join('\n'),
  ).redacted;

  const inlineKeyboard: TelegramInlineKeyboardButton[][] =
    input.showRuleProposalButton !== false
      ? [
          [
            {
              text: 'Vale sempre?',
              callback_data: encodeRuleProposalCallbackData(input.decisionId),
            },
          ],
        ]
      : [];

  return {
    text,
    replyMarkup: { inline_keyboard: inlineKeyboard },
  };
}

export function renderDeniedOrExpiredMessage(input: {
  readonly planId: string;
  readonly taskId: string;
  readonly cause: string;
}): RenderedTelegramCard {
  const safeCause = truncateLine(sanitizeForTelegramTemplate(input.cause), 120);
  const text = redactText(
    [
      '[Orquestrador] Decisão não aprovada (DENY)',
      `Tarefa: ${input.planId}/${input.taskId}`,
      `Motivo: ${safeCause}`,
      'A tarefa continua pausada até uma nova tentativa ser solicitada.',
    ].join('\n'),
  ).redacted;

  return {
    text,
    replyMarkup: { inline_keyboard: [] },
  };
}

export function renderRuleProposedConfirmation(input: {
  readonly planId: string;
  readonly taskId: string;
  readonly chosenOptionLabel: string;
}): RenderedTelegramCard {
  const safeChoice = truncateLine(sanitizeForTelegramTemplate(input.chosenOptionLabel), 100);
  const text = redactText(
    [
      '[Orquestrador] Proposta de regra enviada à quarentena',
      `Tarefa: ${input.planId}/${input.taskId}`,
      `Regra proposta: ${safeChoice}`,
      'Estado: proposed (aguardando revisão humana na Memory Box).',
    ].join('\n'),
  ).redacted;

  return {
    text,
    replyMarkup: { inline_keyboard: [] },
  };
}

export interface RenderPlanApprovalCardInput {
  readonly challengeId: string;
  readonly planId: string;
  readonly specHash: string;
  readonly expiresAt: string;
  readonly plan?: PlanSpec | null;
  readonly taskRisks?: readonly TaskRiskAssessment[];
  readonly providers?: readonly string[];
  readonly planTitle?: string;
  readonly isResend?: boolean;
}

/**
 * Closed Telegram HITL template for out-of-band Plan Approval (`SEC-002`, `SEC-008`):
 * - Zero raw code, diffs, logs, or secrets (sanitized via `sanitizeForTelegramTemplate` + `@memorybox/redaction`)
 * - Keeps the human message concise; callback data remains cryptographically bound to the challenge.
 * - Explicit reminder that silence/expiration = DENY (`SEC-007`).
 */
export function renderPlanApprovalCard(input: RenderPlanApprovalCardInput): RenderedTelegramCard {
  const safePlanTitle = truncateLine(
    sanitizeForTelegramTemplate(input.planTitle ?? humanizeIdentifier(input.planId)),
    100,
  );
  const taskCount = input.plan?.tasks.length ?? 0;
  const providerSummary = input.providers?.length
    ? input.providers.join(' + ')
    : 'seleção automática';
  const isSingleProviderMode = input.plan?.checker_mode === 'same_provider_clean_session';
  const singleProviderLabel = input.providers?.length
    ? input.providers.join(' / ')
    : 'provedor único';
  const lines = [
    '🚀 Novo plano pronto',
    '',
    safePlanTitle,
    `${taskCount} ${taskCount === 1 ? 'tarefa' : 'tarefas'} · ${providerSummary}`,
    ...(isSingleProviderMode
      ? [
          `⚠ Modo 1 provedor (${singleProviderLabel}): Checker em sessão limpa, sem provedor exógeno`,
        ]
      : []),
  ];

  return {
    text: redactText(lines.join('\n')).redacted,
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: '✅ Aprovar',
            callback_data: encodePlanApprovalCallbackData(input.challengeId, 'approve'),
          },
        ],
        [
          {
            text: '❌ Recusar',
            callback_data: encodePlanApprovalCallbackData(input.challengeId, 'deny'),
          },
        ],
      ],
    },
  };
}

export function renderPlanApprovalResolvedMessage(input: {
  readonly planId: string;
  readonly specHash: string;
  readonly status: 'APPROVED' | 'DENIED' | 'EXPIRED';
  readonly cause?: string;
  readonly taskCount?: number;
}): RenderedTelegramCard {
  const safePlanId = truncateLine(sanitizeForTelegramTemplate(input.planId), 80);
  const lines: string[] =
    input.status === 'APPROVED'
      ? [
          `Plano ${safePlanId} aprovado.`,
          ...(input.taskCount !== undefined
            ? [`${input.taskCount} tarefa(s) enfileirada(s).`]
            : []),
        ]
      : [
          `Plano ${safePlanId} não aprovado.`,
          `Motivo: ${truncateLine(sanitizeForTelegramTemplate(input.cause ?? 'timeout_expired_deny'), 120)}`,
          'Nenhuma tarefa foi iniciada.',
        ];

  return {
    text: redactText(lines.join('\n')).redacted,
    replyMarkup: { inline_keyboard: [] },
  };
}

export interface MorningDigestTelegramInput {
  readonly generated_at: string;
  readonly plan_id: string | null;
  readonly summary: {
    readonly total_runs: number;
    readonly approved: number;
    readonly blocked_on_human: number;
    readonly failed_terminal: number;
    readonly waiting_quota: number;
    readonly outcomes_recorded: number;
    readonly first_pass_provisional_count: number;
    readonly first_pass_provisional_rate: number | null;
    readonly total_input_tokens: number;
    readonly total_output_tokens: number;
    readonly total_cost_usd: number;
  };
  readonly approved_tasks: readonly {
    readonly plan_id: string;
    readonly task_id: string;
    readonly plan_title?: string;
    readonly task_title?: string;
    readonly target_ref: string;
    readonly integrated_commit: string | null;
    readonly concerns: readonly string[];
    readonly repair_count: number;
  }[];
  readonly attention_tasks: readonly {
    readonly plan_id: string;
    readonly task_id: string;
    readonly plan_title?: string;
    readonly task_title?: string;
    readonly state: string;
    readonly blocked_reason: string | null;
    readonly last_deny_cause: string | null;
  }[];
  readonly decisions: {
    readonly total: number;
    readonly open: number;
    readonly approved: number;
    readonly denied: number;
    readonly expired: number;
  };
  readonly outbox: {
    readonly PENDING: number;
    readonly SENT: number;
    readonly FAILED_RETRYABLE: number;
    readonly FAILED_PERMANENT: number;
  };
}

/**
 * Closed Telegram Morning Digest template (`SEC-008` / `ORCHESTRATOR_SPEC §6`):
 * Sanitizes every dynamic line via `sanitizeForTelegramTemplate` + `@memorybox/redaction`
 * (zero raw code, zero raw logs, zero secrets).
 */
export function renderMorningDigestMessage(report: MorningDigestTelegramInput): string {
  const lines: string[] = ['📋 Resumo do dia'];

  if (report.summary.approved > 0 || report.approved_tasks.length > 0) {
    lines.push(
      '',
      '✅ Concluídas',
      formatTaskCount(report.summary.approved || report.approved_tasks.length, 'concluída'),
    );
    for (const item of report.approved_tasks.slice(0, 12)) {
      const plan = truncateLine(humanizeIdentifier(item.plan_title ?? item.plan_id), 60);
      const task = truncateLine(
        sanitizeForTelegramTemplate(item.task_title ?? humanizeIdentifier(item.task_id)),
        80,
      );
      lines.push(`- ${plan} · ${task}`);
    }
    if (report.approved_tasks.length > 12) {
      lines.push(`- E mais ${report.approved_tasks.length - 12} tarefas`);
    }
  }

  if (report.attention_tasks.length > 0) {
    lines.push('', '⏸ Precisam de você');
    const grouped = new Map<string, { count: number; failed: boolean }>();
    for (const item of report.attention_tasks) {
      const rawReason = item.blocked_reason ?? item.last_deny_cause ?? 'aguardando revisão';
      const reason = translateAttentionReason(rawReason);
      const failed = item.state === 'FAILED_TERMINAL';
      const groupKey = `${failed ? 'failed' : 'paused'}:${reason}`;
      const group = grouped.get(groupKey) ?? { count: 0, failed };
      group.count += 1;
      grouped.set(groupKey, group);
    }
    for (const [key, group] of grouped) {
      const reason = key.slice(key.indexOf(':') + 1);
      const taskWord = group.count === 1 ? 'tarefa' : 'tarefas';
      const stateWord = group.failed
        ? group.count === 1
          ? 'falhou'
          : 'falharam'
        : group.count === 1
          ? 'pausada'
          : 'pausadas';
      lines.push(`- ${group.count} ${taskWord} ${stateWord}: ${reason}`);
    }
  }

  return redactText(lines.join('\n')).redacted;
}

function translateAttentionReason(raw: string): string {
  const value = raw.toLocaleLowerCase('en-US');
  if (/environment_error:enoent_binary|\benoent\b|command not found/.test(value)) {
    return 'ferramenta ausente no ambiente do daemon';
  }
  if (/environment_error:bwrap_sandbox_failure|sandbox_violation|bwrap/.test(value)) {
    return 'falha no isolamento (bwrap) do ambiente';
  }
  if (
    /environment_error:model_or_version_incompatible|unsupported model|model not found/.test(value)
  ) {
    return 'modelo ou versão da ferramenta incompatível';
  }
  if (/checker unavailable|revisor indisponível/.test(value)) {
    return 'revisor indisponível';
  }
  if (/repeated identical cli_error|repeated_cli_error/.test(value)) {
    return 'falha repetida na execução';
  }
  if (/cli_error/.test(value)) {
    return 'revisor indisponível';
  }
  if (/auth_error|authentication failure|unauthorized|\b401\b|login expirado/.test(value)) {
    return 'login expirado';
  }
  if (/quota_exhausted|quota exhausted|aguardando cota/.test(value)) {
    return 'aguardando cota';
  }
  if (/repair_budget|repair budget|model_budget|model call budget|budget exhausted/.test(value)) {
    return 'limite de tentativas atingido';
  }
  if (
    /loop|repeated_failure_fingerprint|identical_diff_loop|repeated_error_and_diff_loop/.test(value)
  ) {
    return 'mesma falha repetida nas tentativas';
  }
  if (/repository or worktree|repo_unavailable|worktree unavailable/.test(value)) {
    return 'repositório ou worktree indisponível';
  }
  if (/setup_script|unauthorized_setup_script|setup\/installation script/.test(value)) {
    return 'tentativa de alterar script protegido de instalação/setup';
  }
  if (/scope_guard|forbidden_path|out_of_scope|touches_paths|gate_config_modified/.test(value)) {
    return 'alteração fora do escopo permitido';
  }
  if (/sec-006|ineligible|exogenous/.test(value)) {
    return 'sem revisor independente disponível';
  }
  if (/rebase|diverged|conflict/.test(value)) {
    return 'conflito ao integrar alterações';
  }
  if (/stack_gate|no applicable required deterministic gate|gate/.test(value)) {
    return 'falha nas verificações automáticas';
  }
  if (/blocked_on_human|human approval|needs_decision/.test(value)) {
    return 'aguardando sua decisão';
  }
  return 'aguardando análise';
}

function extractSuggestedFixForTelegram(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const match = /\bConserto:\s*([^|\n]+)/i.exec(raw);
  if (!match?.[1]) return null;
  const cleaned = truncateLine(sanitizeForTelegramTemplate(match[1]), 160);
  return cleaned.length > 0 ? cleaned : null;
}

export interface RenderRunStatusNotificationInput {
  readonly state: 'APPROVED' | 'BLOCKED_ON_HUMAN' | 'FAILED_TERMINAL';
  readonly runId?: string;
  readonly planId: string;
  readonly taskId: string;
  readonly cardNumber?: number;
  readonly projectTitle?: string;
  readonly planTitle?: string;
  readonly taskTitle?: string;
  readonly blockedReason?: string | null;
  readonly lastDenyCause?: string | null;
  readonly branchName?: string | null;
  readonly prUrl?: string | null;
  readonly preservedCardsCount?: number;
  readonly completedCards?: readonly {
    readonly cardNumber: number;
    readonly title: string;
  }[];
  readonly memoryCandidates?: readonly string[];
  readonly planCompleted?: boolean;
}

/**
 * Closed Telegram notification template for immediate run transitions (`APPROVED`,
 * `BLOCKED_ON_HUMAN`, `FAILED_TERMINAL`) in natural Portuguese without internal codes or hashes
 * (`SEC-008`, zero voice/audio).
 */
export function renderRunStatusNotification(input: RenderRunStatusNotificationInput): string {
  const safeProject = input.projectTitle
    ? truncateLine(humanizeName(sanitizeForTelegramTemplate(input.projectTitle)), 70)
    : truncateLine(humanizeIdentifier(input.planTitle ?? input.planId), 70);
  const cardPrefix = input.cardNumber !== undefined ? `#${input.cardNumber} ` : '';
  const safeTask = truncateLine(
    `${cardPrefix}${sanitizeForTelegramTemplate(input.taskTitle ?? humanizeIdentifier(input.taskId))}`,
    100,
  );
  const subject = safeProject ? `${safeProject} · ${safeTask}` : safeTask;

  if (input.state === 'APPROVED') {
    if (input.planCompleted) {
      const lines: string[] = ['✅ Plano concluído', '', safeProject || subject];
      if (input.prUrl) {
        lines.push(`PR: ${redactText(input.prUrl).redacted}`);
      } else if (input.branchName) {
        lines.push(`Branch local: ${redactText(input.branchName).redacted}`);
      }
      if (input.completedCards && input.completedCards.length > 0) {
        lines.push('', 'Cards concluídos:');
        for (const card of input.completedCards.slice(0, 10)) {
          lines.push(
            `- #${card.cardNumber} ${truncateLine(sanitizeForTelegramTemplate(card.title), 80)}`,
          );
        }
      }
      if (input.memoryCandidates && input.memoryCandidates.length > 0) {
        lines.push('', 'Memórias sugeridas (em quarentena):');
        for (const candidate of input.memoryCandidates.slice(0, 3)) {
          lines.push(`- ${truncateLine(sanitizeForTelegramTemplate(candidate), 90)}`);
        }
      }
      return redactText(lines.join('\n')).redacted;
    }

    return redactText(
      [
        '✅ Tarefa concluída',
        '',
        subject,
        'As verificações automáticas e a revisão independente foram aprovadas.',
      ].join('\n'),
    ).redacted;
  }

  const rawReason = input.blockedReason ?? input.lastDenyCause ?? 'aguardando análise';
  const reason = translateAttentionReason(rawReason);
  const suggestedFix = extractSuggestedFixForTelegram(input.blockedReason);

  if (input.state === 'FAILED_TERMINAL') {
    return redactText(
      [
        '❌ Tarefa encerrada sem conclusão',
        '',
        subject,
        `Motivo: ${reason}`,
        ...(suggestedFix ? [`Sugestão: ${suggestedFix}`] : []),
      ].join('\n'),
    ).redacted;
  }

  let preservedLine: string | null = null;
  if (input.preservedCardsCount !== undefined && input.preservedCardsCount > 0) {
    const word = input.preservedCardsCount === 1 ? 'card pronto' : 'cards prontos';
    preservedLine = input.branchName
      ? `Preservado: ${input.preservedCardsCount} ${word} na branch local ${redactText(input.branchName).redacted}.`
      : `Preservado: ${input.preservedCardsCount} ${word} na branch local.`;
  } else if (input.branchName) {
    preservedLine = `Preservado: branch local ${redactText(input.branchName).redacted} intacta.`;
  }

  return redactText(
    [
      '⏸ Tarefa pausada',
      '',
      subject,
      `Motivo: ${reason}`,
      ...(preservedLine ? [preservedLine] : []),
      ...(suggestedFix ? [`Sugestão: ${suggestedFix}`] : []),
    ].join('\n'),
  ).redacted;
}

/**
 * Renders the immediate run status card with actionable buttons (`Tentar de novo`, `Pular card`,
 * `Abortar`) when `state === 'BLOCKED_ON_HUMAN'` and `runId` is present (`SEC-008`).
 */
export function renderRunStatusCard(input: RenderRunStatusNotificationInput): RenderedTelegramCard {
  const text = renderRunStatusNotification(input);
  if (input.state === 'BLOCKED_ON_HUMAN' && input.runId) {
    return {
      text,
      replyMarkup: {
        inline_keyboard: [
          [
            {
              text: '🔄 Tentar de novo',
              callback_data: encodeRunActionCallbackData(input.runId, 'retry'),
            },
            {
              text: '⏭ Pular card',
              callback_data: encodeRunActionCallbackData(input.runId, 'skip'),
            },
          ],
          [
            {
              text: '🛑 Abortar',
              callback_data: encodeRunActionCallbackData(input.runId, 'abort'),
            },
          ],
        ],
      },
    };
  }
  return {
    text,
    replyMarkup: { inline_keyboard: [] },
  };
}

export function renderRunActionResolvedMessage(input: {
  readonly action: 'retry' | 'skip' | 'abort';
  readonly projectTitle?: string;
  readonly taskTitle?: string;
  readonly cardNumber?: number;
  readonly affectedCount?: number;
  readonly originalReason?: string | null;
  readonly hasRunnableRemainingCards?: boolean;
  readonly blockedDependentCardNumbers?: readonly number[];
}): RenderedTelegramCard {
  const safeProject = input.projectTitle
    ? truncateLine(humanizeName(sanitizeForTelegramTemplate(input.projectTitle)), 70)
    : undefined;
  const cardPrefix = input.cardNumber !== undefined ? `#${input.cardNumber} ` : '';
  const safeTask = input.taskTitle
    ? truncateLine(`${cardPrefix}${sanitizeForTelegramTemplate(input.taskTitle)}`, 100)
    : undefined;
  const subject = [safeProject, safeTask].filter(Boolean).join(' · ');

  const cleanedOriginalReason =
    input.originalReason !== undefined &&
    input.originalReason !== null &&
    input.originalReason.trim().length > 0
      ? truncateLine(translateAttentionReason(input.originalReason), 140)
      : null;

  const blockedDeps = [...new Set(input.blockedDependentCardNumbers ?? [])].sort((a, b) => a - b);
  const depsList = blockedDeps.map((n) => `#${n}`).join(', ');

  let skipDetailLine: string;
  if (input.hasRunnableRemainingCards === false) {
    skipDetailLine =
      blockedDeps.length > 0
        ? `Plano travado: ${blockedDeps.length === 1 ? `o card dependente (${depsList}) ficou bloqueado` : `os cards dependentes (${depsList}) ficaram bloqueados`} e não há outros cards executáveis.`
        : 'Não há outros cards executáveis restantes neste plano.';
  } else if (input.hasRunnableRemainingCards === true) {
    skipDetailLine =
      blockedDeps.length > 0
        ? `Cards independentes continuam executando; ${blockedDeps.length === 1 ? `o card dependente (${depsList}) ficou bloqueado` : `os cards dependentes (${depsList}) ficaram bloqueados`}.`
        : 'Cards independentes continuam executando normalmente.';
  } else if (blockedDeps.length > 0) {
    skipDetailLine = `Plano travado: ${blockedDeps.length === 1 ? `o card dependente (${depsList}) ficou bloqueado` : `os cards dependentes (${depsList}) ficaram bloqueados`} e não há outros cards executáveis.`;
  } else {
    skipDetailLine = 'Cards independentes continuam executando normalmente.';
  }

  const statusLines =
    input.action === 'retry'
      ? [
          '🔄 Nova tentativa enfileirada',
          ...(subject ? ['', subject] : []),
          'O daemon vai retomar este card automaticamente.',
        ]
      : input.action === 'skip'
        ? ['⏭ Card pulado', ...(subject ? ['', subject] : []), skipDetailLine]
        : [
            '🛑 Plano abortado',
            ...(subject ? ['', subject] : []),
            'Nenhuma nova tarefa será iniciada. Commits já concluídos permanecem preservados na branch local.',
          ];

  const lines =
    cleanedOriginalReason !== null
      ? [`Motivo da pausa: ${cleanedOriginalReason}`, '', ...statusLines]
      : statusLines;

  return {
    text: redactText(lines.join('\n')).redacted,
    replyMarkup: { inline_keyboard: [] },
  };
}

export interface RenderMemoryReviewCardInput {
  readonly itemId: string;
  readonly lifecycle: 'proposed' | 'contested';
  readonly scope: string;
  readonly epistemicType: string;
  readonly origin: string;
  readonly title: string;
  readonly summary: string;
}

/**
 * Closed, redacted Telegram card for a quarantined Memory Box item (`proposed` or `contested`).
 * Uses compact callback prefixes `mbq:<item_id>:a` and `mbq:<item_id>:r` (`<= 64` bytes).
 */
export function renderMemoryReviewCard(input: RenderMemoryReviewCardInput): RenderedTelegramCard {
  const header =
    input.lifecycle === 'contested'
      ? '⚠️ Memória em conflito para revisão'
      : '🧠 Nova memória em quarentena';
  const safeScope = truncateLine(sanitizeForTelegramTemplate(input.scope), 30);
  const safeType = truncateLine(sanitizeForTelegramTemplate(input.epistemicType), 30);
  const safeOrigin = truncateLine(sanitizeForTelegramTemplate(input.origin), 40);
  const safeTitle = truncateLine(sanitizeForTelegramTemplate(input.title), 120) || 'Sem título';
  const safeSummary =
    truncateLine(sanitizeForTelegramTemplate(input.summary), 240) || 'Sem resumo disponível.';

  const lines = [
    header,
    '',
    `Título: ${safeTitle}`,
    `Resumo: ${safeSummary}`,
    `Escopo: ${safeScope} · Tipo: ${safeType} · Origem: ${safeOrigin}`,
  ];

  return {
    text: redactText(lines.join('\n')).redacted,
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: input.lifecycle === 'contested' ? '✅ Aprovar (resolver conflito)' : '✅ Aprovar',
            callback_data: encodeMemoryReviewCallbackData(input.itemId, 'approve'),
          },
          {
            text: '❌ Rejeitar',
            callback_data: encodeMemoryReviewCallbackData(input.itemId, 'reject'),
          },
        ],
      ],
    },
  };
}

export function renderMemoryReviewResolvedMessage(input: {
  readonly title?: string;
  readonly summary?: string;
  readonly outcome: 'approved' | 'rejected' | 'contested' | 'already_resolved' | 'error';
  readonly detail?: string;
}): RenderedTelegramCard {
  const safeTitle = input.title
    ? truncateLine(sanitizeForTelegramTemplate(input.title), 120)
    : undefined;
  const safeSummary = input.summary
    ? truncateLine(sanitizeForTelegramTemplate(input.summary), 200)
    : undefined;
  const safeDetail = input.detail
    ? truncateLine(sanitizeForTelegramTemplate(input.detail), 160)
    : undefined;

  const statusHeading =
    input.outcome === 'approved'
      ? '✅ Memória aprovada'
      : input.outcome === 'rejected'
        ? '❌ Memória rejeitada'
        : input.outcome === 'contested'
          ? '⚠️ Conflito detectado (mantida em contested)'
          : input.outcome === 'already_resolved'
            ? 'ℹ️ Memória já resolvida anteriormente'
            : '⚠️ Falha ao processar revisão da memória';

  const lines = [
    statusHeading,
    ...(safeTitle ? ['', `Título: ${safeTitle}`] : []),
    ...(safeSummary ? [`Resumo: ${safeSummary}`] : []),
    ...(safeDetail ? ['', safeDetail] : []),
  ];

  return {
    text: redactText(lines.join('\n')).redacted,
    replyMarkup: { inline_keyboard: [] },
  };
}
