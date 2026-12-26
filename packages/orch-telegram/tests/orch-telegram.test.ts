import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OutboxEventEnvelope, PlanSpec, WorkerQuestion } from '@memorybox/contracts';
import { FakeAdapter, FakeCheckerAdapter } from '@memorybox/orch-adapters';
import { lintPlanSpec } from '@memorybox/orch-core';
import { OrchestratorRepository, openOrchestratorDb } from '@memorybox/orch-persistence';
import { OrchestratorRunner, runGit } from '@memorybox/orch-runtime';
import {
  MAX_TELEGRAM_CALLBACK_BYTES,
  TelegramHitlBot,
  encodeDecisionCallbackData,
  encodeDeferCallbackData,
  encodeRuleProposalCallbackData,
  encodeRunActionCallbackData,
  renderDecisionCard,
  renderMorningDigestMessage,
  renderPlanApprovalCard,
  renderRunActionResolvedMessage,
  renderRunStatusCard,
  renderRunStatusNotification,
  type AnswerCallbackQueryParams,
  type EditMessageReplyMarkupParams,
  type EditMessageTextParams,
  type GetUpdatesParams,
  type SendMessageParams,
  type TelegramBotApiClient,
  type TelegramMessage,
  type TelegramUpdate,
} from '../src/index.js';

class FakeTelegramBotApiClient implements TelegramBotApiClient {
  private nextMessageId = 100;
  private queuedUpdates: TelegramUpdate[] = [];
  readonly getUpdatesCalls: GetUpdatesParams[] = [];
  readonly sentMessages: Array<SendMessageParams & { readonly message_id: number }> = [];
  readonly editedMessages: EditMessageTextParams[] = [];
  readonly editedMarkups: EditMessageReplyMarkupParams[] = [];
  readonly answeredCallbacks: AnswerCallbackQueryParams[] = [];

  enqueueUpdates(...updates: TelegramUpdate[]): void {
    this.queuedUpdates.push(...updates);
  }

  async getUpdates(params: GetUpdatesParams): Promise<readonly TelegramUpdate[]> {
    this.getUpdatesCalls.push(params);
    const minId = params.offset ?? 0;
    const ready = this.queuedUpdates.filter((u) => u.update_id >= minId);
    this.queuedUpdates = this.queuedUpdates.filter((u) => u.update_id < minId);
    return ready;
  }

  async sendMessage(params: SendMessageParams): Promise<TelegramMessage> {
    const messageId = this.nextMessageId;
    this.nextMessageId += 1;
    this.sentMessages.push({ ...params, message_id: messageId });
    return {
      message_id: messageId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: params.chat_id, type: 'private' },
      text: params.text,
    };
  }

  async editMessageText(params: EditMessageTextParams): Promise<void> {
    this.editedMessages.push(params);
  }

  async editMessageReplyMarkup(params: EditMessageReplyMarkupParams): Promise<void> {
    this.editedMarkups.push(params);
  }

  async answerCallbackQuery(params: AnswerCallbackQueryParams): Promise<void> {
    this.answeredCallbacks.push(params);
  }
}

async function initTempRepo(root: string): Promise<{
  readonly repoPath: string;
  readonly baseSha: string;
}> {
  const repoPath = path.join(root, 'repo');
  await fs.mkdir(path.join(repoPath, 'src'), { recursive: true });
  await fs.writeFile(path.join(repoPath, 'src', 'app.ts'), 'export const mode = "init";\n', 'utf8');
  await runGit(repoPath, ['init', '-b', 'main']);
  await runGit(repoPath, ['config', 'user.email', 'test@memorybox.local']);
  await runGit(repoPath, ['config', 'user.name', 'Test']);
  await runGit(repoPath, ['add', '-A']);
  await runGit(repoPath, ['commit', '-m', 'seed']);
  const baseSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
  return { repoPath, baseSha };
}

function makeSimplePlan(repoPath: string, baseSha: string, planId = 'plan-tg-1'): PlanSpec {
  return {
    schema_version: 1,
    plan_id: planId,
    version: 1,
    repo_path: repoPath,
    base_ref: 'main',
    base_sha: baseSha,
    constraints: [],
    authorized_effects: [],
    tasks: [
      {
        id: 't1',
        title: 'Choose billing flow',
        objective: 'Update app mode according to human decision',
        non_goals: [],
        depends_on: [],
        touches_paths: ['src/**'],
        forbidden_paths: [],
        acceptance: [
          {
            cmd: 'grep',
            args: { path: 'src/app.ts', pattern: 'mode = "upfront"' },
            required: true,
          },
        ],
        authorized_effects: [],
        max_repair_attempts: 3,
        max_wall_minutes: 5,
        max_idle_minutes: 2,
        max_model_calls: 8,
      },
      {
        id: 't2',
        title: 'Independent companion task',
        objective: 'Create src/companion.ts while t1 waits for human',
        non_goals: [],
        depends_on: [],
        touches_paths: ['src/**'],
        forbidden_paths: [],
        acceptance: [{ cmd: 'file_exists', args: { path: 'src/companion.ts' }, required: true }],
        authorized_effects: [],
        max_repair_attempts: 3,
        max_wall_minutes: 5,
        max_idle_minutes: 2,
        max_model_calls: 8,
      },
    ],
  };
}

function openBlockedDecision(
  repo: OrchestratorRepository,
  runId: string,
  options?: {
    readonly expiresAt?: string;
    readonly isSecurityCritical?: boolean;
    readonly question?: WorkerQuestion;
  },
) {
  const { lease } = repo.acquireLease({ runId, holderId: 'test' });
  repo.transitionTaskRun({
    runId,
    toState: 'PREPARING',
    expectedFencingToken: lease.fencing_token,
    eventType: 'test.prep',
  });
  repo.transitionTaskRun({
    runId,
    toState: 'EXECUTING',
    expectedFencingToken: lease.fencing_token,
    eventType: 'test.exec',
  });
  repo.transitionTaskRun({
    runId,
    toState: 'BLOCKED_ON_DECISION',
    expectedFencingToken: lease.fencing_token,
    eventType: 'test.dec',
  });
  return repo.createDecisionChallenge({
    runId,
    executionId: null,
    expectedFencingToken: lease.fencing_token,
    question: options?.question ?? {
      question_id: 'q-tg-1',
      execution_id: 'exec-1',
      category: 'product',
      question: 'Cobrar assinatura antecipada ou mensal?',
      options: [
        { id: 'upfront', label: 'Antecipada', description: 'Cobra no ato' },
        { id: 'monthly', label: 'Mensal', description: 'Cobra todo mês' },
      ],
      affected_paths: ['src/app.ts'],
      evidence_refs: [],
    },
    riskLevel: 3,
    isSecurityCritical: options?.isSecurityCritical ?? false,
    expiresAt: options?.expiresAt ?? '2099-01-01T00:00:00.000Z',
    blockedReason: 'Waiting on human approval',
  });
}

describe('@memorybox/orch-telegram HITL bot security & durability (SEC-002, SEC-007, SEC-008)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('sanitizes secrets, strips code/diffs/stack traces, caps context to 3 lines, and enforces callback_data <= 64 bytes', () => {
    const fakeSecret = `ghp_${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'}`;
    const decisionId = 'dec_01J00000000000000000000001';
    const card = renderDecisionCard({
      decisionId,
      planId: 'plan-1',
      taskId: 't1',
      taskTitle: 'Auth update',
      projectTitle: 'Expense CLI',
      riskLevel: 3,
      isSecurityCritical: true,
      question: {
        question_id: 'q-sec',
        execution_id: 'exec-1',
        category: 'risk',
        question: `Usar token ${fakeSecret} no fluxo? [BLOCKED_ON_HUMAN]\n\`\`\`ts\nconst secret = "${fakeSecret}";\n\`\`\``,
        options: [
          {
            id: 'a_very_long_option_identifier_that_exceeds_telegram_sixty_four_byte_limit',
            label: 'Usar OAuth',
          },
          { id: 'cancel', label: 'Cancelar' },
        ],
        affected_paths: ['src/auth.ts'],
        evidence_refs: [],
      },
      contextLines: [
        'Linha 1 válida de contexto',
        '```js\nconsole.log("raw code");\n```',
        'diff --git a/src/a.ts b/src/a.ts',
        '    at runTask (/home/user/repo/src/runner.ts:42:10)',
        `Linha 2 com segredo ${fakeSecret}`,
        'Linha 3 válida',
        'Linha 4 deve ser cortada pelo limite de 3 linhas',
      ],
    });

    expect(card.text).not.toContain(fakeSecret);
    expect(card.text).not.toContain('console.log');
    expect(card.text).not.toContain('diff --git');
    expect(card.text).not.toContain('at runTask');
    expect(card.text).not.toContain('Linha 4 deve ser cortada');
    expect(card.text).toContain('(recomendada)');
    expect(card.text.startsWith('🤔 Preciso da sua decisão\n\nExpense CLI · Auth update')).toBe(
      true,
    );
    expect(card.text).not.toContain('[BLOCKED_ON_HUMAN]');

    // Every callback_data MUST be <= 64 bytes
    const buttons = card.replyMarkup.inline_keyboard.flat();
    expect(buttons.length).toBe(3); // 2 options + Depois
    expect(buttons[2]?.text).toBe('Depois');
    for (const btn of buttons) {
      expect(Buffer.byteLength(btn.callback_data, 'utf8')).toBeLessThanOrEqual(
        MAX_TELEGRAM_CALLBACK_BYTES,
      );
    }
    expect(encodeDecisionCallbackData(decisionId, 'short', 0)).toBe(`d:${decisionId}:short`);
    expect(encodeDeferCallbackData(decisionId)).toBe(`d:${decisionId}:__defer`);
    expect(encodeRuleProposalCallbackData(decisionId)).toBe(`r:${decisionId}`);
  });

  it('renders a concise Portuguese plan approval with a real title, task count and predicted providers', () => {
    const plan = makeSimplePlan('/tmp/expense-cli', 'a'.repeat(40), 'plan-expense-cli');
    const card = renderPlanApprovalCard({
      challengeId: 'chl_01MAF7H7W8KQ7WCTW2D02V9SQX',
      planId: plan.plan_id,
      planTitle: 'Fluxo de despesas',
      specHash: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      expiresAt: '2026-12-25T00:00:00.000Z',
      plan,
      providers: ['Codex', 'agy'],
    });
    expect(card.text).toBe('🚀 Novo plano pronto\n\nFluxo de despesas\n2 tarefas · Codex + agy');
    expect(card.text).not.toContain('sha256:');
    expect(card.text).not.toContain('chl_');
    expect(card.text).not.toContain('run_');
    expect(card.replyMarkup.inline_keyboard.flat().map((button) => button.text)).toEqual([
      '✅ Aprovar',
      '❌ Recusar',
    ]);
  });

  it('uses Portuguese pluralization, readable task names, and groups translated attention causes', () => {
    const text = renderMorningDigestMessage({
      generated_at: '2026-12-22T12:00:00.000Z',
      plan_id: null,
      summary: {
        total_runs: 8,
        approved: 1,
        blocked_on_human: 7,
        failed_terminal: 0,
        waiting_quota: 0,
        outcomes_recorded: 0,
        first_pass_provisional_count: 0,
        first_pass_provisional_rate: 0,
        total_input_tokens: 0,
        total_output_tokens: 0,
        total_cost_usd: 0,
      },
      approved_tasks: [
        {
          plan_id: 'plan-expense-cli',
          task_id: 'version',
          plan_title: 'Controle de despesas',
          task_title: 'Adicionar módulo de versão',
          target_ref: 'refs/orchestrator/plans/internal/run_01ABC/version',
          integrated_commit: null,
          concerns: [],
          repair_count: 0,
        },
      ],
      attention_tasks: [
        ...Array.from({ length: 4 }, (_, index) => ({
          plan_id: 'plan-expense-cli',
          task_id: `checker-${index}`,
          state: 'BLOCKED_ON_HUMAN',
          blocked_reason: 'Checker unavailable (CLI_ERROR): retry required',
          last_deny_cause: null,
        })),
        {
          plan_id: 'plan-expense-cli',
          task_id: 'auth',
          state: 'BLOCKED_ON_HUMAN',
          blocked_reason: 'AUTH_ERROR: authentication failure',
          last_deny_cause: null,
        },
        {
          plan_id: 'plan-expense-cli',
          task_id: 'quota',
          state: 'BLOCKED_ON_HUMAN',
          blocked_reason: 'QUOTA_EXHAUSTED',
          last_deny_cause: null,
        },
        {
          plan_id: 'plan-expense-cli',
          task_id: 'repair',
          state: 'BLOCKED_ON_HUMAN',
          blocked_reason: 'repair_budget exhausted',
          last_deny_cause: null,
        },
        {
          plan_id: 'plan-expense-cli',
          task_id: 'human',
          state: 'BLOCKED_ON_HUMAN',
          blocked_reason: 'BLOCKED_ON_HUMAN',
          last_deny_cause: null,
        },
      ],
      decisions: { total: 0, open: 0, approved: 0, denied: 0, expired: 0 },
      outbox: { PENDING: 0, SENT: 0, FAILED_RETRYABLE: 0, FAILED_PERMANENT: 0 },
    });
    expect(text).toContain('📋 Resumo do dia');
    expect(text).toContain('1 tarefa concluída');
    expect(text).toContain('Controle de despesas · Adicionar módulo de versão');
    expect(text).toContain('4 tarefas pausadas: revisor indisponível');
    expect(text).toContain('1 tarefa pausada: login expirado');
    expect(text).toContain('1 tarefa pausada: aguardando cota');
    expect(text).toContain('1 tarefa pausada: limite de tentativas atingido');
    expect(text).toContain('1 tarefa pausada: aguardando sua decisão');
    for (const jargon of [
      'CLI_ERROR',
      'repair_budget',
      'BLOCKED_ON_HUMAN',
      'concluída(s)',
      'run_01',
    ]) {
      expect(text).not.toContain(jargon);
    }
  });

  it('advances the durable cursor after resolving a decision even when Telegram refuses the UI response', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-tg-stale-callback-'));
    tempDirs.push(dir);
    const handle = openOrchestratorDb({ dbPath: path.join(dir, 'state.sqlite') });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const lint = lintPlanSpec(makeSimplePlan(dir, 'a'.repeat(40)));
      const run = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks).runs[0]!;
      const { decision } = openBlockedDecision(repo, run.run_id);
      const api = new FakeTelegramBotApiClient();
      const bot = new TelegramHitlBot({
        repo,
        api,
        allowedUserId: 777,
        allowedPrivateChatId: 777,
        now: () => Date.parse('2026-12-21T15:00:00.000Z'),
      });
      await bot.sendPendingDecisionCards();
      vi.spyOn(api, 'editMessageText').mockRejectedValueOnce(
        new Error('Telegram UI response unavailable'),
      );
      api.enqueueUpdates({
        update_id: 10,
        callback_query: {
          id: 'callback',
          from: { id: 777 },
          message: {
            message_id: api.sentMessages[0]!.message_id,
            date: 1,
            chat: { id: 777, type: 'private' },
          },
          data: `d:${decision.decision_id}:upfront`,
        },
      });
      await expect(bot.pollOnce()).rejects.toThrow('Telegram UI response unavailable');
      expect(repo.getDecision(decision.decision_id)?.status).toBe('APPROVED');
      expect(repo.getTaskRun(run.run_id)?.state).toBe('RETRY_QUEUED');
      expect(repo.getTelegramPollOffset()).toBe(11);
      expect((await bot.pollOnce()).receivedUpdates).toBe(0);
    } finally {
      handle.close();
    }
  });

  it('enforces strict allowlist (from.id + private chat.id), atomic CAS on duplicate callbacks, removes buttons, and emits rule.proposed on "Vale sempre?"', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-tg-cas-'));
    tempDirs.push(dir);
    const handle = openOrchestratorDb({ dbPath: path.join(dir, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const lint = lintPlanSpec(makeSimplePlan(dir, 'a'.repeat(40)));
      const run1 = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks).runs[0]!;
      const { decision } = openBlockedDecision(repo, run1.run_id);

      const api = new FakeTelegramBotApiClient();
      let clockMs = Date.parse('2026-12-21T15:00:00.000Z');
      const bot = new TelegramHitlBot({
        repo,
        api,
        allowedUserId: 777,
        allowedPrivateChatId: 777,
        now: () => clockMs,
      });

      // Deliver card
      const sentReport = await bot.sendPendingDecisionCards();
      expect(sentReport.sentDecisionIds).toEqual([decision.decision_id]);
      expect(api.sentMessages).toHaveLength(1);
      const sentMsgId = api.sentMessages[0]!.message_id;

      // 1. Unauthorized outsider & group chat callbacks MUST be ignored (offset still persisted!)
      api.enqueueUpdates(
        {
          update_id: 10,
          callback_query: {
            id: 'cq-outsider',
            from: { id: 999 },
            message: { message_id: sentMsgId, date: 1, chat: { id: 777, type: 'private' } },
            data: `d:${decision.decision_id}:upfront`,
          },
        },
        {
          update_id: 11,
          callback_query: {
            id: 'cq-group',
            from: { id: 777 },
            message: { message_id: sentMsgId, date: 1, chat: { id: -100123, type: 'group' } },
            data: `d:${decision.decision_id}:upfront`,
          },
        },
      );
      const unauthPoll = await bot.pollOnce();
      expect(unauthPoll.ignoredUnauthorized).toBe(2);
      expect(unauthPoll.processedAuthorized).toBe(0);
      expect(repo.getTelegramPollOffset()).toBe(12);
      expect(repo.getDecision(decision.decision_id)?.status).toBe('OPEN');
      expect(repo.getTaskRun(run1.run_id)?.state).toBe('BLOCKED_ON_HUMAN');

      // 2. Authorized duplicate callbacks in same poll -> EXACTLY ONE transition & ONE outbox decision.answered!
      clockMs += 1000;
      api.enqueueUpdates(
        {
          update_id: 12,
          callback_query: {
            id: 'cq-ok-1',
            from: { id: 777 },
            message: { message_id: sentMsgId, date: 2, chat: { id: 777, type: 'private' } },
            data: `d:${decision.decision_id}:upfront`,
          },
        },
        {
          update_id: 13,
          callback_query: {
            id: 'cq-ok-dup',
            from: { id: 777 },
            message: { message_id: sentMsgId, date: 2, chat: { id: 777, type: 'private' } },
            data: `d:${decision.decision_id}:monthly`,
          },
        },
      );
      const okPoll = await bot.pollOnce();
      expect(okPoll.processedAuthorized).toBe(2);
      expect(repo.getTelegramPollOffset()).toBe(14);
      expect(repo.getDecision(decision.decision_id)?.status).toBe('APPROVED');
      expect(repo.getDecision(decision.decision_id)?.chosen_option_id).toBe('upfront');
      expect(repo.getTaskRun(run1.run_id)?.state).toBe('RETRY_QUEUED');

      const answeredOutbox = repo
        .listOutbox('PENDING')
        .filter((o) => o.event_type === 'decision.answered');
      expect(answeredOutbox).toHaveLength(1);
      const answeredEnv = JSON.parse(answeredOutbox[0]!.envelope_json) as OutboxEventEnvelope;
      expect(answeredEnv.provenance.origin).toBe('human');
      if (answeredEnv.event_type === 'decision.answered') {
        expect(answeredEnv.payload.scope).toBe('work_item');
        expect(answeredEnv.payload.reusable).toBe(false);
      }

      // Original message edited to remove option buttons and show "Vale sempre?"
      expect(api.editedMessages).toHaveLength(1);
      const postEditButtons = api.editedMessages[0]!.reply_markup?.inline_keyboard.flat() ?? [];
      expect(postEditButtons).toHaveLength(1);
      expect(postEditButtons[0]!.callback_data).toBe(`r:${decision.decision_id}`);

      // 3. Clicking "Vale sempre?" twice emits EXACTLY ONE rule.proposed (target_state: 'proposed')
      api.enqueueUpdates(
        {
          update_id: 14,
          callback_query: {
            id: 'cq-rule-1',
            from: { id: 777 },
            message: { message_id: sentMsgId, date: 3, chat: { id: 777, type: 'private' } },
            data: `r:${decision.decision_id}`,
          },
        },
        {
          update_id: 15,
          callback_query: {
            id: 'cq-rule-dup',
            from: { id: 777 },
            message: { message_id: sentMsgId, date: 3, chat: { id: 777, type: 'private' } },
            data: `r:${decision.decision_id}`,
          },
        },
      );
      await bot.pollOnce();

      const ruleOutbox = repo.listOutbox('PENDING').filter((o) => o.event_type === 'rule.proposed');
      expect(ruleOutbox).toHaveLength(1);
      const ruleEnv = JSON.parse(ruleOutbox[0]!.envelope_json) as OutboxEventEnvelope;
      if (ruleEnv.event_type === 'rule.proposed') {
        expect(ruleEnv.payload.target_state).toBe('proposed');
        expect(ruleEnv.payload.source_decision_id).toBe(decision.decision_id);
      }
    } finally {
      handle.close();
    }
  });

  it('enforces timeout = explicit DENY (last_deny_cause), daily 3-card cap with security bypass, and boot resend past 24h', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-tg-cap-'));
    tempDirs.push(dir);
    const handle = openOrchestratorDb({ dbPath: path.join(dir, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const api = new FakeTelegramBotApiClient();
      let clockMs = Date.parse('2026-12-21T10:00:00.000Z');
      const bot = new TelegramHitlBot({
        repo,
        api,
        allowedUserId: 777,
        allowedPrivateChatId: 777,
        dailyCardLimit: 3,
        resendWindowMs: 24 * 60 * 60 * 1000,
        now: () => clockMs,
      });

      // Create 5 separate blocked decisions (4 normal + 1 security-critical) with 72h TTL
      const ttl72h = new Date(clockMs + 72 * 60 * 60 * 1000).toISOString();
      const createdDecisions: string[] = [];
      let securityDecisionId = '';

      for (let i = 1; i <= 5; i += 1) {
        const plan = makeSimplePlan(dir, 'b'.repeat(40), `plan-cap-${i}`);
        const lint = lintPlanSpec(plan);
        const run = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks).runs[0]!;
        const isSec = i === 5;
        const { decision } = openBlockedDecision(repo, run.run_id, {
          expiresAt: ttl72h,
          isSecurityCritical: isSec,
        });
        createdDecisions.push(decision.decision_id);
        if (isSec) securityDecisionId = decision.decision_id;
      }

      // Daily cap = 3: first 3 normal cards sent, 4th deferred to Digest, 5th (security) BYPASSES cap!
      const report1 = await bot.sendPendingDecisionCards();
      expect(report1.sentDecisionIds).toHaveLength(4); // 3 normal + 1 security bypass
      expect(report1.sentDecisionIds).toContain(securityDecisionId);
      expect(report1.deferredByCapDecisionIds).toHaveLength(1);
      expect(report1.deferredByCapDecisionIds[0]).toBe(createdDecisions[3]);

      // Advance clock by 25 hours (past Telegram 24h retention window, still inside 72h TTL!)
      // Next UTC day -> fresh daily cap -> boot resend re-delivers stale OPEN cards!
      clockMs += 25 * 60 * 60 * 1000;
      const bootReport = await bot.onBootResendStaleCards();
      expect(bootReport.resentDecisionIds.length).toBeGreaterThanOrEqual(3);
      expect(bootReport.expiredDecisionIds).toHaveLength(0);

      // Advance clock past 72h TTL -> silence = explicit DENY with last_deny_cause!
      clockMs += 50 * 60 * 60 * 1000;
      const expired = await bot.sweepExpiredDecisions();
      expect(expired).toHaveLength(5);
      for (const dec of expired) {
        expect(dec.status).toBe('EXPIRED');
        expect(dec.last_deny_cause).toBe('timeout_expired_deny');
        const run = repo.getTaskRun(dec.run_id)!;
        expect(run.state).toBe('BLOCKED_ON_HUMAN'); // NEVER auto-approved!
        expect(run.last_deny_cause).toBe('timeout_expired_deny');
      }
    } finally {
      handle.close();
    }
  });

  it('integrates end-to-end with OrchestratorRunner: scheduler skips BLOCKED_ON_HUMAN to t2 while t1 awaits Telegram click, then resumes t1 to APPROVED', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-tg-e2e-'));
    tempDirs.push(root);
    const { repoPath, baseSha } = await initTempRepo(root);
    const orchHome = path.join(root, 'orch-home');
    const handle = openOrchestratorDb({ dbPath: path.join(orchHome, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const plan = makeSimplePlan(repoPath, baseSha, 'plan-tg-e2e');
      const lint = lintPlanSpec(plan);
      repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks);

      const api = new FakeTelegramBotApiClient();
      const bot = new TelegramHitlBot({
        repo,
        api,
        allowedUserId: 777,
        allowedPrivateChatId: 777,
      });

      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: new FakeAdapter({
          provider: 'claude-code',
          handler: (ctx) => {
            if (ctx.task.id === 't1') {
              if (ctx.previousDecisionFeedback === null) {
                return {
                  workerQuestion: {
                    question_id: 'q-e2e',
                    execution_id: 'ignored',
                    category: 'product',
                    question: 'Qual modo de cobrança?',
                    options: [
                      { id: 'upfront', label: 'Antecipada' },
                      { id: 'monthly', label: 'Mensal' },
                    ],
                    affected_paths: ['src/app.ts'],
                    evidence_refs: [],
                  },
                };
              }
              return {
                edits: [{ path: 'src/app.ts', content: 'export const mode = "upfront";\n' }],
              };
            }
            return {
              edits: [{ path: 'src/companion.ts', content: 'export const ready = true;\n' }],
            };
          },
        }),
        checker: new FakeCheckerAdapter({
          provider: 'codex',
          handler: () => ({
            result: {
              verdict: 'APPROVED',
              scope_compliant: true,
              summary: 'Verified end-to-end',
              evidence: [],
              concerns: [],
            },
          }),
        }),
      });

      // Round 1: t1 blocks on Level 3 human decision, scheduler skips to t2 which finishes APPROVED!
      const round1 = await runner.runAll({ planId: 'plan-tg-e2e' });
      const r1ByTask = new Map(round1.finalRuns.map((r) => [r.task_id, r]));
      expect(r1ByTask.get('t1')?.state).toBe('BLOCKED_ON_HUMAN');
      expect(r1ByTask.get('t2')?.state).toBe('APPROVED');

      // Telegram bot sends card and human clicks "Antecipada"
      await bot.sendPendingDecisionCards();
      expect(api.sentMessages).toHaveLength(1);
      const openDec = repo.listDecisions({ status: 'OPEN' })[0]!;
      api.enqueueUpdates({
        update_id: 1,
        callback_query: {
          id: 'cq-e2e',
          from: { id: 777 },
          message: {
            message_id: api.sentMessages[0]!.message_id,
            date: 1,
            chat: { id: 777, type: 'private' },
          },
          data: `d:${openDec.decision_id}:upfront`,
        },
      });
      await bot.pollOnce();
      expect(repo.getTaskRun(r1ByTask.get('t1')!.run_id)?.state).toBe('RETRY_QUEUED');

      // Round 2: Runner resumes t1 with human decision injected -> Gate -> Checker -> APPROVED!
      const round2 = await runner.runAll({ planId: 'plan-tg-e2e' });
      const r2ByTask = new Map(round2.finalRuns.map((r) => [r.task_id, r]));
      expect(r2ByTask.get('t1')?.state).toBe('APPROVED');
      expect(r2ByTask.get('t1')?.repair_attempts_used).toBe(0);

      // Morning Digest closed template strips raw code and redacts secrets (SEC-008)
      const digestMsg = renderMorningDigestMessage({
        generated_at: '2026-12-21T08:00:00.000Z',
        plan_id: 'plan-tg-e2e',
        summary: {
          total_runs: 2,
          approved: 2,
          blocked_on_human: 0,
          failed_terminal: 0,
          waiting_quota: 0,
          outcomes_recorded: 2,
          first_pass_provisional_count: 2,
          first_pass_provisional_rate: 1,
          total_input_tokens: 500,
          total_output_tokens: 200,
          total_cost_usd: 0.02,
        },
        approved_tasks: [
          {
            plan_id: 'plan-tg-e2e',
            task_id: 't1',
            plan_title: 'Despesas',
            task_title: 'Escolher cobrança',
            target_ref: 'refs/orchestrator/plans/plan-tg-e2e/t1',
            integrated_commit: 'abcdef1234567890',
            concerns: [
              '```ts\nconst leak = "ghp_1234567890abcdef1234567890abcdef1234";\n```\nRevisar cobertura',
            ],
            repair_count: 0,
          },
        ],
        attention_tasks: [],
        decisions: { total: 1, open: 0, approved: 1, denied: 0, expired: 0 },
        outbox: { PENDING: 0, SENT: 3, FAILED_RETRYABLE: 0, FAILED_PERMANENT: 0 },
      });
      expect(digestMsg).toContain('📋 Resumo do dia');
      expect(digestMsg).toContain('2 tarefas concluídas');
      expect(digestMsg).toContain('Despesas · Escolher cobrança');
      expect(digestMsg).not.toContain('[BLOCKED_ON_HUMAN]');
      expect(digestMsg).not.toContain('run_01');
      expect(digestMsg).not.toContain('concluída(s)');
      expect(digestMsg).not.toContain('Primeira tentativa');
      expect(digestMsg).not.toContain('```');
      expect(digestMsg).not.toContain('ghp_1234567890');

      const sentDigest = await bot.sendMorningDigest({
        generated_at: '2026-12-21T08:00:00.000Z',
        plan_id: 'plan-tg-e2e',
        summary: {
          total_runs: 2,
          approved: 2,
          blocked_on_human: 0,
          failed_terminal: 0,
          waiting_quota: 0,
          outcomes_recorded: 2,
          first_pass_provisional_count: 2,
          first_pass_provisional_rate: 1,
          total_input_tokens: 500,
          total_output_tokens: 200,
          total_cost_usd: 0.02,
        },
        approved_tasks: [
          {
            plan_id: 'plan-tg-e2e',
            task_id: 't1',
            target_ref: 'internal',
            integrated_commit: null,
            concerns: [],
            repair_count: 0,
          },
          {
            plan_id: 'plan-tg-e2e',
            task_id: 't2',
            target_ref: 'internal',
            integrated_commit: null,
            concerns: [],
            repair_count: 0,
          },
        ],
        attention_tasks: [],
        decisions: { total: 1, open: 0, approved: 1, denied: 0, expired: 0 },
        outbox: { PENDING: 0, SENT: 3, FAILED_RETRYABLE: 0, FAILED_PERMANENT: 0 },
      });
      expect(sentDigest.messageId).toBeGreaterThan(0);
      expect(sentDigest.text).toContain('Tg e2e · Choose billing flow');
      expect(sentDigest.text).toContain('Tg e2e · Independent companion task');
    } finally {
      handle.close();
    }
  });

  it('delivers redacted out-of-band plan approval cards (<= 64B callbacks), enforces CAS approve/deny/expire, blocks unauthorized senders, and resends after 24h (P3B SEC-002/007/008)', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-tg-plan-'));
    tempDirs.push(root);
    const handle = openOrchestratorDb({ dbPath: path.join(root, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);
      let clockMs = Date.parse('2026-12-21T10:00:00.000Z');
      const api = new FakeTelegramBotApiClient();
      const bot = new TelegramHitlBot({
        repo,
        api,
        allowedUserId: 9001,
        allowedPrivateChatId: 9001,
        now: () => clockMs,
      });

      const baseSha = 'a'.repeat(40);
      const plan1 = makeSimplePlan('/tmp/repo-p1', baseSha, 'plan-tg-approve');
      // Inject a secret & fenced code block into task title to verify SEC-008 redaction
      const secretTitlePlan = {
        ...plan1,
        tasks: [
          {
            ...plan1.tasks[0]!,
            title: 'Deploy ```ts\nconst x = 1;\n``` token ghp_1234567890abcdef1234567890abcdef1234',
          },
          plan1.tasks[1]!,
        ],
      };
      const lint1 = lintPlanSpec(secretTitlePlan);
      expect(lint1.valid).toBe(true);

      const challenge1 = repo.createPlanApprovalChallenge({
        planId: lint1.plan!.plan_id,
        specHash: lint1.spec_hash!,
        requiredChannel: 'telegram',
        specJson: JSON.stringify(lint1.plan!),
        taskRisksJson: JSON.stringify(lint1.task_risks),
        expiresAt: new Date(clockMs + 72 * 60 * 60 * 1000).toISOString(),
        nowIso: new Date(clockMs).toISOString(),
      });
      const interactiveChallenge = repo.createPlanApprovalChallenge({
        planId: `${lint1.plan!.plan_id}-interactive`,
        specHash: lint1.spec_hash!,
        requiredChannel: 'interactive_verified',
        specJson: JSON.stringify(lint1.plan!),
        taskRisksJson: JSON.stringify(lint1.task_risks),
        expiresAt: new Date(clockMs + 72 * 60 * 60 * 1000).toISOString(),
        nowIso: new Date(clockMs).toISOString(),
      });

      // Before approval, zero plans or task_runs exist in SQLite
      expect(repo.listPlans()).toHaveLength(0);
      expect(repo.listTaskRuns()).toHaveLength(0);

      const sent1 = await bot.sendPendingPlanApprovalCards();
      expect(sent1.sentChallengeIds).toEqual([challenge1.challenge_id]);
      expect(sent1.sentChallengeIds).not.toContain(interactiveChallenge.challenge_id);
      expect(api.sentMessages).toHaveLength(1);

      const cardMsg = api.sentMessages[0]!;
      expect(cardMsg.text).toContain('🚀 Novo plano pronto\n\nTg approve');
      expect(cardMsg.text).toContain('2 tarefas · Codex + agy');
      expect(cardMsg.text).not.toContain('Spec Hash');
      expect(cardMsg.text).not.toContain(challenge1.challenge_id);
      expect(cardMsg.reply_markup?.inline_keyboard.flat().map((button) => button.text)).toEqual([
        '✅ Aprovar',
        '❌ Recusar',
      ]);
      expect(cardMsg.text).not.toContain('ghp_1234567890');
      expect(cardMsg.text).not.toContain('```');
      for (const row of cardMsg.reply_markup?.inline_keyboard ?? []) {
        for (const btn of row) {
          expect(Buffer.byteLength(btn.callback_data, 'utf8')).toBeLessThanOrEqual(64);
        }
      }

      // Unauthorized user / group chat attempting to approve MUST be ignored
      api.enqueueUpdates({
        update_id: 10,
        callback_query: {
          id: 'cq-unauth',
          from: { id: 999999 },
          message: {
            message_id: cardMsg.message_id,
            date: 1,
            chat: { id: 9001, type: 'private' },
          },
          data: `p:${challenge1.challenge_id}:ok`,
        },
      });
      await bot.pollOnce();
      expect(repo.getPlanApprovalChallenge(challenge1.challenge_id)?.status).toBe('OPEN');
      expect(repo.listPlans()).toHaveLength(0);

      // Authorized user taps Approve -> atomic CAS approves & imports plan + runs; duplicate tap is no-op
      api.enqueueUpdates(
        {
          update_id: 11,
          callback_query: {
            id: 'cq-ok-1',
            from: { id: 9001 },
            message: {
              message_id: cardMsg.message_id,
              date: 2,
              chat: { id: 9001, type: 'private' },
            },
            data: `p:${challenge1.challenge_id}:ok`,
          },
        },
        {
          update_id: 12,
          callback_query: {
            id: 'cq-ok-dup',
            from: { id: 9001 },
            message: {
              message_id: cardMsg.message_id,
              date: 3,
              chat: { id: 9001, type: 'private' },
            },
            data: `p:${challenge1.challenge_id}:ok`,
          },
        },
      );
      await bot.pollOnce();
      expect(repo.getPlanApprovalChallenge(challenge1.challenge_id)?.status).toBe('APPROVED');
      expect(repo.getPlan('plan-tg-approve')?.status).toBe('APPROVED');
      expect(repo.listTaskRuns('plan-tg-approve')).toHaveLength(2);
      expect(api.editedMessages.length).toBe(1);
      expect(api.editedMessages[0]!.reply_markup?.inline_keyboard).toEqual([]);

      // Plan 2: explicit Deny -> DENIED, zero plans/runs created
      const plan2 = makeSimplePlan('/tmp/repo-p2', baseSha, 'plan-tg-deny');
      const lint2 = lintPlanSpec(plan2);
      const challenge2 = repo.createPlanApprovalChallenge({
        planId: lint2.plan!.plan_id,
        specHash: lint2.spec_hash!,
        requiredChannel: 'telegram',
        specJson: JSON.stringify(lint2.plan!),
        taskRisksJson: JSON.stringify(lint2.task_risks),
        expiresAt: new Date(clockMs + 72 * 60 * 60 * 1000).toISOString(),
        nowIso: new Date(clockMs).toISOString(),
      });
      await bot.sendPendingPlanApprovalCards();
      api.enqueueUpdates({
        update_id: 13,
        callback_query: {
          id: 'cq-deny',
          from: { id: 9001 },
          message: {
            message_id: api.sentMessages[1]!.message_id,
            date: 4,
            chat: { id: 9001, type: 'private' },
          },
          data: `p:${challenge2.challenge_id}:no`,
        },
      });
      await bot.pollOnce();
      expect(repo.getPlanApprovalChallenge(challenge2.challenge_id)?.status).toBe('DENIED');
      expect(repo.getPlan('plan-tg-deny')).toBeNull();

      // Plan 3: boot resend after 25h, then expiry after 72h = explicit DENY (SEC-007)
      const plan3 = makeSimplePlan('/tmp/repo-p3', baseSha, 'plan-tg-expire');
      const lint3 = lintPlanSpec(plan3);
      const challenge3 = repo.createPlanApprovalChallenge({
        planId: lint3.plan!.plan_id,
        specHash: lint3.spec_hash!,
        requiredChannel: 'telegram',
        specJson: JSON.stringify(lint3.plan!),
        taskRisksJson: JSON.stringify(lint3.task_risks),
        expiresAt: new Date(clockMs + 72 * 60 * 60 * 1000).toISOString(),
        nowIso: new Date(clockMs).toISOString(),
      });
      await bot.sendPendingPlanApprovalCards();
      clockMs += 25 * 60 * 60 * 1000;
      const resend = await bot.onBootResendStalePlanApprovalCards();
      expect(resend.resentChallengeIds).toEqual([challenge3.challenge_id]);

      clockMs += 50 * 60 * 60 * 1000;
      const expired = await bot.sweepExpiredPlanApprovals();
      expect(expired.map((e) => e.challenge_id)).toEqual(
        expect.arrayContaining([challenge3.challenge_id, interactiveChallenge.challenge_id]),
      );
      expect(repo.getPlanApprovalChallenge(challenge3.challenge_id)?.status).toBe('EXPIRED');
      expect(repo.getPlanApprovalChallenge(challenge3.challenge_id)?.last_deny_cause).toBe(
        'timeout_expired_deny',
      );
      expect(repo.getPlan('plan-tg-expire')).toBeNull();
    } finally {
      handle.close();
    }
  });

  it('sends immediate, friendly, deduplicated Portuguese notifications on APPROVED, BLOCKED_ON_HUMAN, and FAILED_TERMINAL transitions', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-tg-status-'));
    tempDirs.push(root);
    const handle = openOrchestratorDb({ dbPath: path.join(root, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const api = new FakeTelegramBotApiClient();
      const bot = new TelegramHitlBot({
        repo,
        api,
        allowedUserId: 777,
        allowedPrivateChatId: 777,
      });

      // Template rendering strips internal tokens, hashes, and secrets
      const fakeSecret = `ghp_${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'}`;
      const blockedText = renderRunStatusNotification({
        state: 'BLOCKED_ON_HUMAN',
        planId: 'plan-foco',
        taskId: 't1',
        projectTitle: 'foco-cli',
        taskTitle: `Ajustar foco [BLOCKED_ON_HUMAN] ${'a'.repeat(40)} ${fakeSecret}`,
        blockedReason: 'Repeated identical CLI_ERROR (3 consecutive failures): boom',
      });
      expect(blockedText).toContain('⏸ Tarefa pausada');
      expect(blockedText).toContain('Foco CLI · Ajustar foco');
      expect(blockedText).toContain('Motivo: falha repetida na execução');
      for (const forbidden of [
        '[BLOCKED_ON_HUMAN]',
        'BLOCKED_ON_HUMAN',
        'CLI_ERROR',
        'a'.repeat(40),
        fakeSecret,
      ]) {
        expect(blockedText).not.toContain(forbidden);
      }

      const approvedText = renderRunStatusNotification({
        state: 'APPROVED',
        planId: 'plan-foco',
        taskId: 't1',
        projectTitle: 'foco-cli',
        taskTitle: 'Adicionar comando de foco',
      });
      expect(approvedText).toContain('✅ Tarefa concluída');
      expect(approvedText).toContain('Foco CLI · Adicionar comando de foco');

      const failedText = renderRunStatusNotification({
        state: 'FAILED_TERMINAL',
        planId: 'plan-foco',
        taskId: 't1',
        projectTitle: 'foco-cli',
        taskTitle: 'Corrigir testes',
        blockedReason: 'Budget exhausted (repair=3/3)',
      });
      expect(failedText).toContain('❌ Tarefa encerrada sem conclusão');
      expect(failedText).toContain('Motivo: limite de tentativas atingido');

      const envBlockedText = renderRunStatusNotification({
        state: 'BLOCKED_ON_HUMAN',
        planId: 'plan-foco',
        taskId: 't1',
        projectTitle: 'foco-cli',
        taskTitle: 'Rodar verificador',
        blockedReason:
          '[ENVIRONMENT_ERROR:ENOENT_BINARY] spawn codex ENOENT | Conserto: Instale o binário ausente no PATH do daemon e valide com orch doctor.',
      });
      expect(envBlockedText).toContain('⏸ Tarefa pausada');
      expect(envBlockedText).toContain('Motivo: ferramenta ausente no ambiente do daemon');
      expect(envBlockedText).toContain('Sugestão: Instale o binário ausente no PATH do daemon');
      expect(envBlockedText).not.toContain('ENVIRONMENT_ERROR');
      expect(envBlockedText).not.toContain('BLOCKED_ON_HUMAN');

      // Seed an older pre-boot run that should NOT be spammed when sinceEventSeq watermark is used
      const oldLint = lintPlanSpec(makeSimplePlan('/tmp/old-project', 'a'.repeat(40), 'plan-old'));
      const oldRun = repo.importPlan(oldLint.plan!, oldLint.spec_hash!, oldLint.task_risks)
        .runs[0]!;
      repo.transitionTaskRun({
        runId: oldRun.run_id,
        toState: 'BLOCKED_ON_HUMAN',
        eventType: 'test.old_blocked',
        updates: { blocked_reason: 'CLI_ERROR: old failure' },
      });
      const bootEventSeq = repo.getLatestEventSeq();

      // New run enters BLOCKED_ON_HUMAN after boot
      const newLint = lintPlanSpec(makeSimplePlan('/tmp/foco-app', 'b'.repeat(40), 'plan-foco'));
      const [run1, run2] = repo.importPlan(
        newLint.plan!,
        newLint.spec_hash!,
        newLint.task_risks,
      ).runs;
      repo.transitionTaskRun({
        runId: run1!.run_id,
        toState: 'BLOCKED_ON_HUMAN',
        eventType: 'attempt.repeated_cli_error_blocked',
        updates: {
          blocked_reason: 'Repeated identical CLI_ERROR (3 consecutive failures): failed',
        },
      });

      const firstNotify = await bot.notifyRunStatus(run1!.run_id);
      expect(firstNotify.sent).toBe(true);
      expect(api.sentMessages).toHaveLength(1);
      expect(api.sentMessages[0]!.text).toContain('⏸ Tarefa pausada');
      expect(api.sentMessages[0]!.text).not.toContain('CLI_ERROR');
      expect(api.sentMessages[0]!.text).not.toContain('BLOCKED_ON_HUMAN');

      // Duplicate calls for the SAME transition are deduplicated
      const dupNotify = await bot.notifyRunStatus(run1!.run_id);
      expect(dupNotify).toMatchObject({ sent: false, reason: 'duplicate' });
      const sweep1 = await bot.sendPendingRunStatusNotifications({ sinceEventSeq: bootEventSeq });
      expect(sweep1.sentRunIds).toEqual([]);
      expect(api.sentMessages).toHaveLength(1);

      // Resuming and entering BLOCKED_ON_HUMAN again IS a new transition -> notifies once more
      repo.transitionTaskRun({
        runId: run1!.run_id,
        toState: 'RETRY_QUEUED',
        eventType: 'run.resume_requested',
        updates: { blocked_reason: null },
      });
      repo.transitionTaskRun({
        runId: run1!.run_id,
        toState: 'BLOCKED_ON_HUMAN',
        eventType: 'attempt.blocked_on_human',
        updates: { blocked_reason: 'AUTH_ERROR: unauthorized' },
      });
      const secondNotify = await bot.notifyRunStatus(run1!.run_id);
      expect(secondNotify.sent).toBe(true);
      expect(api.sentMessages).toHaveLength(2);
      expect(api.sentMessages[1]!.text).toContain('Motivo: login expirado');

      // A BLOCKED_ON_HUMAN run with an OPEN interactive Decision card is NOT double-notified
      openBlockedDecision(repo, run2!.run_id);
      const decisionCovered = await bot.notifyRunStatus(run2!.run_id);
      expect(decisionCovered).toMatchObject({ sent: false, reason: 'covered_by_decision_card' });
      expect(api.sentMessages).toHaveLength(2);
    } finally {
      handle.close();
    }
  });

  it('renders actionable pause buttons (Tentar de novo, Pular card, Abortar), handles callbacks idempotently, and formats final completed plan card with PR + up to 3 memory candidates', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-tg-actions-'));
    tempDirs.push(dir);
    const handle = openOrchestratorDb({ dbPath: path.join(dir, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const api = new FakeTelegramBotApiClient();
      const bot = new TelegramHitlBot({
        repo,
        api,
        allowedUserId: 1001,
        allowedPrivateChatId: 1001,
      });

      const lint = lintPlanSpec(
        makeSimplePlan('/tmp/app-cards', 'c'.repeat(40), 'plan-tg-actions'),
      );
      const [run1, run2] = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks).runs;

      // 1. Pause card includes 3 actionable buttons + preserved local branch info
      repo.transitionTaskRun({
        runId: run1!.run_id,
        toState: 'BLOCKED_ON_HUMAN',
        eventType: 'attempt.blocked_on_human',
        updates: { blocked_reason: 'Repeated identical CLI_ERROR: timeout' },
      });

      const sentPause = await bot.notifyRunStatus(run1!.run_id);
      expect(sentPause.sent).toBe(true);
      const pauseMsg = api.sentMessages[0]!;
      expect(pauseMsg.text).toContain('⏸ Tarefa pausada');
      expect(pauseMsg.text).toContain('Preservado:');
      expect(pauseMsg.text).not.toContain('BLOCKED_ON_HUMAN');
      expect(pauseMsg.text).not.toContain('CLI_ERROR');
      const buttons = pauseMsg.reply_markup!.inline_keyboard.flat();
      expect(buttons.map((b) => b.text)).toEqual([
        '🔄 Tentar de novo',
        '⏭ Pular card',
        '🛑 Abortar',
      ]);
      for (const btn of buttons) {
        expect(Buffer.byteLength(btn.callback_data, 'utf8')).toBeLessThanOrEqual(
          MAX_TELEGRAM_CALLBACK_BYTES,
        );
      }

      // 2. Clicking "Tentar de novo" transitions BLOCKED_ON_HUMAN -> RETRY_QUEUED and clears buttons
      api.enqueueUpdates({
        update_id: 501,
        callback_query: {
          id: 'cq-retry-1',
          from: { id: 1001, is_bot: false, username: 'owner' },
          message: {
            message_id: pauseMsg.message_id,
            date: 1700000000,
            chat: { id: 1001, type: 'private' },
            text: pauseMsg.text,
          },
          data: encodeRunActionCallbackData(run1!.run_id, 'retry'),
        },
      });
      await bot.pollOnce();
      expect(repo.getTaskRun(run1!.run_id)?.state).toBe('RETRY_QUEUED');
      expect(api.editedMessages.at(-1)?.reply_markup?.inline_keyboard).toEqual([]);

      // Duplicate click on old button is idempotent (no-op)
      api.enqueueUpdates({
        update_id: 502,
        callback_query: {
          id: 'cq-retry-dup',
          from: { id: 1001, is_bot: false, username: 'owner' },
          message: {
            message_id: pauseMsg.message_id,
            date: 1700000001,
            chat: { id: 1001, type: 'private' },
            text: pauseMsg.text,
          },
          data: encodeRunActionCallbackData(run1!.run_id, 'retry'),
        },
      });
      await bot.pollOnce();
      expect(api.answeredCallbacks.at(-1)?.text).toContain('já foi processada');

      // 3. Clicking "Pular card" cancels ONLY run1 while independent run2 stays QUEUED
      repo.transitionTaskRun({
        runId: run1!.run_id,
        toState: 'BLOCKED_ON_HUMAN',
        eventType: 'attempt.blocked_again',
        updates: { blocked_reason: 'AUTH_ERROR: expired' },
      });
      api.enqueueUpdates({
        update_id: 503,
        callback_query: {
          id: 'cq-skip-1',
          from: { id: 1001, is_bot: false, username: 'owner' },
          message: {
            message_id: 200,
            date: 1700000002,
            chat: { id: 1001, type: 'private' },
          },
          data: encodeRunActionCallbackData(run1!.run_id, 'skip'),
        },
      });
      await bot.pollOnce();
      expect(repo.getTaskRun(run1!.run_id)?.state).toBe('CANCELLED');
      expect(repo.getTaskRun(run2!.run_id)?.state).toBe('QUEUED');

      // 4. Clicking "Abortar" cancels remaining runs and marks plan CANCELLED
      repo.transitionTaskRun({
        runId: run2!.run_id,
        toState: 'BLOCKED_ON_HUMAN',
        eventType: 'attempt.blocked_run2',
        updates: { blocked_reason: 'CLI_ERROR: failed' },
      });
      api.enqueueUpdates({
        update_id: 504,
        callback_query: {
          id: 'cq-abort-1',
          from: { id: 1001, is_bot: false, username: 'owner' },
          message: {
            message_id: 201,
            date: 1700000003,
            chat: { id: 1001, type: 'private' },
          },
          data: encodeRunActionCallbackData(run2!.run_id, 'abort'),
        },
      });
      await bot.pollOnce();
      expect(repo.getTaskRun(run2!.run_id)?.state).toBe('CANCELLED');
      expect(repo.getPlan('plan-tg-actions')?.status).toBe('CANCELLED');

      // 5. Final completed plan card includes PR link, completed cards, and up to 3 memory candidates
      const finalCard = renderRunStatusCard({
        state: 'APPROVED',
        planId: 'plan-done',
        taskId: 'c2',
        projectTitle: 'meu-app',
        planCompleted: true,
        prUrl: 'https://github.com/example/meu-app/pull/42',
        completedCards: [
          { cardNumber: 1, title: 'Base de dados' },
          { cardNumber: 2, title: 'API HTTP' },
        ],
        memoryCandidates: ['Regra 1', 'Regra 2', 'Regra 3', 'Regra 4 ignorada'],
      });
      expect(finalCard.text).toContain('✅ Plano concluído');
      expect(finalCard.text).toContain('PR: https://github.com/example/meu-app/pull/42');
      expect(finalCard.text).toContain('- #1 Base de dados');
      expect(finalCard.text).toContain('- #2 API HTTP');
      expect(finalCard.text).toContain('Memórias sugeridas (em quarentena):');
      expect(finalCard.text).toContain('- Regra 3');
      expect(finalCard.text).not.toContain('Regra 4 ignorada');
      expect(finalCard.replyMarkup.inline_keyboard).toEqual([]);
    } finally {
      handle.close();
    }
  });

  it('preserves original pause reason in editMessageText on retry/skip/abort and warns when skip deadlocks dependent cards', async () => {
    // Direct template checks
    const skipDeadlockMsg = renderRunActionResolvedMessage({
      action: 'skip',
      projectTitle: 'meu-app',
      taskTitle: 'Base JSON',
      cardNumber: 1,
      originalReason: 'No permitted Maker with an eligible exogenous Checker (SEC-006)',
      hasRunnableRemainingCards: false,
      blockedDependentCardNumbers: [2, 3],
    });
    expect(skipDeadlockMsg.text).toMatch(/^Motivo da pausa: /);
    expect(skipDeadlockMsg.text.indexOf('Motivo da pausa:')).toBeLessThan(
      skipDeadlockMsg.text.indexOf('⏭ Card pulado'),
    );
    expect(skipDeadlockMsg.text).toContain('#2, #3');
    expect(skipDeadlockMsg.text).toContain('ficaram bloqueados');
    expect(skipDeadlockMsg.text).not.toContain('Cards independentes continuam executando');
    expect(skipDeadlockMsg.replyMarkup.inline_keyboard).toEqual([]);

    const skipIndependentMsg = renderRunActionResolvedMessage({
      action: 'skip',
      projectTitle: 'meu-app',
      taskTitle: 'Base JSON',
      cardNumber: 1,
      originalReason: 'AUTH_ERROR: expired',
      hasRunnableRemainingCards: true,
      blockedDependentCardNumbers: [],
    });
    expect(skipIndependentMsg.text).toContain('Motivo da pausa:');
    expect(skipIndependentMsg.text).toContain(
      'Cards independentes continuam executando normalmente.',
    );

    // End-to-end TelegramHitlBot callback check on dependent 3-card DAG (#1 -> #2, #3)
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-tg-reason-deadlock-'));
    tempDirs.push(dir);
    const handle = openOrchestratorDb({ dbPath: path.join(dir, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const api = new FakeTelegramBotApiClient();
      const bot = new TelegramHitlBot({
        repo,
        api,
        allowedUserId: 1001,
        allowedPrivateChatId: 1001,
      });

      const depPlan: PlanSpec = {
        schema_version: 1,
        plan_id: 'plan-tg-dep-deadlock',
        version: 1,
        repo_path: '/tmp/meu-app',
        base_ref: 'main',
        base_sha: 'd'.repeat(40),
        constraints: [],
        authorized_effects: [],
        tasks: [
          {
            id: '#1',
            title: 'Base JSON',
            objective: 'Base',
            non_goals: [],
            depends_on: [],
            touches_paths: ['foco.py'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'test', required: true }],
            authorized_effects: [],
            max_repair_attempts: 2,
            max_wall_minutes: 10,
            max_idle_minutes: 5,
            max_model_calls: 6,
          },
          {
            id: '#2',
            title: 'Resumo',
            objective: 'Resumo',
            non_goals: [],
            depends_on: ['#1'],
            touches_paths: ['foco.py'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'test', required: true }],
            authorized_effects: [],
            max_repair_attempts: 2,
            max_wall_minutes: 10,
            max_idle_minutes: 5,
            max_model_calls: 6,
          },
          {
            id: '#3',
            title: 'CSV',
            objective: 'CSV',
            non_goals: [],
            depends_on: ['#1'],
            touches_paths: ['foco.py'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'test', required: true }],
            authorized_effects: [],
            max_repair_attempts: 2,
            max_wall_minutes: 10,
            max_idle_minutes: 5,
            max_model_calls: 6,
          },
        ],
      };

      const lint = lintPlanSpec(depPlan);
      const [run1] = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks).runs;
      repo.transitionTaskRun({
        runId: run1!.run_id,
        toState: 'BLOCKED_ON_HUMAN',
        eventType: 'workers.ineligible',
        updates: {
          blocked_reason: 'No permitted Maker with an eligible exogenous Checker (SEC-006)',
        },
      });

      // Retry preserves original pause reason above "🔄 Nova tentativa enfileirada"
      api.enqueueUpdates({
        update_id: 701,
        callback_query: {
          id: 'cq-retry-reason',
          from: { id: 1001, is_bot: false, username: 'owner' },
          message: {
            message_id: 301,
            date: 1700000100,
            chat: { id: 1001, type: 'private' },
            text: '⏸ Tarefa pausada',
          },
          data: encodeRunActionCallbackData(run1!.run_id, 'retry'),
        },
      });
      await bot.pollOnce();
      const retryEdit = api.editedMessages.at(-1)!;
      expect(retryEdit.reply_markup?.inline_keyboard).toEqual([]);
      expect(retryEdit.text).toContain('Motivo da pausa:');
      expect(retryEdit.text.indexOf('Motivo da pausa:')).toBeLessThan(
        retryEdit.text.indexOf('🔄 Nova tentativa enfileirada'),
      );

      // Re-pause and click Skip -> preserves pause reason AND warns that #2, #3 are blocked
      repo.transitionTaskRun({
        runId: run1!.run_id,
        toState: 'BLOCKED_ON_HUMAN',
        eventType: 'workers.ineligible',
        updates: {
          blocked_reason: 'No permitted Maker with an eligible exogenous Checker (SEC-006)',
        },
      });
      api.enqueueUpdates({
        update_id: 702,
        callback_query: {
          id: 'cq-skip-deadlock',
          from: { id: 1001, is_bot: false, username: 'owner' },
          message: {
            message_id: 302,
            date: 1700000105,
            chat: { id: 1001, type: 'private' },
            text: '⏸ Tarefa pausada',
          },
          data: encodeRunActionCallbackData(run1!.run_id, 'skip'),
        },
      });
      await bot.pollOnce();
      const skipEdit = api.editedMessages.at(-1)!;
      expect(skipEdit.reply_markup?.inline_keyboard).toEqual([]);
      expect(skipEdit.text).toContain('Motivo da pausa:');
      expect(skipEdit.text.indexOf('Motivo da pausa:')).toBeLessThan(
        skipEdit.text.indexOf('⏭ Card pulado'),
      );
      expect(skipEdit.text).toContain('#2, #3');
      expect(skipEdit.text).toContain('ficaram bloqueados');
      expect(skipEdit.text).not.toContain('Cards independentes continuam executando');
      expect(api.answeredCallbacks.at(-1)?.text).toContain('cards dependentes ficaram bloqueados');
    } finally {
      handle.close();
    }
  });

  it('displays explicit 1-provider warning in Telegram plan approval card when checker_mode is same_provider_clean_session', () => {
    const singlePlan: PlanSpec = {
      ...makeSimplePlan('/tmp/meu-app', 'e'.repeat(40), 'plan-single-mode-tg'),
      checker_mode: 'same_provider_clean_session',
    };
    const card = renderPlanApprovalCard({
      challengeId: 'chl_single_01',
      planId: singlePlan.plan_id,
      specHash: `sha256:${'a'.repeat(64)}`,
      expiresAt: '2026-12-27T00:00:00.000Z',
      plan: singlePlan,
      providers: ['agy'],
    });
    expect(card.text).toContain(
      '⚠ Modo 1 provedor (agy): Checker em sessão limpa, sem provedor exógeno',
    );

    const exoCard = renderPlanApprovalCard({
      challengeId: 'chl_exo_01',
      planId: 'plan-exo-tg',
      specHash: `sha256:${'b'.repeat(64)}`,
      expiresAt: '2026-12-27T00:00:00.000Z',
      plan: makeSimplePlan('/tmp/meu-app', 'e'.repeat(40), 'plan-exo-tg'),
      providers: ['agy', 'Claude'],
    });
    expect(exoCard.text).not.toContain('Modo 1 provedor');
  });

  it('invokes onRunsCancelled callback when Telegram skip or abort cancels runs so daemon can prune worktrees', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-tg-cancel-hook-'));
    tempDirs.push(dir);
    const handle = openOrchestratorDb({ dbPath: path.join(dir, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const api = new FakeTelegramBotApiClient();
      const cancelledRunIds: string[] = [];
      const bot = new TelegramHitlBot({
        repo,
        api,
        allowedUserId: 1001,
        allowedPrivateChatId: 1001,
        onRunsCancelled: (runs) => {
          cancelledRunIds.push(...runs.map((r) => r.run_id));
        },
      });

      const lint = lintPlanSpec(makeSimplePlan('/tmp/app-cancel', 'f'.repeat(40), 'plan-tg-hook'));
      const [run1] = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks).runs;
      repo.transitionTaskRun({
        runId: run1!.run_id,
        toState: 'BLOCKED_ON_HUMAN',
        eventType: 'attempt.blocked_on_human',
        updates: {
          blocked_reason: 'CLI_ERROR: failed',
          worktree_path: '/tmp/fake-wt/run1',
        },
      });
      await bot.notifyRunStatus(run1!.run_id);
      const msg = api.sentMessages[0]!;
      const skipBtn = msg
        .reply_markup!.inline_keyboard.flat()
        .find((b) => b.text.includes('Pular'))!;

      api.enqueueUpdates({
        update_id: 9001,
        callback_query: {
          id: 'cb_skip_hook_1',
          from: { id: 1001, is_bot: false, username: 'owner' },
          data: skipBtn.callback_data,
          message: {
            message_id: msg.message_id,
            chat: { id: 1001, type: 'private' },
            date: 1_700_000_000,
            text: msg.text,
          },
        },
      });
      await bot.pollOnce();
      expect(cancelledRunIds).toEqual([run1!.run_id]);
    } finally {
      handle.close();
    }
  });
});
