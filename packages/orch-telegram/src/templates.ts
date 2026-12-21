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
  return redactText(cleaned).redacted;
}

function truncateLine(line: string, maxLen: number): string {
  const single = line.replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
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

export function parseTelegramCallbackData(raw: string): ParsedTelegramCallback {
  if (Buffer.byteLength(raw, 'utf8') > MAX_TELEGRAM_CALLBACK_BYTES) {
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
  const headerPrefix = input.isSecurityCritical
    ? '[SEGURANÇA] Decisão obrigatória'
    : '[Orquestrador] Decisão necessária';
  const header = input.isResend === true ? `${headerPrefix} (reenvio)` : headerPrefix;

  const safeTitle = truncateLine(sanitizeForTelegramTemplate(input.taskTitle), 100);
  const safeQuestion = truncateLine(sanitizeForTelegramTemplate(input.question.question), 200);

  const rawContext =
    input.contextLines !== undefined && input.contextLines.length > 0
      ? [...input.contextLines]
      : [
          `Categoria informada: ${input.question.category}`,
          input.question.affected_paths.length > 0
            ? `Escopo afetado: ${input.question.affected_paths.slice(0, 3).join(', ')}`
            : 'Escopo afetado: escopo da tarefa atual',
          'Silêncio ou expiração equivale a DENY (tarefa permanece pausada).',
        ];

  // Strictly cap context to max 3 lines after sanitization
  const safeContextLines = rawContext
    .flatMap((line) => sanitizeForTelegramTemplate(line).split('\n'))
    .map((line) => truncateLine(line, 140))
    .filter((line) => line.length > 0)
    .slice(0, 3);

  const recommendedId = input.recommendedOptionId ?? input.question.options[0]?.id;

  const optionLines: string[] = [];
  const keyboardRows: TelegramInlineKeyboardButton[][] = [];

  for (let i = 0; i < input.question.options.length; i += 1) {
    const opt = input.question.options[i]!;
    const safeLabel = truncateLine(sanitizeForTelegramTemplate(opt.label), 60);
    const isRecommended = opt.id === recommendedId;
    const marker = isRecommended ? ' (Recomendada)' : '';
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

  keyboardRows.push([
    {
      text: 'Adiar',
      callback_data: encodeDeferCallbackData(input.decisionId),
    },
  ]);

  const textLines: string[] = [
    header,
    `Tarefa: ${input.planId}/${input.taskId} — ${safeTitle}`,
    `Risco: Nível ${input.riskLevel}`,
    `Pergunta: ${safeQuestion}`,
    'Contexto:',
    ...safeContextLines.map((l) => `- ${l}`),
    'Opções:',
    ...optionLines,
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
      'A tarefa permanece pausada em BLOCKED_ON_HUMAN.',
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
  readonly isResend?: boolean;
}

/**
 * Closed Telegram HITL template for out-of-band Plan Approval (`SEC-002`, `SEC-008`):
 * - Zero raw code, diffs, logs, or secrets (sanitized via `sanitizeForTelegramTemplate` + `@memorybox/redaction`)
 * - Binds approval visually to `plan_id` + `spec_hash` and cryptographically via `p:<challenge_id>:ok|no` (`<= 64B`)
 * - Explicit reminder that silence/expiration = DENY (`SEC-007`).
 */
export function renderPlanApprovalCard(input: RenderPlanApprovalCardInput): RenderedTelegramCard {
  const maxRisk =
    input.taskRisks !== undefined && input.taskRisks.length > 0
      ? Math.max(...input.taskRisks.map((r) => r.effective_risk_level))
      : 1;
  const headerBase =
    maxRisk >= 3 ? '[SEGURANÇA] Aprovação de Plano (Nível 3)' : '[Orquestrador] Aprovação de Plano';
  const header = input.isResend === true ? `${headerBase} (reenvio)` : headerBase;

  const safePlanId = truncateLine(sanitizeForTelegramTemplate(input.planId), 80);
  const shortHash = input.specHash.length > 23 ? `${input.specHash.slice(0, 23)}…` : input.specHash;
  const versionLabel =
    input.plan !== undefined && input.plan !== null ? ` (v${input.plan.version})` : '';

  const lines: string[] = [
    header,
    `Plano: ${safePlanId}${versionLabel}`,
    `Spec Hash: ${shortHash}`,
    `Risco máximo: Nível ${maxRisk}`,
  ];

  if (input.plan !== undefined && input.plan !== null) {
    lines.push(`Tarefas: ${input.plan.tasks.length}`);
    const riskByTask = new Map<string, number>();
    for (const r of input.taskRisks ?? []) {
      riskByTask.set(r.task_id, r.effective_risk_level);
    }
    for (const task of input.plan.tasks.slice(0, 5)) {
      const safeTitle = truncateLine(sanitizeForTelegramTemplate(task.title), 70);
      const lvl = riskByTask.get(task.id) ?? 1;
      lines.push(
        `- ${truncateLine(sanitizeForTelegramTemplate(task.id), 50)} [Nível ${lvl}]: ${safeTitle}`,
      );
    }
    if (input.plan.tasks.length > 5) {
      lines.push(`- (+${input.plan.tasks.length - 5} tarefa(s) adicionais)`);
    }
    const effects = Array.from(
      new Set([
        ...input.plan.authorized_effects,
        ...input.plan.tasks.flatMap((t) => t.authorized_effects),
      ]),
    );
    if (effects.length > 0) {
      lines.push(`Efeitos autorizados: ${truncateLine(effects.join(', '), 100)}`);
    }
  }

  lines.push(`Expira em: ${input.expiresAt}`);
  lines.push('Silêncio ou expiração equivale a DENY (plano não será executado).');

  return {
    text: redactText(lines.join('\n')).redacted,
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: 'Aprovar plano',
            callback_data: encodePlanApprovalCallbackData(input.challengeId, 'approve'),
          },
        ],
        [
          {
            text: 'Rejeitar plano',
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
  const shortHash = input.specHash.length > 23 ? `${input.specHash.slice(0, 23)}…` : input.specHash;

  const lines: string[] =
    input.status === 'APPROVED'
      ? [
          '[Orquestrador] Plano aprovado fora de banda',
          `Plano: ${safePlanId}`,
          `Spec Hash: ${shortHash}`,
          ...(input.taskCount !== undefined ? [`Tarefas enfileiradas: ${input.taskCount}`] : []),
        ]
      : [
          `[Orquestrador] Plano não aprovado (${input.status} = DENY)`,
          `Plano: ${safePlanId}`,
          `Spec Hash: ${shortHash}`,
          `Motivo: ${truncateLine(sanitizeForTelegramTemplate(input.cause ?? 'timeout_expired_deny'), 120)}`,
          'Nenhuma tarefa foi enfileirada ou executada.',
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
    readonly target_ref: string;
    readonly integrated_commit: string | null;
    readonly concerns: readonly string[];
    readonly repair_count: number;
  }[];
  readonly attention_tasks: readonly {
    readonly plan_id: string;
    readonly task_id: string;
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
  const scopeLabel = report.plan_id !== null ? report.plan_id : 'todos os planos';
  const fpLabel =
    report.summary.first_pass_provisional_rate !== null
      ? `${(report.summary.first_pass_provisional_rate * 100).toFixed(0)}% (${report.summary.first_pass_provisional_count}/${report.summary.outcomes_recorded})`
      : 'n/a';

  const lines: string[] = [
    `[Orquestrador] Digest Matinal (${truncateLine(sanitizeForTelegramTemplate(scopeLabel), 60)})`,
    `Resumo: ${report.summary.approved}/${report.summary.total_runs} aprovadas | pausadas=${report.summary.blocked_on_human} | falhas=${report.summary.failed_terminal} | quota=${report.summary.waiting_quota}`,
    `First-pass provisório: ${fpLabel}`,
    `Consumo: ${report.summary.total_input_tokens} in / ${report.summary.total_output_tokens} out | est=$${report.summary.total_cost_usd.toFixed(4)}`,
    `Decisões: abertas=${report.decisions.open}, aprovadas=${report.decisions.approved}, negadas=${report.decisions.denied}, expiradas=${report.decisions.expired}`,
    `Outbox: enviadas=${report.outbox.SENT}, pendentes=${report.outbox.PENDING}, retry=${report.outbox.FAILED_RETRYABLE}, falha=${report.outbox.FAILED_PERMANENT}`,
  ];

  if (report.approved_tasks.length > 0) {
    lines.push('Aprovadas:');
    for (const item of report.approved_tasks.slice(0, 12)) {
      const sha = item.integrated_commit !== null ? item.integrated_commit.slice(0, 8) : 'n/a';
      const safeRef = truncateLine(sanitizeForTelegramTemplate(item.target_ref), 80);
      const safeConcerns = item.concerns
        .map((c) => truncateLine(sanitizeForTelegramTemplate(c), 80))
        .filter((c) => c.length > 0);
      const concernTag =
        safeConcerns.length > 0 ? ` | CONCERNS: ${safeConcerns.slice(0, 2).join('; ')}` : '';
      lines.push(`- ${item.task_id}: ${safeRef} @ ${sha}${concernTag}`);
    }
  }

  if (report.attention_tasks.length > 0) {
    lines.push('Pausadas/Falhas:');
    for (const item of report.attention_tasks.slice(0, 10)) {
      const rawReason = item.blocked_reason ?? item.last_deny_cause ?? 'aguardando revisão';
      const safeReason = truncateLine(sanitizeForTelegramTemplate(rawReason), 100);
      lines.push(`- ${item.task_id} [${item.state}]: ${safeReason}`);
    }
  }

  return redactText(lines.join('\n')).redacted;
}
