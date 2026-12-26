import * as path from 'node:path';
import type { PlanSpec, WorkerQuestion } from '@memorybox/contracts';
import type { TaskRiskAssessment } from '@memorybox/orch-core';
import type {
  DecisionRecord,
  NotifiableRunState,
  OrchestratorRepository,
  PlanApprovalRecord,
  TaskRunRecord,
} from '@memorybox/orch-persistence';
import { redactText } from '@memorybox/redaction';
import type { TelegramBotApiClient, TelegramUpdate } from './bot-api.js';
import {
  parseTelegramCallbackData,
  renderDecisionCard,
  renderDeniedOrExpiredMessage,
  renderMemoryReviewCard,
  renderMemoryReviewResolvedMessage,
  renderMorningDigestMessage,
  renderPlanApprovalCard,
  renderPlanApprovalResolvedMessage,
  renderResolvedDecisionMessage,
  renderRuleProposedConfirmation,
  renderRunActionResolvedMessage,
  renderRunStatusCard,
  type MorningDigestTelegramInput,
} from './templates.js';

export const DEFAULT_DAILY_CARD_LIMIT = 3;
export const DEFAULT_RESEND_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface TelegramMemoryReviewItem {
  readonly id: string;
  readonly scope: 'project' | 'org';
  readonly epistemic_type: string;
  readonly lifecycle: 'proposed' | 'contested';
  readonly origin: string;
  readonly title: string;
  readonly summary: string;
}

export interface TelegramMemoryReviewActionResult {
  readonly status: 'approved' | 'rejected' | 'contested' | 'already_resolved' | 'error';
  readonly lifecycle?: string;
  readonly message: string;
}

export interface TelegramMemoryReviewPort {
  listPendingReview(options?: {
    readonly limit?: number;
  }): Promise<readonly TelegramMemoryReviewItem[]>;
  approveItem(input: {
    readonly id: string;
    readonly approvedBy: string;
    readonly humanMessageId: string;
    readonly note?: string;
    readonly resolveConflict?: boolean;
  }): Promise<TelegramMemoryReviewActionResult>;
  rejectItem(input: {
    readonly id: string;
    readonly approvedBy: string;
    readonly humanMessageId: string;
    readonly reason?: string;
  }): Promise<TelegramMemoryReviewActionResult>;
}

export interface MemoryReviewCardDeliveryReport {
  readonly sentItemIds: readonly string[];
  readonly skippedDuplicateItemIds: readonly string[];
  readonly deferredByCapItemIds: readonly string[];
}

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
  /** Optional hook invoked after Telegram skip/abort cancels runs (e.g. disposable worktree cleanup). */
  readonly onRunsCancelled?: (runs: readonly TaskRunRecord[]) => Promise<void> | void;
  /** Optional dedicated UDS client (`ORCH_REVIEW_TOKEN`) for Memory Box quarantine review cards. */
  readonly memoryReviewClient?: TelegramMemoryReviewPort;
  /** Injectable clock (ms since epoch) for deterministic testing. */
  readonly now?: () => number;
}

export interface CardDeliveryReport {
  readonly sentDecisionIds: readonly string[];
  readonly resentDecisionIds: readonly string[];
  readonly deferredByCapDecisionIds: readonly string[];
  readonly expiredDecisionIds: readonly string[];
}

export interface PlanApprovalCardDeliveryReport {
  readonly sentChallengeIds: readonly string[];
  readonly resentChallengeIds: readonly string[];
  readonly expiredChallengeIds: readonly string[];
}

export interface PollOnceReport {
  readonly receivedUpdates: number;
  readonly processedAuthorized: number;
  readonly ignoredUnauthorized: number;
  readonly ignoredDuplicates: number;
  readonly nextOffset: number;
  readonly expiredDecisionIds: readonly string[];
  readonly expiredPlanChallengeIds: readonly string[];
}

export type RunStatusNotificationResult =
  | {
      readonly sent: true;
      readonly runId: string;
      readonly state: NotifiableRunState;
      readonly dedupeKey: string;
      readonly messageId: number;
      readonly text: string;
    }
  | {
      readonly sent: false;
      readonly runId: string;
      readonly reason: 'not_found' | 'not_notifiable' | 'covered_by_decision_card' | 'duplicate';
      readonly dedupeKey?: string;
    };

export interface RunStatusNotificationDeliveryReport {
  readonly sentRunIds: readonly string[];
  readonly skippedRunIds: readonly string[];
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
  private readonly onRunsCancelled?: (runs: readonly TaskRunRecord[]) => Promise<void> | void;
  private readonly memoryReviewClient?: TelegramMemoryReviewPort;
  private readonly now: () => number;
  private polling = false;
  private pollLoopPromise: Promise<void> | null = null;
  private readonly inFlightRunNotifications = new Set<string>();

  constructor(options: TelegramHitlBotOptions) {
    this.repo = options.repo;
    this.api = options.api;
    this.allowedUserId = options.allowedUserId;
    this.allowedPrivateChatId = options.allowedPrivateChatId;
    this.dailyCardLimit = options.dailyCardLimit ?? DEFAULT_DAILY_CARD_LIMIT;
    this.resendWindowMs = options.resendWindowMs ?? DEFAULT_RESEND_WINDOW_MS;
    this.pollTimeoutSeconds = options.pollTimeoutSeconds ?? 25;
    this.sourceId = options.sourceId ?? 'orchestrator';
    this.onRunsCancelled = options.onRunsCancelled;
    this.memoryReviewClient = options.memoryReviewClient;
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

  /**
   * Sweeps all expired OPEN plan approval challenges into `EXPIRED` (= explicit `DENY`, SEC-007)
   * and clears inline buttons on Telegram so expired plan cards cannot be approved.
   */
  async sweepExpiredPlanApprovals(): Promise<readonly PlanApprovalRecord[]> {
    const nowIso = new Date(this.now()).toISOString();
    const expired = this.repo.expireOpenPlanApprovals(nowIso);

    for (const approval of expired) {
      if (approval.telegram_message_id !== null && approval.telegram_chat_id !== null) {
        const card = renderPlanApprovalResolvedMessage({
          planId: approval.plan_id,
          specHash: approval.spec_hash,
          status: 'EXPIRED',
          cause: approval.last_deny_cause ?? 'timeout_expired_deny',
        });
        await this.api.editMessageText({
          chat_id: Number(approval.telegram_chat_id),
          message_id: approval.telegram_message_id,
          text: card.text,
          reply_markup: card.replyMarkup,
        });
      }
    }

    return expired;
  }

  private async deliverOpenPlanApprovalCards(options: {
    readonly includeStaleResends: boolean;
  }): Promise<PlanApprovalCardDeliveryReport> {
    const expired = await this.sweepExpiredPlanApprovals();
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    const openApprovals = this.repo.listPlanApprovalChallenges({
      status: 'OPEN',
      requiredChannel: 'telegram',
    });

    const sentChallengeIds: string[] = [];
    const resentChallengeIds: string[] = [];

    for (const approval of openApprovals) {
      if (Date.parse(approval.expires_at) <= nowMs) {
        continue;
      }

      const neverSent = approval.card_sent_at === null;
      const isStaleForResend =
        options.includeStaleResends &&
        approval.card_sent_at !== null &&
        nowMs - Date.parse(approval.card_sent_at) >= this.resendWindowMs;

      if (!neverSent && !isStaleForResend) {
        continue;
      }

      const parsedPlan =
        approval.spec_json !== null ? (JSON.parse(approval.spec_json) as PlanSpec) : null;
      const parsedRisks =
        approval.task_risks_json !== null
          ? (JSON.parse(approval.task_risks_json) as readonly TaskRiskAssessment[])
          : undefined;
      const policy = this.repo.getProviderPolicy();
      const configured =
        policy.allowed_providers.length > 0 ? policy.allowed_providers : ['openai', 'google'];
      const providers = configured
        .filter((provider) => !policy.excluded_providers.includes(provider))
        .sort(
          (a, b) =>
            (policy.preferred_order.indexOf(a) < 0 ? 999 : policy.preferred_order.indexOf(a)) -
            (policy.preferred_order.indexOf(b) < 0 ? 999 : policy.preferred_order.indexOf(b)),
        )
        .map((provider) =>
          provider === 'openai'
            ? 'Codex'
            : provider === 'google'
              ? 'agy'
              : provider === 'anthropic'
                ? 'Claude'
                : provider,
        );

      const rendered = renderPlanApprovalCard({
        challengeId: approval.challenge_id,
        planId: approval.plan_id,
        specHash: approval.spec_hash,
        expiresAt: approval.expires_at,
        plan: parsedPlan,
        planTitle: parsedPlan?.tasks.length === 1 ? parsedPlan.tasks[0]?.title : undefined,
        taskRisks: parsedRisks,
        providers,
        isResend: isStaleForResend,
      });

      const sentMsg = await this.api.sendMessage({
        chat_id: this.allowedPrivateChatId,
        text: rendered.text,
        reply_markup: rendered.replyMarkup,
      });

      this.repo.recordPlanApprovalCardSent({
        challengeId: approval.challenge_id,
        chatId: String(this.allowedPrivateChatId),
        messageId: sentMsg.message_id,
        sentAt: nowIso,
      });

      if (isStaleForResend) {
        resentChallengeIds.push(approval.challenge_id);
      } else {
        sentChallengeIds.push(approval.challenge_id);
      }
    }

    return {
      sentChallengeIds,
      resentChallengeIds,
      expiredChallengeIds: expired.map((a) => a.challenge_id),
    };
  }

  /**
   * Sends newly created OPEN plan approval challenges (`required_channel = 'telegram'`)
   * to the allowlisted private chat using sanitized closed templates (`SEC-002`, `SEC-008`).
   */
  async sendPendingPlanApprovalCards(): Promise<PlanApprovalCardDeliveryReport> {
    return this.deliverOpenPlanApprovalCards({ includeStaleResends: false });
  }

  /**
   * Boot reconciliation for plan approval cards: expires overdue challenges (= DENY) and resends
   * OPEN cards older than `resendWindowMs` (default 24h) while unexpired.
   */
  async onBootResendStalePlanApprovalCards(): Promise<PlanApprovalCardDeliveryReport> {
    return this.deliverOpenPlanApprovalCards({ includeStaleResends: true });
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
      const plan = run !== null ? this.repo.getPlan(run.plan_id) : null;
      const question = JSON.parse(dec.question_json) as WorkerQuestion;

      const rendered = renderDecisionCard({
        decisionId: dec.decision_id,
        planId: run?.plan_id ?? 'unknown',
        taskId: run?.task_id ?? dec.run_id,
        taskTitle: task?.title ?? run?.task_id ?? dec.run_id,
        projectTitle: plan ? path.basename(plan.repo_path) : undefined,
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

  private async handleAuthorizedCallback(
    update: TelegramUpdate,
    nowIso: string,
    persist: () => void,
  ): Promise<void> {
    const answer = (params: Parameters<TelegramBotApiClient['answerCallbackQuery']>[0]) => {
      persist();
      return this.api.answerCallbackQuery(params);
    };
    const edit = (params: Parameters<TelegramBotApiClient['editMessageText']>[0]) => {
      persist();
      return this.api.editMessageText(params);
    };
    const cq = update.callback_query;
    if (cq === undefined || cq.data === undefined) {
      return;
    }

    const parsed = parseTelegramCallbackData(cq.data);
    if (parsed.kind === 'invalid') {
      await answer({
        callback_query_id: cq.id,
        text: 'Callback inválido ignorado.',
      });
      return;
    }

    const humanMessageId = String(cq.message?.message_id ?? cq.id);
    const answeredBy = `telegram:${cq.from.id}`;

    if (parsed.kind === 'memory_approve' || parsed.kind === 'memory_reject') {
      if (this.memoryReviewClient === undefined) {
        await answer({
          callback_query_id: cq.id,
          text: 'Revisão de memórias pelo Telegram não está configurada neste daemon.',
        });
        return;
      }

      const recorded = this.repo.getMemoryReviewCard(parsed.itemId);
      if (
        recorded !== null &&
        cq.message !== undefined &&
        (recorded.telegram_chat_id !== String(cq.message.chat.id) ||
          (recorded.telegram_message_id !== null &&
            recorded.telegram_message_id !== cq.message.message_id))
      ) {
        await answer({
          callback_query_id: cq.id,
          text: 'Cartão de revisão inválido ou substituído.',
        });
        return;
      }

      const actionResult =
        parsed.kind === 'memory_approve'
          ? await this.memoryReviewClient.approveItem({
              id: parsed.itemId,
              approvedBy: answeredBy,
              humanMessageId,
              resolveConflict: recorded?.lifecycle === 'contested',
            })
          : await this.memoryReviewClient.rejectItem({
              id: parsed.itemId,
              approvedBy: answeredBy,
              humanMessageId,
              reason: 'Rejected via Telegram HITL',
            });

      if (recorded !== null && actionResult.status !== 'error') {
        const mappedStatus =
          actionResult.status === 'approved'
            ? 'APPROVED'
            : actionResult.status === 'rejected'
              ? 'REJECTED'
              : actionResult.status === 'already_resolved'
                ? 'ALREADY_RESOLVED'
                : null;
        if (mappedStatus !== null) {
          this.repo.markMemoryReviewCardResolved({
            itemId: parsed.itemId,
            status: mappedStatus,
            resolvedAt: nowIso,
          });
        }
      }

      if (cq.message !== undefined) {
        const resolved = renderMemoryReviewResolvedMessage({
          title: recorded?.title,
          summary: recorded?.summary,
          outcome: actionResult.status,
          detail:
            actionResult.status === 'already_resolved'
              ? 'Este item já foi aprovado ou rejeitado anteriormente (ex.: via mb approve).'
              : actionResult.status === 'contested' || actionResult.status === 'error'
                ? actionResult.message
                : undefined,
        });
        await edit({
          chat_id: cq.message.chat.id,
          message_id: cq.message.message_id,
          text: resolved.text,
          reply_markup: resolved.replyMarkup,
        });
      }

      await answer({
        callback_query_id: cq.id,
        text:
          actionResult.status === 'approved'
            ? 'Memória aprovada.'
            : actionResult.status === 'rejected'
              ? 'Memória rejeitada.'
              : actionResult.status === 'already_resolved'
                ? 'Memória já resolvida anteriormente.'
                : redactText(actionResult.message).redacted.slice(0, 180),
      });
      return;
    }

    if (parsed.kind === 'run_retry' || parsed.kind === 'run_skip' || parsed.kind === 'run_abort') {
      const action =
        parsed.kind === 'run_retry' ? 'retry' : parsed.kind === 'run_skip' ? 'skip' : 'abort';
      // Capture original pause reason BEFORE CAS clears or overwrites blocked_reason/last_deny_cause
      const preActionRun = this.repo.getTaskRun(parsed.runId);
      const messageReasonMatch =
        typeof cq.message?.text === 'string' ? /^Motivo:\s*(.+)$/m.exec(cq.message.text) : null;
      const originalReason =
        preActionRun?.blocked_reason ??
        preActionRun?.last_deny_cause ??
        messageReasonMatch?.[1]?.trim() ??
        null;

      const cas =
        action === 'retry'
          ? this.repo.retryBlockedRunCas({
              runId: parsed.runId,
              requestedBy: answeredBy,
              humanMessageId,
              nowIso,
            })
          : action === 'skip'
            ? this.repo.skipBlockedCardCas({
                runId: parsed.runId,
                requestedBy: answeredBy,
                humanMessageId,
                nowIso,
              })
            : this.repo.abortPlanFromRunCas({
                runId: parsed.runId,
                requestedBy: answeredBy,
                humanMessageId,
                nowIso,
              });

      if (!cas.applied) {
        if (cq.message !== undefined) {
          await edit({
            chat_id: cq.message.chat.id,
            message_id: cq.message.message_id,
            text: redactText(
              cq.message.text ?? 'Esta ação já foi processada ou a tarefa não está mais pausada.',
            ).redacted,
            reply_markup: { inline_keyboard: [] },
          });
        }
        await answer({
          callback_query_id: cq.id,
          text:
            cas.reason === 'not_found'
              ? 'Tarefa não encontrada.'
              : 'Esta ação já foi processada anteriormente.',
        });
        return;
      }

      if ((action === 'skip' || action === 'abort') && this.onRunsCancelled !== undefined) {
        const cancelledRuns = cas.affectedRunIds
          .map((id) => this.repo.getTaskRun(id))
          .filter((r): r is TaskRunRecord => r !== null);
        if (cancelledRuns.length > 0) {
          try {
            await this.onRunsCancelled(cancelledRuns);
          } catch {
            // Worktree cleanup is best-effort and must not block Telegram confirmation.
          }
        }
      }

      const plan = this.repo.getPlan(cas.run.plan_id);
      const task = this.repo.getTask(cas.run.plan_id, cas.run.task_id);
      const card = this.repo.getPlanCardByTask(cas.run.plan_id, cas.run.task_id);

      let hasRunnableRemainingCards: boolean | undefined;
      let blockedDependentCardNumbers: number[] | undefined;
      if (action === 'skip') {
        const planRuns = this.repo.listTaskRuns(cas.run.plan_id);
        const runByTask = new Map(planRuns.map((r) => [r.task_id, r]));
        const planCards = this.repo.listPlanCards(cas.run.plan_id);
        const depsByTask = new Map<string, readonly string[]>();
        for (const planCard of planCards) {
          let deps: readonly string[] = [];
          try {
            const parsedDeps = JSON.parse(planCard.depends_on_json) as unknown;
            if (Array.isArray(parsedDeps)) {
              deps = parsedDeps.filter((d): d is string => typeof d === 'string');
            }
          } catch {
            deps = [];
          }
          depsByTask.set(planCard.task_id, deps);
        }
        const hasTerminalUnapprovedDep = (taskId: string): boolean => {
          const visited = new Set<string>();
          const visit = (currentTaskId: string): boolean => {
            if (visited.has(currentTaskId)) return false;
            visited.add(currentTaskId);
            for (const depId of depsByTask.get(currentTaskId) ?? []) {
              const depRun = runByTask.get(depId);
              if (depRun?.state === 'CANCELLED' || depRun?.state === 'FAILED_TERMINAL') {
                return true;
              }
              if (visit(depId)) return true;
            }
            return false;
          };
          return visit(taskId);
        };

        const blockedDeps: number[] = [];
        let runnableCount = 0;
        const activeStates = new Set([
          'CLAIMED',
          'PREPARING',
          'EXECUTING',
          'GATE_RUNNING',
          'REVIEWING',
          'INTEGRATING',
          'RECOVERING',
        ]);
        const queuedStates = new Set([
          'QUEUED',
          'RETRY_QUEUED',
          'WAITING_CAPACITY',
          'WAITING_QUOTA',
        ]);
        for (const planCard of planCards) {
          const r = runByTask.get(planCard.task_id);
          if (!r || r.run_id === cas.run.run_id) continue;
          if (activeStates.has(r.state)) {
            runnableCount += 1;
          } else if (queuedStates.has(r.state)) {
            if (hasTerminalUnapprovedDep(planCard.task_id)) {
              blockedDeps.push(planCard.card_number);
            } else {
              runnableCount += 1;
            }
          }
        }
        hasRunnableRemainingCards = runnableCount > 0;
        blockedDependentCardNumbers = blockedDeps.sort((a, b) => a - b);
      }

      if (cq.message !== undefined) {
        const resolved = renderRunActionResolvedMessage({
          action,
          projectTitle: plan ? path.basename(plan.repo_path) : undefined,
          taskTitle: task?.title ?? cas.run.task_id,
          cardNumber: card?.card_number,
          affectedCount: cas.affectedRunIds.length,
          originalReason,
          hasRunnableRemainingCards,
          blockedDependentCardNumbers,
        });
        await edit({
          chat_id: cq.message.chat.id,
          message_id: cq.message.message_id,
          text: resolved.text,
          reply_markup: resolved.replyMarkup,
        });
      }
      await answer({
        callback_query_id: cq.id,
        text:
          action === 'retry'
            ? 'Nova tentativa enfileirada.'
            : action === 'skip'
              ? hasRunnableRemainingCards === false
                ? blockedDependentCardNumbers && blockedDependentCardNumbers.length > 0
                  ? 'Card pulado; cards dependentes ficaram bloqueados.'
                  : 'Card pulado; não há outros cards executáveis.'
                : 'Card pulado; cards independentes continuam.'
              : 'Plano abortado com segurança.',
      });
      return;
    }

    if (parsed.kind === 'plan_approve' || parsed.kind === 'plan_deny') {
      const challenge = this.repo.getPlanApprovalChallenge(parsed.challengeId);
      if (
        challenge?.required_channel !== 'telegram' ||
        challenge.telegram_chat_id !== String(cq.message?.chat.id) ||
        challenge.telegram_message_id !== cq.message?.message_id
      ) {
        await answer({
          callback_query_id: cq.id,
          text: 'Cartão de aprovação inválido ou substituído.',
        });
        return;
      }
    }
    if (parsed.kind === 'plan_approve') {
      const cas = this.repo.approveAndActivatePlanChallengeCas({
        challengeId: parsed.challengeId,
        approvedBy: answeredBy,
        humanMessageId,
        nowIso,
      });

      if (!cas.applied) {
        if (cas.reason === 'expired') {
          persist();
          await this.sweepExpiredPlanApprovals();
        }
        const msg =
          cas.reason === 'expired'
            ? 'Aprovação de plano expirada (DENY).'
            : cas.reason === 'spec_hash_mismatch'
              ? 'Erro de integridade: spec_hash divergente (SEC-002).'
              : 'Aprovação de plano já processada anteriormente.';
        await answer({
          callback_query_id: cq.id,
          text: msg,
        });
        return;
      }

      if (cq.message !== undefined) {
        const resolved = renderPlanApprovalResolvedMessage({
          planId: cas.approval.plan_id,
          specHash: cas.approval.spec_hash,
          status: 'APPROVED',
          taskCount: cas.imported?.runs.length,
        });
        await edit({
          chat_id: cq.message.chat.id,
          message_id: cq.message.message_id,
          text: resolved.text,
          reply_markup: resolved.replyMarkup,
        });
      }

      await answer({
        callback_query_id: cq.id,
        text: 'Plano aprovado fora de banda.',
      });
      return;
    }

    if (parsed.kind === 'plan_deny') {
      const cas = this.repo.denyPlanApprovalChallengeCas({
        challengeId: parsed.challengeId,
        cause: 'human_denied',
        deniedBy: answeredBy,
        humanMessageId,
        nowIso,
      });

      if (!cas.applied) {
        if (cas.reason === 'expired') {
          persist();
          await this.sweepExpiredPlanApprovals();
        }
        await answer({
          callback_query_id: cq.id,
          text:
            cas.reason === 'expired'
              ? 'Aprovação de plano já expirada (DENY).'
              : 'Aprovação de plano já processada anteriormente.',
        });
        return;
      }

      if (cq.message !== undefined) {
        const denied = renderPlanApprovalResolvedMessage({
          planId: cas.approval.plan_id,
          specHash: cas.approval.spec_hash,
          status: 'DENIED',
          cause: 'Rejeitado pelo usuário via Telegram (DENY explícito)',
        });
        await edit({
          chat_id: cq.message.chat.id,
          message_id: cq.message.message_id,
          text: denied.text,
          reply_markup: denied.replyMarkup,
        });
      }

      await answer({
        callback_query_id: cq.id,
        text: 'Plano rejeitado (DENY). Nenhuma tarefa enfileirada.',
      });
      return;
    }

    if (parsed.kind === 'option') {
      const dec = this.repo.getDecision(parsed.decisionId);
      if (dec === null) {
        await answer({
          callback_query_id: cq.id,
          text: 'Decisão não encontrada.',
        });
        return;
      }

      const question = JSON.parse(dec.question_json) as WorkerQuestion;
      const option = resolveOptionFromToken(question, parsed.optionToken);
      if (option === null) {
        await answer({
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
          persist();
          await this.sweepExpiredDecisions();
        }
        await answer({
          callback_query_id: cq.id,
          text:
            cas.reason === 'expired'
              ? 'Decisão expirada (DENY). Tarefa permanece pausada.'
              : 'Decisão já processada anteriormente.',
        });
        return;
      }

      const resolvedCard =
        cas.decision.status === 'DENIED'
          ? renderDeniedOrExpiredMessage({
              planId: cas.run.plan_id,
              taskId: cas.run.task_id,
              cause: 'Alteração de instruções rejeitada pelo usuário',
            })
          : renderResolvedDecisionMessage({
              decisionId: cas.decision.decision_id,
              planId: cas.run.plan_id,
              taskId: cas.run.task_id,
              chosenOptionLabel: option.label,
              showRuleProposalButton: cas.decision.agent_instruction_diff_hash === null,
            });

      if (cq.message !== undefined) {
        await edit({
          chat_id: cq.message.chat.id,
          message_id: cq.message.message_id,
          text: resolvedCard.text,
          reply_markup: resolvedCard.replyMarkup,
        });
      }

      await answer({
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
        await answer({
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
        await edit({
          chat_id: cq.message.chat.id,
          message_id: cq.message.message_id,
          text: deniedCard.text,
          reply_markup: deniedCard.replyMarkup,
        });
      }

      await answer({
        callback_query_id: cq.id,
        text: 'Tudo bem. A tarefa ficará pausada.',
      });
      return;
    }

    // kind === 'propose_rule' ("Vale sempre?")
    const dec = this.repo.getDecision(parsed.decisionId);
    if (dec === null || dec.chosen_option_id === null || dec.agent_instruction_diff_hash !== null) {
      await answer({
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
      await answer({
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
      await edit({
        chat_id: cq.message.chat.id,
        message_id: cq.message.message_id,
        text: confirmed.text,
        reply_markup: confirmed.replyMarkup,
      });
    }

    await answer({
      callback_query_id: cq.id,
      text: 'Proposta enviada para quarentena (proposed).',
    });
  }

  /**
   * Executes one deterministic long-poll cycle:
   * 1. Sweeps expired decisions (= DENY).
   * 2. Calls `getUpdates` from persisted SQLite `poll_offset`.
   * 3. Commits the idempotent decision/approval before acknowledging the update in SQLite.
   * 4. Rejects unauthorized `from.id` / non-private `chat.id` with zero state mutation.
   */
  async pollOnce(): Promise<PollOnceReport> {
    const expired = await this.sweepExpiredDecisions();
    const expiredPlans = await this.sweepExpiredPlanApprovals();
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
        cq !== undefined ? 'callback_query' : typeof msg?.text === 'string' ? 'message' : 'ignored';
      const fromId = cq?.from.id ?? msg?.from?.id ?? null;
      const chatId = cq?.message?.chat.id ?? msg?.chat.id ?? null;
      const chatType = cq?.message?.chat.type ?? msg?.chat.type ?? null;
      const authorized = kind !== 'ignored' && this.isAuthorized(fromId, chatId, chatType);
      const rawSummary = cq?.data ?? msg?.text ?? kind;

      if (this.repo.hasProcessedTelegramUpdate(update.update_id)) {
        ignoredDuplicates += 1;
        continue;
      }
      // Commit the cursor after the durable CAS and before the first UI response. Redelivery
      // recovers crashes before the CAS, and stale callback answers cannot wedge polling.
      let persisted = false;
      const persist = () => {
        if (persisted) return;
        const result = this.repo.recordTelegramUpdateAndAdvanceOffset({
          updateId: update.update_id,
          fromId,
          chatId,
          chatType,
          kind,
          authorized,
          payloadRedacted: redactText(rawSummary).redacted.slice(0, 500),
          nowIso,
        });
        nextOffset = result.nextOffset;
        persisted = true;
      };

      if (authorized && kind === 'callback_query') {
        await this.handleAuthorizedCallback(update, nowIso, persist);
      }
      persist();

      if (!authorized) {
        ignoredUnauthorized += 1;
        continue;
      }

      processedAuthorized += 1;
    }

    return {
      receivedUpdates: updates.length,
      processedAuthorized,
      ignoredUnauthorized,
      ignoredDuplicates,
      nextOffset,
      expiredDecisionIds: expired.map((d) => d.decision_id),
      expiredPlanChallengeIds: expiredPlans.map((p) => p.challenge_id),
    };
  }

  /**
   * Sends an immediate, deduplicated Portuguese status card whenever a TaskRun enters
   * `APPROVED`, `BLOCKED_ON_HUMAN`, or `FAILED_TERMINAL` (`SEC-008`, zero voice/audio).
   * Skips `BLOCKED_ON_HUMAN` runs that already have an `OPEN` interactive Decision card.
   */
  async notifyRunStatus(runId: string): Promise<RunStatusNotificationResult> {
    const run = this.repo.getTaskRun(runId);
    if (run === null) {
      return { sent: false, runId, reason: 'not_found' };
    }
    if (
      run.state !== 'APPROVED' &&
      run.state !== 'BLOCKED_ON_HUMAN' &&
      run.state !== 'FAILED_TERMINAL'
    ) {
      return { sent: false, runId, reason: 'not_notifiable' };
    }

    if (
      run.state === 'BLOCKED_ON_HUMAN' &&
      this.repo.listDecisions({ runId: run.run_id, status: 'OPEN' }).length > 0
    ) {
      return { sent: false, runId, reason: 'covered_by_decision_card' };
    }

    const state: NotifiableRunState = run.state;
    const eventSeq = this.repo.getLatestRunStateEventSeq(run.run_id, state);
    const dedupeKey = `${run.run_id}:${state}:${eventSeq !== null ? String(eventSeq) : run.updated_at}`;

    if (
      this.inFlightRunNotifications.has(dedupeKey) ||
      this.repo.hasSentTelegramRunNotification(dedupeKey)
    ) {
      return { sent: false, runId, reason: 'duplicate', dedupeKey };
    }

    this.inFlightRunNotifications.add(dedupeKey);
    try {
      if (this.repo.hasSentTelegramRunNotification(dedupeKey)) {
        return { sent: false, runId, reason: 'duplicate', dedupeKey };
      }
      const plan = this.repo.getPlan(run.plan_id);
      const task = this.repo.getTask(run.plan_id, run.task_id);
      const cards = this.repo.listPlanCards(run.plan_id);
      const currentCard = cards.find((c) => c.task_id === run.task_id) ?? null;
      const doneCards = cards.filter((c) => c.status === 'done');
      const publications = this.repo.listPlanPublications(run.plan_id);
      const branchName = publications[0]?.branch_name ?? currentCard?.branch_name ?? null;
      const prUrl = publications.find((p) => p.pr_url !== null)?.pr_url ?? null;
      const planRuns = this.repo.listTaskRuns(run.plan_id);
      const planCompleted =
        state === 'APPROVED' &&
        planRuns.length > 0 &&
        planRuns.every((r) => r.state === 'APPROVED' || r.state === 'CANCELLED') &&
        doneCards.length > 0 &&
        (plan?.status === 'COMPLETED' || prUrl !== null || cards.length > 1);
      const memoryCandidates = planCompleted
        ? this.repo.listPlanMemoryProposalTitles(run.plan_id, 3)
        : [];

      const rendered = renderRunStatusCard({
        state,
        runId: run.run_id,
        planId: run.plan_id,
        taskId: run.task_id,
        cardNumber: currentCard?.card_number,
        projectTitle: plan ? path.basename(plan.repo_path) : undefined,
        planTitle: plan?.plan_id,
        taskTitle: task?.title,
        blockedReason: run.blocked_reason,
        lastDenyCause: run.last_deny_cause,
        branchName,
        prUrl,
        preservedCardsCount: doneCards.length,
        completedCards: doneCards.map((c) => ({
          cardNumber: c.card_number,
          title: c.title,
        })),
        memoryCandidates,
        planCompleted,
      });

      const sent = await this.api.sendMessage({
        chat_id: this.allowedPrivateChatId,
        text: rendered.text,
        ...(rendered.replyMarkup.inline_keyboard.length > 0
          ? { reply_markup: rendered.replyMarkup }
          : {}),
      });

      this.repo.recordTelegramRunNotification({
        dedupeKey,
        runId: run.run_id,
        state,
        eventSeq,
        messageId: sent.message_id,
        sentAt: new Date(this.now()).toISOString(),
      });

      return {
        sent: true,
        runId: run.run_id,
        state,
        dedupeKey,
        messageId: sent.message_id,
        text: rendered.text,
      };
    } finally {
      this.inFlightRunNotifications.delete(dedupeKey);
    }
  }

  /**
   * Sweeps unnotified runs in `APPROVED`, `BLOCKED_ON_HUMAN`, or `FAILED_TERMINAL` and sends
   * deduplicated status cards (optionally filtered to transitions after `sinceEventSeq`).
   */
  async sendPendingRunStatusNotifications(options?: {
    readonly sinceEventSeq?: number;
  }): Promise<RunStatusNotificationDeliveryReport> {
    const pending = this.repo.listUnnotifiedRunStatusTransitions(options?.sinceEventSeq);
    const sentRunIds: string[] = [];
    const skippedRunIds: string[] = [];
    for (const item of pending) {
      const outcome = await this.notifyRunStatus(item.run.run_id);
      if (outcome.sent) {
        sentRunIds.push(item.run.run_id);
      } else {
        skippedRunIds.push(item.run.run_id);
      }
    }
    return { sentRunIds, skippedRunIds };
  }

  /**
   * Polls Memory Box pending quarantine items (`proposed` + `contested`) via `ORCH_REVIEW_TOKEN`,
   * deduplicates already-sent items in `state.sqlite`, respects the daily card cap, and sends
   * one compact sanitized card per pending item.
   */
  async sendPendingMemoryReviewCards(): Promise<MemoryReviewCardDeliveryReport> {
    if (this.memoryReviewClient === undefined) {
      return { sentItemIds: [], skippedDuplicateItemIds: [], deferredByCapItemIds: [] };
    }

    const items = await this.memoryReviewClient.listPendingReview({ limit: 20 });
    const nowIso = new Date(this.now()).toISOString();
    const utcDay = nowIso.slice(0, 10);

    const sentItemIds: string[] = [];
    const skippedDuplicateItemIds: string[] = [];
    const deferredByCapItemIds: string[] = [];

    for (const item of items) {
      if (this.repo.hasSentMemoryReviewCard(item.id)) {
        skippedDuplicateItemIds.push(item.id);
        continue;
      }

      const sentToday =
        this.repo.countTelegramCardsSentOnDay(utcDay) +
        this.repo.countMemoryReviewCardsSentOnDay(utcDay);
      if (sentToday >= this.dailyCardLimit) {
        deferredByCapItemIds.push(item.id);
        continue;
      }

      const rendered = renderMemoryReviewCard({
        itemId: item.id,
        lifecycle: item.lifecycle,
        scope: item.scope,
        epistemicType: item.epistemic_type,
        origin: item.origin,
        title: item.title,
        summary: item.summary,
      });

      const sent = await this.api.sendMessage({
        chat_id: this.allowedPrivateChatId,
        text: rendered.text,
        reply_markup: rendered.replyMarkup,
      });

      this.repo.recordMemoryReviewCardSent({
        itemId: item.id,
        lifecycle: item.lifecycle,
        scope: item.scope,
        epistemicType: item.epistemic_type,
        title: redactText(item.title).redacted,
        summary: redactText(item.summary).redacted,
        origin: item.origin,
        chatId: String(this.allowedPrivateChatId),
        messageId: sent.message_id,
        utcDay,
        sentAt: nowIso,
      });
      sentItemIds.push(item.id);
    }

    return { sentItemIds, skippedDuplicateItemIds, deferredByCapItemIds };
  }

  /**
   * Sends the sanitized closed-template Morning Digest (`SEC-008`) to the allowed private chat.
   */
  async sendMorningDigest(
    report: MorningDigestTelegramInput,
  ): Promise<{ readonly messageId: number; readonly text: string }> {
    const enriched: MorningDigestTelegramInput = {
      ...report,
      approved_tasks: report.approved_tasks.map((item) => ({
        ...item,
        plan_title: this.repo.getPlan(item.plan_id)?.plan_id,
        task_title: this.repo.getTask(item.plan_id, item.task_id)?.title,
      })),
      attention_tasks: report.attention_tasks.map((item) => ({
        ...item,
        plan_title: this.repo.getPlan(item.plan_id)?.plan_id,
        task_title: this.repo.getTask(item.plan_id, item.task_id)?.title,
      })),
    };
    const text = renderMorningDigestMessage(enriched);
    const sent = await this.api.sendMessage({
      chat_id: this.allowedPrivateChatId,
      text,
    });
    return {
      messageId: sent.message_id,
      text,
    };
  }

  startPolling(options?: {
    readonly onError?: (error: unknown) => void;
    readonly shouldPoll?: () => boolean;
    readonly sinceRunNotificationEventSeq?: number;
  }): void {
    if (this.polling) return;
    this.polling = true;
    this.pollLoopPromise = (async () => {
      let boot = true;
      while (this.polling) {
        try {
          if (options?.shouldPoll?.() === false) {
            await new Promise((resolve) => setTimeout(resolve, 1_000));
            continue;
          }
          if (boot) {
            await this.onBootResendStaleCards();
            await this.onBootResendStalePlanApprovalCards();
            boot = false;
          }
          await this.sendPendingDecisionCards();
          await this.sendPendingPlanApprovalCards();
          await this.sendPendingRunStatusNotifications({
            sinceEventSeq: options?.sinceRunNotificationEventSeq,
          });
          await this.pollOnce();
        } catch (err) {
          options?.onError?.(err);
          await new Promise((resolve) => setTimeout(resolve, 1000));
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
