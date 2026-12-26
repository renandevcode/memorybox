import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { OrchestratorRepository, openOrchestratorDb } from '@memorybox/orch-persistence';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_TELEGRAM_CALLBACK_BYTES,
  TelegramHitlBot,
  encodeMemoryReviewCallbackData,
  parseTelegramCallbackData,
  renderMemoryReviewCard,
  type AnswerCallbackQueryParams,
  type EditMessageReplyMarkupParams,
  type EditMessageTextParams,
  type GetUpdatesParams,
  type SendMessageParams,
  type TelegramBotApiClient,
  type TelegramMemoryReviewActionResult,
  type TelegramMemoryReviewItem,
  type TelegramMemoryReviewPort,
  type TelegramUpdate,
} from '../src/index.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

class FakeTelegramApi implements TelegramBotApiClient {
  public sentMessages: Array<{ readonly messageId: number; readonly params: SendMessageParams }> =
    [];
  public editedMessages: EditMessageTextParams[] = [];
  public answeredCallbacks: AnswerCallbackQueryParams[] = [];
  public updatesQueue: TelegramUpdate[] = [];
  private nextMessageId = 500;

  async getUpdates(_params?: GetUpdatesParams): Promise<readonly TelegramUpdate[]> {
    const batch = [...this.updatesQueue];
    this.updatesQueue = [];
    return batch;
  }

  async sendMessage(params: SendMessageParams) {
    const messageId = this.nextMessageId;
    this.nextMessageId += 1;
    this.sentMessages.push({ messageId, params });
    return {
      message_id: messageId,
      chat: { id: params.chat_id, type: 'private' as const },
      date: Math.floor(Date.now() / 1000),
      text: params.text,
    };
  }

  async editMessageText(params: EditMessageTextParams): Promise<void> {
    this.editedMessages.push(params);
  }

  async editMessageReplyMarkup(_params: EditMessageReplyMarkupParams): Promise<void> {
    return;
  }

  async answerCallbackQuery(params: AnswerCallbackQueryParams): Promise<void> {
    this.answeredCallbacks.push(params);
  }
}

class FakeReviewClient implements TelegramMemoryReviewPort {
  public pendingItems: TelegramMemoryReviewItem[] = [];
  public approveCalls: Array<{
    readonly id: string;
    readonly approvedBy: string;
    readonly humanMessageId: string;
    readonly resolveConflict?: boolean;
  }> = [];
  public rejectCalls: Array<{
    readonly id: string;
    readonly approvedBy: string;
    readonly humanMessageId: string;
    readonly reason?: string;
  }> = [];
  public nextApproveResult: TelegramMemoryReviewActionResult = {
    status: 'approved',
    lifecycle: 'active',
    message: 'Memória aprovada e ativada.',
  };
  public nextRejectResult: TelegramMemoryReviewActionResult = {
    status: 'rejected',
    lifecycle: 'rejected',
    message: 'Memória rejeitada.',
  };

  async listPendingReview(): Promise<readonly TelegramMemoryReviewItem[]> {
    return this.pendingItems;
  }

  async approveItem(input: {
    readonly id: string;
    readonly approvedBy: string;
    readonly humanMessageId: string;
    readonly resolveConflict?: boolean;
  }): Promise<TelegramMemoryReviewActionResult> {
    this.approveCalls.push(input);
    return this.nextApproveResult;
  }

  async rejectItem(input: {
    readonly id: string;
    readonly approvedBy: string;
    readonly humanMessageId: string;
    readonly reason?: string;
  }): Promise<TelegramMemoryReviewActionResult> {
    this.rejectCalls.push(input);
    return this.nextRejectResult;
  }
}

describe('v2.2.9 Telegram Memory Box Quarantine Review HITL (SEC-007 / SEC-008)', () => {
  it('encodes/parses mbq:<id>:a and mbq:<id>:r within 64 bytes and redacts secrets & code blocks', () => {
    const itemId = '01MAS000000000000000000001';
    const approveCb = encodeMemoryReviewCallbackData(itemId, 'approve');
    const rejectCb = encodeMemoryReviewCallbackData(itemId, 'reject');
    expect(approveCb).toBe(`mbq:${itemId}:a`);
    expect(rejectCb).toBe(`mbq:${itemId}:r`);
    expect(Buffer.byteLength(approveCb, 'utf8')).toBeLessThanOrEqual(MAX_TELEGRAM_CALLBACK_BYTES);
    expect(Buffer.byteLength(rejectCb, 'utf8')).toBeLessThanOrEqual(MAX_TELEGRAM_CALLBACK_BYTES);
    expect(parseTelegramCallbackData(approveCb)).toEqual({ kind: 'memory_approve', itemId });
    expect(parseTelegramCallbackData(rejectCb)).toEqual({ kind: 'memory_reject', itemId });

    const secret = 'ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD';
    const card = renderMemoryReviewCard({
      itemId,
      lifecycle: 'proposed',
      scope: 'project',
      epistemicType: 'decision',
      origin: 'agent',
      title: `Regra com segredo ${secret}`,
      summary: 'Resumo limpo ```const x = 1;``` sem vazamento.',
    });
    expect(card.text).not.toContain(secret);
    expect(card.text).not.toContain('const x = 1');
    expect(card.text).toContain('[REDACTED:');
    expect(card.replyMarkup.inline_keyboard[0]?.[0]?.callback_data).toBe(approveCb);
    expect(card.replyMarkup.inline_keyboard[0]?.[1]?.callback_data).toBe(rejectCb);
  });

  it('deduplicates sent cards, enforces daily card cap, blocks unauthorized/group callbacks, approves/rejects with editMessageText, and handles CLI-resolved idempotency', async () => {
    const baseDir = createTempDir('mb-tg-mem-review-');
    const handle = openOrchestratorDb({ dbPath: path.join(baseDir, 'state.sqlite') });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const api = new FakeTelegramApi();
      const reviewClient = new FakeReviewClient();
      const nowMs = Date.parse('2026-12-26T14:00:00.000Z');

      reviewClient.pendingItems = [
        {
          id: '01MAS000000000000000000011',
          scope: 'project',
          epistemic_type: 'decision',
          lifecycle: 'proposed',
          origin: 'agent',
          title: 'CSV usa delimitador pipe',
          summary: 'Usar csv.writer com delimiter="|" e LF.',
        },
        {
          id: '01MAS000000000000000000012',
          scope: 'project',
          epistemic_type: 'constraint',
          lifecycle: 'contested',
          origin: 'agent',
          title: 'Fuso horario -03:00',
          summary: 'Substitui regra antiga UTC.',
        },
        {
          id: '01MAS000000000000000000013',
          scope: 'org',
          epistemic_type: 'decision',
          lifecycle: 'proposed',
          origin: 'agent',
          title: 'Terceiro item deferido pelo teto diario',
          summary: 'Deve aguardar o proximo dia.',
        },
      ];

      const bot = new TelegramHitlBot({
        repo,
        api,
        allowedUserId: 1001,
        allowedPrivateChatId: 1001,
        dailyCardLimit: 2,
        memoryReviewClient: reviewClient,
        now: () => nowMs,
      });

      // 1. First poll sends 2 cards and defers the 3rd by daily cap
      const firstDelivery = await bot.sendPendingMemoryReviewCards();
      expect(firstDelivery.sentItemIds).toEqual([
        '01MAS000000000000000000011',
        '01MAS000000000000000000012',
      ]);
      expect(firstDelivery.deferredByCapItemIds).toEqual(['01MAS000000000000000000013']);
      expect(api.sentMessages).toHaveLength(2);
      const firstMsgId = api.sentMessages[0]!.messageId;
      const secondMsgId = api.sentMessages[1]!.messageId;

      // 2. Second poll deduplicates already-sent items
      const secondDelivery = await bot.sendPendingMemoryReviewCards();
      expect(secondDelivery.sentItemIds).toEqual([]);
      expect(secondDelivery.skippedDuplicateItemIds).toEqual([
        '01MAS000000000000000000011',
        '01MAS000000000000000000012',
      ]);
      expect(api.sentMessages).toHaveLength(2);

      // 3. Unauthorized user and group chat callbacks are strictly ignored (SEC-007)
      api.updatesQueue = [
        {
          update_id: 10,
          callback_query: {
            id: 'cq_outsider',
            from: { id: 9999 },
            message: {
              message_id: firstMsgId,
              chat: { id: 1001, type: 'private' },
              date: 1766757600,
            },
            data: 'mbq:01MAS000000000000000000011:a',
          },
        },
        {
          update_id: 11,
          callback_query: {
            id: 'cq_group',
            from: { id: 1001 },
            message: {
              message_id: firstMsgId,
              chat: { id: 1001, type: 'group' },
              date: 1766757600,
            },
            data: 'mbq:01MAS000000000000000000011:a',
          },
        },
      ];
      const unauthPoll = await bot.pollOnce();
      expect(unauthPoll.ignoredUnauthorized).toBe(2);
      expect(reviewClient.approveCalls).toHaveLength(0);

      // 4. Authorized private chat approves contested item #2 -> resolveConflict=true + editMessageText removes buttons & keeps title/summary
      api.updatesQueue = [
        {
          update_id: 12,
          callback_query: {
            id: 'cq_approve_contested',
            from: { id: 1001 },
            message: {
              message_id: secondMsgId,
              chat: { id: 1001, type: 'private' },
              date: 1766757600,
            },
            data: 'mbq:01MAS000000000000000000012:a',
          },
        },
      ];
      await bot.pollOnce();
      expect(reviewClient.approveCalls).toHaveLength(1);
      expect(reviewClient.approveCalls[0]).toEqual({
        id: '01MAS000000000000000000012',
        approvedBy: 'telegram:1001',
        humanMessageId: String(secondMsgId),
        resolveConflict: true,
      });
      expect(api.editedMessages).toHaveLength(1);
      expect(api.editedMessages[0]?.reply_markup?.inline_keyboard).toEqual([]);
      expect(api.editedMessages[0]?.text).toContain('Memória aprovada');
      expect(api.editedMessages[0]?.text).toContain('Fuso horario -03:00');
      expect(api.editedMessages[0]?.text).toContain('Substitui regra antiga UTC.');
      expect(repo.getMemoryReviewCard('01MAS000000000000000000012')?.status).toBe('APPROVED');

      // 5. Idempotency: item #1 was already resolved via `mb approve` CLI -> clean message & buttons removed
      reviewClient.nextRejectResult = {
        status: 'already_resolved',
        message: 'Item já foi resolvido anteriormente.',
      };
      api.updatesQueue = [
        {
          update_id: 13,
          callback_query: {
            id: 'cq_already_done',
            from: { id: 1001 },
            message: {
              message_id: firstMsgId,
              chat: { id: 1001, type: 'private' },
              date: 1766757600,
            },
            data: 'mbq:01MAS000000000000000000011:r',
          },
        },
      ];
      await bot.pollOnce();
      expect(reviewClient.rejectCalls).toHaveLength(1);
      expect(api.editedMessages).toHaveLength(2);
      expect(api.editedMessages[1]?.reply_markup?.inline_keyboard).toEqual([]);
      expect(api.editedMessages[1]?.text).toContain('já resolvida anteriormente');
      expect(api.editedMessages[1]?.text).toContain('CSV usa delimitador pipe');
      expect(repo.getMemoryReviewCard('01MAS000000000000000000011')?.status).toBe(
        'ALREADY_RESOLVED',
      );
    } finally {
      handle.close();
    }
  });
});
