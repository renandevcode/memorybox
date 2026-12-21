import type { WorkerQuestion } from '@memorybox/contracts';
import type { DecisionRecord, OrchestratorRepository } from '@memorybox/orch-persistence';
import { redactText } from '@memorybox/redaction';
import type { TelegramBotApiClient, TelegramUpdate } from './bot-api.js';
import {
  parseTelegramCallbackData,
  renderDecisionCard,
  renderDeniedOrExpiredMessage,
  renderMorningDigestMessage,
  renderResolvedDecisionMessage,
  renderRuleProposedConfirmation,
  type MorningDigestTelegramInput,
} from './templates.js';

export const DEFAULT_DAILY_CARD_LIMIT = 3;
export const DEFAULT_RESEND_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface TelegramHitlBotOptions {
  readonly repo: OrchestratorRepository;
  readonly api: TelegramBotApiClient;
  /** Strict numeric Telegram `from.id` allowlist (SEC-007). */
  readonly allowedUserId: number;
  /** Strict numeric private `chat.id` allowlist (SEC-007). */
  readonly allowedPrivateChatId: number;
  /** Daily card push cap (default 3/day; security-critical cards bypass the cap). */
  readonly dailyCardLimit?: number;
  /** Resend threshold for still-OPEN cards on boot (default 24h Telegram retention window). */
  readonly resendWindowMs?: number;
  readonly pollTimeoutSeconds?: number;
  readonly sourceId?: string;
  /** Injectable clock (ms since epoch) for deterministic testing. */
  readonly now?: () => number;
}

export interface CardDeliveryReport {
  readonly sentDecisionIds: readonly string[];
  readonly resentDecisionIds: readonly string[];
  readonly deferredByCapDecisionIds: readonly string[];
  readonly expiredDecisionIds: readonly string[];
}

export interface PollOnceReport {
  readonly receivedUpdates: number;
  readonly processedAuthorized: number;
  readonly ignoredUnauthorized: number;
  readonly ignoredDuplicates: number;
  readonly nextOffset: number;
  readonly expiredDecisionIds: readonly string[];
}

function resolveOptionFromToken(
  question: WorkerQuestion,
  optionToken: string,
): { readonly id: string; readonly label: string } | null {
  if (optionToken.startsWith('#')) {
    const idx = Number.parseInt(optionToken.slice(1), 10);
    if (Number.isInteger(idx) && idx >= 0 && idx < question.options.length) {
      const opt = question.options[idx]!;
      return { id: opt.id, label: opt.label };
    }
    return null;
  }
  const found = question.options.find((o) => o.id === optionToken);
  return found !== undefined ? { id: found.id, label: found.label } : null;
}

/**
 * Single-owner Telegram HITL Bot (`packages/orch-telegram`, `SEC-002`, `SEC-007`, `SEC-008`):
 * - Long polling (`getUpdates`), persisting updates in SQLite BEFORE advancing `offset`
 * - Strict allowlist on numeric `from.id` AND private `chat.id` (rejects groups & outsiders)
 * - Closed templates sanitized via `@memorybox/redaction` (zero raw code/logs)
 * - Atomic CAS in SQLite (`decisions` + `task_runs` + `events` + `outbox` in 1 transaction)
 * - Explicit timeout = `DENY` (`last_deny_cause` persisted; silence NEVER approves)
 * - Daily 3-card cap (security-critical cards bypass cap) + boot resend past Telegram's 24h window
 */
export class TelegramHitlBot {
  private readonly repo: OrchestratorRepository;
  private readonly api: TelegramBotApiClient;
  private readonly allowedUserId: number;
  private readonly allowedPrivateChatId: number;
  private readonly dailyCardLimit: number;
  private readonly resendWindowMs: number;
  private readonly pollTimeoutSeconds: number;
  private readonly sourceId: string;
  private readonly now: () => number;
  private polling = false;
  private pollLoopPromise: Promise<void> | null = null;

  constructor(options: TelegramHitlBotOptions) {
    this.repo = options.repo;
    this.api = options.api;
    this.allowedUserId = options.allowedUserId;
    this.allowedPrivateChatId = options.allowedPrivateChatId;
    this.dailyCardLimit = options.dailyCardLimit ?? DEFAULT_DAILY_CARD_LIMIT;
    this.resendWindowMs = options.resendWindowMs ?? DEFAULT_RESEND_WINDOW_MS;
    this.pollTimeoutSeconds = options.pollTimeoutSeconds ?? 25;
    this.sourceId = options.sourceId ?? 'orchestrator';
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * SEC-007 strict allowlist: requires matching numeric `from.id`, matching `chat.id`,
   * AND `chat.type === 'private'` (rejects group chats and third parties).
   */
  isAuthorized(fromId: number | null, chatId: number | null, chatType: string | null): boolean {
    return (
      fromId === this.allowedUserId &&
      chatId === this.allowedPrivateChatId &&
      chatType === 'private'
    );
  }

  /**
   * Sweeps all expired OPEN decisions into `EXPIRED` (= explicit `DENY` with `last_deny_cause`)
   * and clears inline buttons on Telegram so stale cards cannot be clicked.
   */
  async sweepExpiredDecisions(): Promise<readonly DecisionRecord[]> {
    const nowIso = new Date(this.now()).toISOString();
    const expired = this.repo.expireOpenDecisions(nowIso);

    for (const dec of expired) {
      if (dec.telegram_message_id !== null && dec.telegram_chat_id !== null) {
        const run = this.repo.getTaskRun(dec.run_id);
        const card = renderDeniedOrExpiredMessage({
          planId: run?.plan_id ?? 'unknown',
          taskId: run?.task_id ?? dec.run_id,
          cause: dec.last_deny_cause ?? 'timeout_expired_deny',
        });
        await this.api.editMessageText({
          chat_id: Number(dec.telegram_chat_id),
          message_id: dec.telegram_message_id,
          text: card.text,
          reply_markup: card.replyMarkup,
        });
      }
    }

    return expired;
  }

  private async deliverOpenCards(options: {
    readonly includeStaleResends: boolean;
  }): Promise<CardDeliveryReport> {
    const expired = await this.sweepExpiredDecisions();
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const utcDay = nowIso.slice(0, 10);

    const openDecisions = this.repo.listDecisions({ status: 'OPEN' });
    const sentDecisionIds: string[] = [];
    const resentDecisionIds: string[] = [];
    const deferredByCapDecisionIds: string[] = [];

    for (const dec of openDecisions) {
      if (Date.parse(dec.expires_at) <= nowMs) {
        continue;
      }

      const neverSent = dec.card_sent_at === null;
      const isStaleForResend =
        options.includeStaleResends &&
        dec.card_sent_at !== null &&
        nowMs - Date.parse(dec.card_sent_at) >= this.resendWindowMs;

      if (!neverSent && !isStaleForResend) {
        continue;
      }

      const sentToday = this.repo.countTelegramCardsSentOnDay(utcDay);
      const isSecurityBypass = dec.is_security_critical === 1;
      if (sentToday >= this.dailyCardLimit && !isSecurityBypass) {
        deferredByCapDecisionIds.push(dec.decision_id);
        continue;
      }

      const run = this.repo.getTaskRun(dec.run_id);
      const task = run !== null ? this.repo.getTask(run.plan_id, run.task_id) : null;
      const question = JSON.parse(dec.question_json) as WorkerQuestion;

      const rendered = renderDecisionCard({
        decisionId: dec.decision_id,
        planId: run?.plan_id ?? 'unknown',
        taskId: run?.task_id ?? dec.run_id,
        taskTitle: task?.title ?? run?.task_id ?? dec.run_id,
        riskLevel: dec.risk_level,
        isSecurityCritical: isSecurityBypass,
        question,
        isResend: isStaleForResend,
      });

      const sentMsg = await this.api.sendMessage({
        chat_id: this.allowedPrivateChatId,
        text: rendered.text,
        reply_markup: rendered.replyMarkup,
      });

      this.repo.recordTelegramCardSent({
        decisionId: dec.decision_id,
        chatId: String(this.allowedPrivateChatId),
        messageId: sentMsg.message_id,
        isSecurityBypass,
        sentAt: nowIso,
      });

      if (isStaleForResend) {
        resentDecisionIds.push(dec.decision_id);
      } else {
        sentDecisionIds.push(dec.decision_id);
      }
    }

    return {
      sentDecisionIds,
      resentDecisionIds,
      deferredByCapDecisionIds,
      expiredDecisionIds: expired.map((d) => d.decision_id),
    };
  }

  /**
   * Delivers newly opened decision cards respecting the daily cap (3/day; security bypasses).
   */
  async sendPendingDecisionCards(): Promise<CardDeliveryReport> {
    return this.deliverOpenCards({ includeStaleResends: false });
  }

  /**
   * Boot reconciliation: expires overdue decisions (= DENY) and resends OPEN cards older
   * than `resendWindowMs` (default 24h Telegram update retention window) while still unexpired.
   */
  async onBootResendStaleCards(): Promise<CardDeliveryReport> {
    return this.deliverOpenCards({ includeStaleResends: true });
  }

  private async handleAuthorizedCallback(update: TelegramUpdate, nowIso: string): Promise<void> {
    const cq = update.callback_query;
    if (cq === undefined || cq.data === undefined) {
      return;
    }

    const parsed = parseTelegramCallbackData(cq.data);
    if (parsed.kind === 'invalid') {
      await this.api.answerCallbackQuery({
        callback_query_id: cq.id,
        text: 'Callback inválido ignorado.',
      });
      return;
    }

    const humanMessageId = String(cq.message?.message_id ?? cq.id);
    const answeredBy = `telegram:${cq.from.id}`;

    if (parsed.kind === 'option') {
      const dec = this.repo.getDecision(parsed.decisionId);
      if (dec === null) {
        await this.api.answerCallbackQuery({
          callback_query_id: cq.id,
          text: 'Decisão não encontrada.',
        });
        return;
      }

      const question = JSON.parse(dec.question_json) as WorkerQuestion;
      const option = resolveOptionFromToken(question, parsed.optionToken);
      if (option === null) {
        await this.api.answerCallbackQuery({
          callback_query_id: cq.id,
          text: 'Opção inválida.',
        });
        return;
      }

      const cas = this.repo.resolveDecisionByHumanCas({
        decisionId: parsed.decisionId,
        chosenOptionId: option.id,
        chosenOptionLabel: option.label,
        answeredBy,
        humanMessageId,
        rawText: cq.data,
        sourceId: this.sourceId,
        nowIso,
      });

      if (!cas.applied) {
        if (cas.reason === 'expired') {
          await this.sweepExpiredDecisions();
        }
        await this.api.answerCallbackQuery({
          callback_query_id: cq.id,
          text:
            cas.reason === 'expired'
              ? 'Decisão expirada (DENY). Tarefa permanece pausada.'
              : 'Decisão já processada anteriormente.',
        });
        return;
      }

      const resolvedCard = renderResolvedDecisionMessage({
        decisionId: cas.decision.decision_id,
        planId: cas.run.plan_id,
        taskId: cas.run.task_id,
        chosenOptionLabel: option.label,
        showRuleProposalButton: true,
      });

      if (cq.message !== undefined) {
        await this.api.editMessageText({
          chat_id: cq.message.chat.id,
          message_id: cq.message.message_id,
          text: resolvedCard.text,
          reply_markup: resolvedCard.replyMarkup,
        });
      }

      await this.api.answerCallbackQuery({
        callback_query_id: cq.id,
        text: `Registrado: ${option.label}`,
      });
      return;
    }

    if (parsed.kind === 'defer') {
      const cas = this.repo.deferOrDenyDecisionByHumanCas({
        decisionId: parsed.decisionId,
        cause: 'human_deferred',
        answeredBy,
        humanMessageId,
        nowIso,
      });

      if (!cas.applied) {
        await this.api.answerCallbackQuery({
          callback_query_id: cq.id,
          text:
            cas.reason === 'expired'
              ? 'Decisão já expirada (DENY).'
              : 'Decisão já processada anteriormente.',
        });
        return;
      }

      if (cq.message !== undefined) {
        const deniedCard = renderDeniedOrExpiredMessage({
          planId: cas.run.plan_id,
          taskId: cas.run.task_id,
          cause: 'Adiada pelo usuário (DENY explícito)',
        });
        await this.api.editMessageText({
          chat_id: cq.message.chat.id,
          message_id: cq.message.message_id,
          text: deniedCard.text,
          reply_markup: deniedCard.replyMarkup,
        });
      }

      await this.api.answerCallbackQuery({
        callback_query_id: cq.id,
        text: 'Tarefa mantida pausada (Adiar = DENY).',
      });
      return;
    }

    // kind === 'propose_rule' ("Vale sempre?")
    const dec = this.repo.getDecision(parsed.decisionId);
    if (dec === null || dec.chosen_option_id === null) {
      await this.api.answerCallbackQuery({
        callback_query_id: cq.id,
        text: 'Decisão não elegível para proposta de regra.',
      });
      return;
    }

    const question = JSON.parse(dec.question_json) as WorkerQuestion;
    const chosenOpt = question.options.find((o) => o.id === dec.chosen_option_id);
    const chosenLabel = chosenOpt?.label ?? dec.chosen_option_id;
    const run = this.repo.getTaskRun(dec.run_id);

    const prop = this.repo.proposeRuleFromDecisionCas({
      decisionId: dec.decision_id,
      title: `Regra proposta: ${chosenLabel}`,
      bodyMd: redactText(
        `Pergunta: ${question.question}\nDecisão aprovada: ${chosenLabel} (${dec.chosen_option_id})\nOrigem: Telegram HITL (${dec.decision_id})`,
      ).redacted,
      relatedPaths: question.affected_paths,
      humanMessageId,
      sourceId: this.sourceId,
      nowIso,
    });

    if (!prop.applied) {
      await this.api.answerCallbackQuery({
        callback_query_id: cq.id,
        text: 'Proposta de regra já registrada anteriormente.',
      });
      return;
    }

    if (cq.message !== undefined) {
      const confirmed = renderRuleProposedConfirmation({
        planId: run?.plan_id ?? 'unknown',
        taskId: run?.task_id ?? dec.run_id,
        chosenOptionLabel: chosenLabel,
      });
      await this.api.editMessageText({
        chat_id: cq.message.chat.id,
        message_id: cq.message.message_id,
        text: confirmed.text,
        reply_markup: confirmed.replyMarkup,
      });
    }

    await this.api.answerCallbackQuery({
      callback_query_id: cq.id,
      text: 'Proposta enviada para quarentena (proposed).',
    });
  }

  /**
   * Executes one deterministic long-poll cycle:
   * 1. Sweeps expired decisions (= DENY).
   * 2. Calls `getUpdates` from persisted SQLite `poll_offset`.
   * 3. For each update, persists update + advances `poll_offset` in SQLite BEFORE handling.
   * 4. Rejects unauthorized `from.id` / non-private `chat.id` with zero state mutation.
   */
  async pollOnce(): Promise<PollOnceReport> {
    const expired = await this.sweepExpiredDecisions();
    const currentOffset = this.repo.getTelegramPollOffset();

    const updates = await this.api.getUpdates({
      offset: currentOffset > 0 ? currentOffset : undefined,
      timeout: this.pollTimeoutSeconds,
      allowed_updates: ['callback_query', 'message'],
    });

    let processedAuthorized = 0;
    let ignoredUnauthorized = 0;
    let ignoredDuplicates = 0;
    let nextOffset = currentOffset;

    for (const update of updates) {
      const nowIso = new Date(this.now()).toISOString();
      const cq = update.callback_query;
      const msg = update.message;

      const kind: 'callback_query' | 'message' | 'ignored' =
        cq !== undefined ? 'callback_query' : msg !== undefined ? 'message' : 'ignored';
      const fromId = cq?.from.id ?? msg?.from?.id ?? null;
      const chatId = cq?.message?.chat.id ?? msg?.chat.id ?? null;
      const chatType = cq?.message?.chat.type ?? msg?.chat.type ?? null;
      const authorized = this.isAuthorized(fromId, chatId, chatType);
      const rawSummary = cq?.data ?? msg?.text ?? kind;

      // Persist received update BEFORE advancing offset (crash-safe durability)
      const persisted = this.repo.recordTelegramUpdateAndAdvanceOffset({
        updateId: update.update_id,
        fromId,
        chatId,
        chatType,
        kind,
        authorized,
        payloadRedacted: redactText(rawSummary).redacted.slice(0, 500),
        nowIso,
      });
      nextOffset = persisted.nextOffset;

      if (persisted.alreadyProcessed) {
        ignoredDuplicates += 1;
        continue;
      }

      if (!authorized) {
        ignoredUnauthorized += 1;
        continue;
      }

      processedAuthorized += 1;
      if (kind === 'callback_query') {
        await this.handleAuthorizedCallback(update, nowIso);
      }
    }

    return {
      receivedUpdates: updates.length,
      processedAuthorized,
      ignoredUnauthorized,
      ignoredDuplicates,
      nextOffset,
      expiredDecisionIds: expired.map((d) => d.decision_id),
    };
  }

  /**
   * Sends the sanitized closed-template Morning Digest (`SEC-008`) to the allowed private chat.
   */
  async sendMorningDigest(
    report: MorningDigestTelegramInput,
  ): Promise<{ readonly messageId: number; readonly text: string }> {
    const text = renderMorningDigestMessage(report);
    const sent = await this.api.sendMessage({
      chat_id: this.allowedPrivateChatId,
      text,
    });
    return {
      messageId: sent.message_id,
      text,
    };
  }

  startPolling(options?: { readonly onError?: (error: unknown) => void }): void {
    if (this.polling) return;
    this.polling = true;
    this.pollLoopPromise = (async () => {
      await this.onBootResendStaleCards();
      while (this.polling) {
        try {
          await this.sendPendingDecisionCards();
          await this.pollOnce();
        } catch (err) {
          options?.onError?.(err);
        }
      }
    })();
  }

  async stopPolling(): Promise<void> {
    this.polling = false;
    if (this.pollLoopPromise !== null) {
      await this.pollLoopPromise;
      this.pollLoopPromise = null;
    }
  }
}
