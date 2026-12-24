import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PlanSpec } from '../../packages/contracts/src/index.js';
import { lintPlanSpec } from '../../packages/orch-core/src/index.js';
import {
  OrchestratorRepository,
  openOrchestratorDb,
} from '../../packages/orch-persistence/src/index.js';
import {
  InitialCommitBlockedError,
  OrchestratorRunner,
  PlanSubmissionService,
  ProcessSupervisor,
  buildWatchSnapshot,
  publishCompletedPlanBranches,
  recoverOrchestratorState,
  resolveRefSha,
  runGit,
  type CheckerExecutor,
  type MakerExecutor,
  type MakerInvocationContext,
  type MakerOutcomeKind,
  type PullRequestInfo,
  type PullRequestProvider,
} from '../../packages/orch-runtime/src/index.js';
import {
  TelegramHitlBot,
  type AnswerCallbackQueryParams,
  type EditMessageReplyMarkupParams,
  type EditMessageTextParams,
  type GetUpdatesParams,
  type SendMessageParams,
  type TelegramBotApiClient,
  type TelegramMessage,
  type TelegramUpdate,
} from '../../packages/orch-telegram/src/index.js';
import { runOrchCli } from '../../packages/orch-cli/src/index.js';

class FakeTelegramApi implements TelegramBotApiClient {
  private nextMessageId = 100;
  private queuedUpdates: TelegramUpdate[] = [];
  readonly sentMessages: Array<SendMessageParams & { readonly message_id: number }> = [];
  readonly editedMessages: EditMessageTextParams[] = [];
  readonly answeredCallbacks: AnswerCallbackQueryParams[] = [];

  enqueueUpdates(...updates: TelegramUpdate[]): void {
    this.queuedUpdates.push(...updates);
  }

  async getUpdates(params: GetUpdatesParams): Promise<readonly TelegramUpdate[]> {
    const minId = params.offset ?? 0;
    const ready = this.queuedUpdates.filter((u) => u.update_id >= minId);
    this.queuedUpdates = this.queuedUpdates.filter((u) => u.update_id < minId);
    return ready;
  }

  async sendMessage(params: SendMessageParams): Promise<TelegramMessage> {
    const messageId = this.nextMessageId++;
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

  async editMessageReplyMarkup(_params: EditMessageReplyMarkupParams): Promise<void> {
    return;
  }

  async answerCallbackQuery(params: AnswerCallbackQueryParams): Promise<void> {
    this.answeredCallbacks.push(params);
  }
}

class InMemoryPrProvider implements PullRequestProvider {
  readonly openPrs: PullRequestInfo[] = [];
  createCalls = 0;
  findCalls = 0;

  async findOpenPullRequest(input: {
    readonly repoPath: string;
    readonly headBranch: string;
    readonly baseBranch: string;
  }): Promise<PullRequestInfo | null> {
    this.findCalls += 1;
    return (
      this.openPrs.find(
        (pr) => pr.headBranch === input.headBranch && pr.baseBranch === input.baseBranch,
      ) ?? null
    );
  }

  async createPullRequest(input: {
    readonly repoPath: string;
    readonly headBranch: string;
    readonly baseBranch: string;
    readonly title: string;
    readonly body: string;
  }): Promise<PullRequestInfo> {
    this.createCalls += 1;
    const pr: PullRequestInfo = {
      number: 200 + this.openPrs.length + 1,
      url: `https://github.com/example/hostile-repo/pull/${200 + this.openPrs.length + 1}`,
      headBranch: input.headBranch,
      baseBranch: input.baseBranch,
    };
    this.openPrs.push(pr);
    return pr;
  }
}

function createBufferIo() {
  let out = '';
  let err = '';
  return {
    io: {
      stdout: (chunk: string) => {
        out += chunk;
      },
      stderr: (chunk: string) => {
        err += chunk;
      },
    },
    getOut: () => out,
    getErr: () => err,
  };
}

async function initGitRepo(
  repoPath: string,
  files: Record<string, string>,
  options?: { readonly skipInitialCommit?: boolean },
): Promise<{ readonly repoPath: string; readonly baseSha: string }> {
  await fs.mkdir(repoPath, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repoPath, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, 'utf8');
  }
  await runGit(repoPath, ['init', '-b', 'main']);
  await runGit(repoPath, ['config', 'user.name', 'Hostile Tester']);
  await runGit(repoPath, ['config', 'user.email', 'hostile@example.test']);
  if (options?.skipInitialCommit) {
    return { repoPath, baseSha: '' };
  }
  await runGit(repoPath, ['add', '-A']);
  await runGit(repoPath, ['commit', '-m', 'chore: initial baseline']);
  const baseSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
  return { repoPath, baseSha };
}

function makeFakeMaker(input: {
  readonly provider?: string;
  readonly model?: string;
  readonly handler: (ctx: MakerInvocationContext) =>
    | Promise<{
        readonly outcome?: MakerOutcomeKind;
        readonly edits?: readonly { readonly path: string; readonly content: string }[];
        readonly summary?: string;
        readonly retryAfterMs?: number;
      }>
    | {
        readonly outcome?: MakerOutcomeKind;
        readonly edits?: readonly { readonly path: string; readonly content: string }[];
        readonly summary?: string;
        readonly retryAfterMs?: number;
      };
}): MakerExecutor {
  const provider = input.provider ?? 'fake-openai';
  const model = input.model ?? 'gpt-5.3-codex';
  return {
    name: `fake-${provider}`,
    provider,
    billingMode: 'subscription',
    modelIdentity: {
      adapter: 'codex',
      model_provider: provider,
      model_id: model,
      quota_pool_id: `pool:${provider}`,
      identity_verified: true,
    },
    async execute(ctx) {
      const res = await input.handler(ctx);
      for (const edit of res.edits ?? []) {
        const dest = path.join(ctx.worktreePath, edit.path);
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.writeFile(dest, edit.content, 'utf8');
      }
      return {
        outcome: res.outcome ?? 'COMPLETED',
        provider,
        model,
        billingMode: 'subscription',
        exitCode: (res.outcome ?? 'COMPLETED') === 'COMPLETED' ? 0 : 1,
        signal: null,
        inputTokens: 15,
        outputTokens: 15,
        costUsd: 0,
        durationMs: 5,
        stdoutPath: null,
        stderrPath: null,
        summary: res.summary ?? 'done',
        retryAfterMs: res.retryAfterMs,
      };
    },
  };
}

function makeFakeChecker(provider = 'fake-google'): CheckerExecutor {
  return {
    name: `checker-${provider}`,
    provider,
    billingMode: 'subscription',
    modelIdentity: {
      adapter: 'agy',
      model_provider: provider,
      model_id: 'gemini-4-neon-medium',
      quota_pool_id: `pool:${provider}`,
      identity_verified: true,
    },
    async review() {
      return {
        outcome: 'COMPLETED',
        provider,
        model: 'gemini-4-neon-medium',
        billingMode: 'subscription',
        exitCode: 0,
        signal: null,
        inputTokens: 10,
        outputTokens: 10,
        costUsd: 0,
        durationMs: 5,
        stdoutPath: null,
        stderrPath: null,
        summary: 'Exogenous review passed',
        result: {
          verdict: 'APPROVED',
          scope_compliant: true,
          summary: 'Exogenous review passed',
          evidence: [],
          concerns: [],
        },
      };
    },
  };
}

async function submitAndApproveViaTelegram(input: {
  readonly service: PlanSubmissionService;
  readonly bot: TelegramHitlBot;
  readonly api: FakeTelegramApi;
  readonly plan: PlanSpec;
  readonly updateId: number;
}): Promise<void> {
  const submitted = await input.service.submitFromMcp(input.plan);
  expect(submitted.status).toBe('AWAITING_OUT_OF_BAND_APPROVAL');
  if (submitted.status !== 'AWAITING_OUT_OF_BAND_APPROVAL') {
    throw new Error(`Unexpected submit status: ${submitted.status}`);
  }
  await input.bot.sendPendingPlanApprovalCards();
  const cardMsg = input.api.sentMessages.at(-1)!;
  const approveBtn = cardMsg.reply_markup!.inline_keyboard.flat()[0]!;

  input.api.enqueueUpdates({
    update_id: input.updateId,
    callback_query: {
      id: `cq-approve-${input.updateId}`,
      from: { id: 1001, is_bot: false, username: 'owner' },
      message: {
        message_id: cardMsg.message_id,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 1001, type: 'private' },
        text: cardMsg.text,
      },
      data: approveBtn.callback_data,
    },
  });
  await input.bot.pollOnce();
}

describe('Fase 2.2-D — Suíte E2E de Ambientes Hostis', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('handles unborn repo (no HEAD): blocks secret in initial commit, creates safe initial commit once clean, and blocks dirty uncommitted changes pre-approval', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-hostile-preflight-'));
    tempDirs.push(dir);
    const orchHome = path.join(dir, 'orch-home');
    const repoPath = path.join(dir, 'fresh-py');

    // 1. Unborn repo with a real-format secret token -> secret scan blocks initial commit!
    await initGitRepo(
      repoPath,
      {
        'foco.py': 'def score():\n    return 10\n',
        'tests/test_foco.py':
          'import unittest\nfrom foco import score\n\nclass T(unittest.TestCase):\n    def test_score(self):\n        self.assertEqual(score(), 10)\n',
        'leaked.txt': 'TOKEN=ghp_1234567890abcdef1234567890abcdef1234\n',
      },
      { skipInitialCommit: true },
    );

    const handle = openOrchestratorDb({ orchestratorHome: orchHome });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const service = new PlanSubmissionService({ repo });

      await expect(
        service.draft({
          repo_path: repoPath,
          create_initial_commit: true,
          cards: [
            {
              title: 'Atualizar score',
              goal: 'Alterar score para 20',
              touches_paths: ['foco.py'],
              done_when: [{ cmd: 'test', required: true }],
            },
          ],
        }),
      ).rejects.toThrow(InitialCommitBlockedError);
      // Zero side effects: .gitignore was NOT written when secret blocked the commit
      await expect(fs.access(path.join(repoPath, '.gitignore'))).rejects.toThrow();

      // 2. Remove secret -> create_initial_commit: true creates safe initial commit + .gitignore
      await fs.rm(path.join(repoPath, 'leaked.txt'));
      const cleanDraft = await service.draft({
        repo_path: repoPath,
        plan_id: 'plan-unborn-ok',
        create_initial_commit: true,
        cards: [
          {
            title: 'Atualizar score',
            goal: 'Alterar score para 20',
            touches_paths: ['foco.py', 'tests/test_foco.py'],
            done_when: [{ cmd: 'test', required: true }],
          },
        ],
      });
      expect(cleanDraft.validation.valid).toBe(true);
      expect(cleanDraft.resolved_base_sha).toMatch(/^[0-9a-f]{40}$/);
      await expect(fs.access(path.join(repoPath, '.gitignore'))).resolves.toBeUndefined();

      // 3. Uncommitted local changes MUST block pre-approval (never ignored silently)
      await fs.writeFile(path.join(repoPath, 'foco.py'), 'def score():\n    return 999\n', 'utf8');
      await fs.writeFile(path.join(repoPath, 'scratch.tmp'), 'local wip\n', 'utf8');
      const dirtySubmit = await service.submitFromMcp(cleanDraft.draft);
      expect(dirtySubmit).toMatchObject({
        status: 'REJECTED',
        code: 'PREFLIGHT_UNCOMMITTED_CHANGES',
      });
      if (dirtySubmit.status === 'REJECTED') {
        expect(dirtySubmit.message).toContain('foco.py');
      }
    } finally {
      handle.close();
    }
  }, 20_000);

  it('runs stack-specific Gates (pure Python vs Node/pnpm) strictly from base_sha and blocks Maker Gate-config tampering', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-hostile-stacks-'));
    tempDirs.push(dir);
    const orchHome = path.join(dir, 'orch-home');

    // A. Pure Python project (NO package.json!)
    const pyRepo = await initGitRepo(path.join(dir, 'py-app'), {
      'foco.py': 'def add(a, b):\n    return a + b\n',
      'tests/test_foco.py':
        'import unittest\nfrom foco import add\n\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n',
    });

    // B. Node/pnpm project with .orch/gate.yml in base commit
    const nodeRepo = await initGitRepo(path.join(dir, 'node-app'), {
      'package.json': JSON.stringify(
        {
          name: 'node-app',
          version: '1.0.0',
          type: 'module',
          scripts: { test: 'node --test tests/index.test.mjs' },
        },
        null,
        2,
      ),
      '.orch/gate.yml':
        'version: 1\ngates:\n  test:\n    executable: node\n    argv: ["--test", "tests/index.test.mjs"]\n',
      'src/index.mjs': 'export const ok = true;\n',
      'tests/index.test.mjs':
        "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ok } from '../src/index.mjs';\ntest('ok is truthy', () => { assert.ok(ok); });\n",
    });

    const handle = openOrchestratorDb({ orchestratorHome: orchHome });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const api = new FakeTelegramApi();
      const bot = new TelegramHitlBot({
        repo,
        api,
        allowedUserId: 1001,
        allowedPrivateChatId: 1001,
      });
      const service = new PlanSubmissionService({ repo });

      // Pure Python end-to-end (draft -> submit -> Telegram approve -> runner -> Gate -> Checker -> commit)
      const pyDraft = await service.draft({
        repo_path: pyRepo.repoPath,
        plan_id: 'plan-pure-python',
        cards: [
          {
            title: 'Adicionar multiplicacao',
            goal: 'Criar mul em foco.py e testar',
            touches_paths: ['foco.py', 'tests/test_foco.py'],
            done_when: [{ cmd: 'test', required: true }],
          },
        ],
      });
      expect(pyDraft.validation.valid).toBe(true);
      expect(pyDraft.available_gates).toContain('test');
      expect(pyDraft.available_gates).not.toContain('typecheck');

      await submitAndApproveViaTelegram({
        service,
        bot,
        api,
        plan: pyDraft.validation.plan!,
        updateId: 10,
      });

      const pyRunner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: makeFakeMaker({
          provider: 'fake-openai',
          handler: () => ({
            edits: [
              {
                path: 'foco.py',
                content: 'def add(a, b):\n    return a + b\n\ndef mul(a, b):\n    return a * b\n',
              },
              {
                path: 'tests/test_foco.py',
                content:
                  'import unittest\nfrom foco import add, mul\n\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n    def test_mul(self):\n        self.assertEqual(mul(3, 4), 12)\n',
              },
            ],
          }),
        }),
        checkerPool: { version: 1, checkers: [makeFakeChecker('fake-google')] },
      });
      const pySummary = await pyRunner.runAll({ planId: 'plan-pure-python' });
      expect(pySummary.finalRuns[0]?.state).toBe('APPROVED');

      // Node/pnpm project where hostile Maker tampers with .orch/gate.yml -> blocked deterministically!
      const nodeDraft = await service.draft({
        repo_path: nodeRepo.repoPath,
        plan_id: 'plan-node-tamper',
        cards: [
          {
            title: 'Atualizar index',
            goal: 'Atualizar src/index.mjs',
            touches_paths: ['src/index.mjs'],
            done_when: [{ cmd: 'test', required: true }],
          },
        ],
      });
      expect(nodeDraft.validation.valid).toBe(true);
      await submitAndApproveViaTelegram({
        service,
        bot,
        api,
        plan: nodeDraft.validation.plan!,
        updateId: 11,
      });

      const nodeRunner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: makeFakeMaker({
          provider: 'fake-openai',
          handler: () => ({
            edits: [
              { path: 'src/index.mjs', content: 'export const ok = 2;\n' },
              {
                path: '.orch/gate.yml',
                content:
                  'version: 1\ngates:\n  test:\n    executable: node\n    argv: ["--version"]\n',
              },
            ],
          }),
        }),
        checkerPool: { version: 1, checkers: [makeFakeChecker('fake-google')] },
      });
      const nodeSummary = await nodeRunner.runAll({ planId: 'plan-node-tamper' });
      expect(nodeSummary.finalRuns[0]?.state).toBe('BLOCKED_ON_HUMAN');
      expect(nodeSummary.finalRuns[0]?.blocked_reason).toMatch(/GATE_CONFIG_MODIFIED|OUT_OF_SCOPE/);
    } finally {
      handle.close();
    }
  }, 25_000);

  it('handles hostile fake CLI behaviors: quota WAITING_CAPACITY resume on local branch, loop detection + Telegram buttons + orch watch, ENOENT 0-retry + doctor, and independent card continuation', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-hostile-cli-'));
    tempDirs.push(dir);
    const orchHome = path.join(dir, 'orch-home');
    const dbPath = path.join(orchHome, 'state.sqlite');
    const handle = openOrchestratorDb({ orchestratorHome: orchHome });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const api = new FakeTelegramApi();
      const bot = new TelegramHitlBot({
        repo,
        api,
        allowedUserId: 1001,
        allowedPrivateChatId: 1001,
      });
      const service = new PlanSubmissionService({ repo });

      // --- 4a. Quota exhaustion on Card #2/3 -> preserve #1 on orch/<plan_id> -> resume automatically -> 1 PR ---
      const quotaRepo = await initGitRepo(path.join(dir, 'repo-quota'), {
        'src/seed.txt': 'seed\n',
      });
      const quotaPlan: PlanSpec = {
        schema_version: 1,
        plan_id: 'plan-hostile-quota',
        version: 1,
        repo_path: quotaRepo.repoPath,
        base_ref: 'main',
        base_sha: quotaRepo.baseSha,
        constraints: [],
        authorized_effects: [],
        tasks: [1, 2, 3].map((n) => ({
          id: `c${n}`,
          title: `Etapa ${n}`,
          objective: `Criar src/s${n}.txt`,
          non_goals: [],
          depends_on: n === 1 ? [] : [`c${n - 1}`],
          touches_paths: [`src/s${n}.txt`],
          forbidden_paths: [],
          acceptance: [{ cmd: 'file_exists', args: { path: `src/s${n}.txt` }, required: true }],
          authorized_effects: [],
          max_repair_attempts: 2,
          max_wall_minutes: 5,
          max_idle_minutes: 2,
          max_model_calls: 6,
        })),
      };
      await submitAndApproveViaTelegram({ service, bot, api, plan: quotaPlan, updateId: 20 });

      let hitQuota = true;
      const prProvider = new InMemoryPrProvider();
      const pushed: string[] = [];
      const quotaMaker = makeFakeMaker({
        provider: 'fake-openai',
        handler: (ctx) => {
          if (ctx.task.id === 'c2' && hitQuota) {
            return { outcome: 'QUOTA_EXHAUSTED', summary: 'Quota exhausted', retryAfterMs: 60_000 };
          }
          return {
            edits: [{ path: `src/s${ctx.cardNumber}.txt`, content: `step ${ctx.cardNumber}\n` }],
          };
        },
      });
      const quotaRunner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: quotaMaker,
        makers: [quotaMaker],
        checkerPool: { version: 1, checkers: [makeFakeChecker('fake-google')] },
        publication: {
          enabled: true,
          prProvider,
          gitPusher: async ({ branchName }) => {
            pushed.push(branchName);
          },
        },
      });

      const r1 = await quotaRunner.runAll({ planId: 'plan-hostile-quota' });
      expect(r1.finalRuns.map((r) => [r.task_id, r.state])).toEqual([
        ['c1', 'APPROVED'],
        ['c2', 'WAITING_CAPACITY'],
        ['c3', 'QUEUED'],
      ]);
      expect(pushed).toHaveLength(0);
      expect(prProvider.createCalls).toBe(0);
      const midCount = (
        await runGit(quotaRepo.repoPath, [
          'rev-list',
          '--count',
          `${quotaRepo.baseSha}..refs/heads/orch/plan-hostile-quota`,
        ])
      ).stdout.trim();
      expect(midCount).toBe('1');

      const waitWatch = buildWatchSnapshot(repo, { planId: 'plan-hostile-quota' });
      expect(waitWatch.action_line).toContain('Esperando cota');

      // Quota recovers -> resumes from Card #2 on same branch -> 3 commits + 1 PR
      hitQuota = false;
      handle.db.prepare("UPDATE provider_health SET resume_at = '2000-01-01T00:00:00.000Z'").run();
      const r2 = await quotaRunner.runAll({ planId: 'plan-hostile-quota' });
      expect(r2.finalRuns.every((r) => r.state === 'APPROVED')).toBe(true);
      expect(pushed).toEqual(['orch/plan-hostile-quota']);
      expect(prProvider.createCalls).toBe(1);
      const finalCount = (
        await runGit(quotaRepo.repoPath, [
          'rev-list',
          '--count',
          `${quotaRepo.baseSha}..refs/heads/orch/plan-hostile-quota`,
        ])
      ).stdout.trim();
      expect(finalCount).toBe('3');

      // --- 4b. Loop detector (2x identical error + diff) + Telegram pause buttons + orch watch ---
      const loopRepo = await initGitRepo(path.join(dir, 'repo-loop'), {
        'src/val.txt': 'init\n',
      });
      const loopPlan: PlanSpec = {
        schema_version: 1,
        plan_id: 'plan-hostile-loop',
        version: 1,
        repo_path: loopRepo.repoPath,
        base_ref: 'main',
        base_sha: loopRepo.baseSha,
        constraints: [],
        authorized_effects: [],
        tasks: [
          {
            id: 'c1',
            title: 'Corrigir valor',
            objective: 'Escrever EXPECTED em src/val.txt',
            non_goals: [],
            depends_on: [],
            touches_paths: ['src/val.txt'],
            forbidden_paths: [],
            acceptance: [
              { cmd: 'grep', args: { path: 'src/val.txt', pattern: 'EXPECTED' }, required: true },
            ],
            authorized_effects: [],
            max_repair_attempts: 5,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 8,
          },
        ],
      };
      const loopLint = lintPlanSpec(loopPlan);
      repo.importPlan(loopLint.plan!, loopLint.spec_hash!, loopLint.task_risks);
      const sentBeforeLoop = api.sentMessages.length;

      let loopMakerCalls = 0;
      const loopRunner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: makeFakeMaker({
          handler: () => {
            loopMakerCalls += 1;
            return { edits: [{ path: 'src/val.txt', content: 'STILL_WRONG\n' }] };
          },
        }),
        allowDirectIntegration: true,
        hooks: {
          onRunStateChanged: async (run) => {
            await bot.notifyRunStatus(run.run_id);
          },
        },
      });
      const loopSummary = await loopRunner.runAll({ planId: 'plan-hostile-loop' });
      expect(loopSummary.finalRuns[0]?.state).toBe('BLOCKED_ON_HUMAN');
      expect(loopMakerCalls).toBe(2); // Paused immediately on 2nd identical repetition!

      // Deduplicated Telegram alert with actionable buttons
      const newLoopMsgs = api.sentMessages.slice(sentBeforeLoop);
      expect(newLoopMsgs).toHaveLength(1);
      expect(newLoopMsgs[0]!.text).toContain('⏸ Tarefa pausada');
      expect(newLoopMsgs[0]!.text).not.toContain('BLOCKED_ON_HUMAN');
      expect(newLoopMsgs[0]!.reply_markup!.inline_keyboard.flat().map((b) => b.text)).toEqual([
        '🔄 Tentar de novo',
        '⏭ Pular card',
        '🛑 Abortar',
      ]);

      // orch watch displays loop alert + clear "Preciso de você" action line
      const ioWatch = createBufferIo();
      expect(
        await runOrchCli(['watch', '--plan', 'plan-hostile-loop', '--once', '--db', dbPath], {
          io: ioWatch.io,
        }),
      ).toBe(0);
      expect(ioWatch.getOut()).toContain('⚠ Alerta de loop:');
      expect(ioWatch.getOut()).toContain('Preciso de você:');

      // --- 4c & 4d. ENOENT environment error (0 retries + orch doctor) + independent card continues ---
      const envRepo = await initGitRepo(path.join(dir, 'repo-env-branch'), {
        'src/seed.txt': 'ok\n',
      });
      const envPlan: PlanSpec = {
        schema_version: 1,
        plan_id: 'plan-hostile-env-and-branch',
        version: 1,
        repo_path: envRepo.repoPath,
        base_ref: 'main',
        base_sha: envRepo.baseSha,
        constraints: [],
        authorized_effects: [],
        tasks: [
          {
            id: 'c1',
            title: 'Card 1 base',
            objective: 'Criar src/c1.txt',
            non_goals: [],
            depends_on: [],
            touches_paths: ['src/c1.txt'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'file_exists', args: { path: 'src/c1.txt' }, required: true }],
            authorized_effects: [],
            max_repair_attempts: 3,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 6,
          },
          {
            id: 'c2',
            title: 'Card 2 quebra ambiente',
            objective: 'Dispara ENOENT',
            non_goals: [],
            depends_on: ['c1'],
            touches_paths: ['src/c2.txt'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'file_exists', args: { path: 'src/c2.txt' }, required: true }],
            authorized_effects: [],
            max_repair_attempts: 3,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 6,
          },
          {
            id: 'c3',
            title: 'Card 3 independente',
            objective: 'Continua mesmo com c2 bloqueado',
            non_goals: [],
            depends_on: ['c1'],
            touches_paths: ['src/c3.txt'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'file_exists', args: { path: 'src/c3.txt' }, required: true }],
            authorized_effects: [],
            max_repair_attempts: 3,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 6,
          },
        ],
      };
      const envLint = lintPlanSpec(envPlan);
      repo.importPlan(envLint.plan!, envLint.spec_hash!, envLint.task_risks);

      let c2Attempts = 0;
      let doctorInvocations = 0;
      const envRunner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: makeFakeMaker({
          handler: (ctx) => {
            if (ctx.task.id === 'c2') {
              c2Attempts += 1;
              return { outcome: 'CLI_ERROR', summary: 'spawn codex ENOENT: binary not found' };
            }
            return { edits: [{ path: `src/${ctx.task.id}.txt`, content: 'ok\n' }] };
          },
        }),
        allowDirectIntegration: true,
        runDoctor: () => {
          doctorInvocations += 1;
          return {
            ok: false,
            checked_at: new Date().toISOString(),
            user: 'tester',
            effective_path: '/usr/bin',
            summary: 'codex binary missing in daemon PATH',
            checks: [
              {
                id: 'codex',
                status: 'fail',
                message: 'codex não encontrado no PATH',
                remediation: 'Instale o codex em ~/.local/bin',
              },
            ],
          };
        },
      });
      const envSummary = await envRunner.runAll({ planId: 'plan-hostile-env-and-branch' });
      const envStates = new Map(envSummary.finalRuns.map((r) => [r.task_id, r.state]));
      expect(envStates.get('c1')).toBe('APPROVED');
      expect(envStates.get('c2')).toBe('BLOCKED_ON_HUMAN');
      expect(envStates.get('c3')).toBe('APPROVED'); // Independent card continued!
      expect(c2Attempts).toBe(1); // 0 retries on ENOENT!
      expect(doctorInvocations).toBe(1); // orch doctor ran automatically!
    } finally {
      handle.close();
    }
  }, 30_000);

  it('recovers deleted worktree via isolated orch resume <run_id>, reconciles PR idempotently after reboot, and blocks PR when 2 cards pass isolated but break combined', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-hostile-recovery-combo-'));
    tempDirs.push(dir);
    const orchHome = path.join(dir, 'orch-home');
    const dbPath = path.join(orchHome, 'state.sqlite');

    // --- 5. Deleted repo/worktree from another project + deleted worktree of target run ---
    const deletedProject = await initGitRepo(path.join(dir, 'deleted-project'), {
      'src/a.txt': 'a\n',
    });
    const liveProject = await initGitRepo(path.join(dir, 'live-project'), {
      'src/live.txt': 'before\n',
    });

    const handle = openOrchestratorDb({ orchestratorHome: orchHome });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const oldLint = lintPlanSpec({
        schema_version: 1,
        plan_id: 'plan-orphan-deleted',
        version: 1,
        repo_path: deletedProject.repoPath,
        base_ref: 'main',
        base_sha: deletedProject.baseSha,
        constraints: [],
        authorized_effects: [],
        tasks: [
          {
            id: 't-dead',
            title: 'Orphan run',
            objective: 'Old deleted project',
            non_goals: [],
            depends_on: [],
            touches_paths: ['src/a.txt'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'file_exists', args: { path: 'src/a.txt' }, required: true }],
            authorized_effects: [],
            max_repair_attempts: 1,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 3,
          },
        ],
      });
      const deadRun = repo.importPlan(oldLint.plan!, oldLint.spec_hash!, oldLint.task_risks)
        .runs[0]!;
      const { lease: deadLease } = repo.acquireLease({ runId: deadRun.run_id, holderId: 'old' });
      repo.transitionTaskRun({
        runId: deadRun.run_id,
        toState: 'PREPARING',
        expectedFencingToken: deadLease.fencing_token,
        eventType: 'run.started',
        updates: { worktree_path: path.join(dir, 'missing-wt-dead') },
      });
      await fs.rm(deletedProject.repoPath, { recursive: true, force: true });

      const liveLint = lintPlanSpec({
        schema_version: 1,
        plan_id: 'plan-live-resume',
        version: 1,
        repo_path: liveProject.repoPath,
        base_ref: 'main',
        base_sha: liveProject.baseSha,
        constraints: [],
        authorized_effects: [],
        tasks: [
          {
            id: 't-live',
            title: 'Resume target',
            objective: 'Update src/live.txt to after',
            non_goals: [],
            depends_on: [],
            touches_paths: ['src/live.txt'],
            forbidden_paths: [],
            acceptance: [
              { cmd: 'grep', args: { path: 'src/live.txt', pattern: 'after' }, required: true },
            ],
            authorized_effects: [],
            max_repair_attempts: 2,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 4,
          },
        ],
      });
      const liveRun = repo.importPlan(liveLint.plan!, liveLint.spec_hash!, liveLint.task_risks)
        .runs[0]!;
      const { lease: liveLease } = repo.acquireLease({ runId: liveRun.run_id, holderId: 'old' });
      const liveWt = path.join(dir, 'orch-home-worktrees', liveRun.run_id);
      repo.transitionTaskRun({
        runId: liveRun.run_id,
        toState: 'PREPARING',
        expectedFencingToken: liveLease.fencing_token,
        eventType: 'run.started',
        updates: { worktree_path: liveWt },
      });
      // Ensure worktree is absent before orch resume <liveRunId>
      await fs.rm(liveWt, { recursive: true, force: true });

      const ioResume = createBufferIo();
      const resumeCode = await runOrchCli(
        [
          'resume',
          liveRun.run_id,
          '--home',
          orchHome,
          '--db',
          dbPath,
          '--checker',
          'none',
          '--json',
        ],
        {
          io: ioResume.io,
          makerOverride: makeFakeMaker({
            handler: () => ({ edits: [{ path: 'src/live.txt', content: 'after\n' }] }),
          }),
        },
      );
      expect(resumeCode).toBe(0);
      expect(repo.getTaskRun(liveRun.run_id)?.state).toBe('APPROVED');
      // Unrelated orphan run was NOT touched by scoped orch resume <live_run_id>!
      expect(repo.getTaskRun(deadRun.run_id)?.state).toBe('PREPARING');

      // Full daemon boot recovery isolates the deleted project as BLOCKED_ON_HUMAN without throwing
      const bootRec = await recoverOrchestratorState({ repo, orchestratorHome: orchHome });
      expect(bootRec.recoveredRuns.find((r) => r.runId === deadRun.run_id)?.finalState).toBe(
        'BLOCKED_ON_HUMAN',
      );

      // --- 6. Crash right after PR created on remote -> reboot reconciles existing PR without duplicating ---
      const prProvider = new InMemoryPrProvider();
      prProvider.openPrs.push({
        number: 88,
        url: 'https://github.com/example/hostile-repo/pull/88',
        headBranch: 'orch/plan-live-resume',
        baseBranch: 'main',
      });
      const reconciled = await publishCompletedPlanBranches({
        planId: 'plan-live-resume',
        repo,
        orchestratorHome: orchHome,
        supervisor: new ProcessSupervisor(),
        options: {
          enabled: true,
          prProvider,
          gitPusher: async () => undefined,
        },
      });
      expect(reconciled[0]?.status).toBe('PR_RECONCILED');
      expect(prProvider.createCalls).toBe(0);
      expect(repo.getPlanPublication('plan-live-resume', 'orch/plan-live-resume')).toMatchObject({
        pr_status: 'RECONCILED',
        pr_number: 88,
        pr_url: 'https://github.com/example/hostile-repo/pull/88',
      });
      const watchAfterPr = buildWatchSnapshot(repo, { planId: 'plan-live-resume' });
      expect(watchAfterPr.pr_url).toBe('https://github.com/example/hostile-repo/pull/88');

      // --- 7. Real 2-card integration break: each card passes its own Gate, combined tree fails real Python unittest! ---
      const comboRepo = await initGitRepo(path.join(dir, 'repo-combo-py'), {
        'api.py': 'def format_item(x):\n    return f"item:{x}"\n',
        'tests/test_base.py':
          'import unittest\n\nclass BaseTest(unittest.TestCase):\n    def test_sanity(self):\n        self.assertTrue(True)\n',
      });
      const comboLint = lintPlanSpec({
        schema_version: 1,
        plan_id: 'plan-combo-break',
        version: 1,
        repo_path: comboRepo.repoPath,
        base_ref: 'main',
        base_sha: comboRepo.baseSha,
        constraints: [],
        authorized_effects: [],
        tasks: [
          {
            id: 'c1',
            title: 'Adicionar teste consumidor',
            objective: 'Adicionar tests/test_consumer.py chamando format_item',
            non_goals: [],
            depends_on: [],
            touches_paths: ['tests/test_consumer.py'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'test', required: true }],
            authorized_effects: [],
            max_repair_attempts: 1,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 3,
          },
          {
            id: 'c2',
            title: 'Renomear funcao em api.py',
            objective: 'Renomear format_item para format_record em api.py',
            non_goals: [],
            depends_on: ['c1'],
            touches_paths: ['api.py'],
            forbidden_paths: [],
            acceptance: [
              {
                cmd: 'grep',
                args: { path: 'api.py', pattern: 'def format_record' },
                required: true,
              },
            ],
            authorized_effects: [],
            max_repair_attempts: 1,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 3,
          },
        ],
      });
      repo.importPlan(comboLint.plan!, comboLint.spec_hash!, comboLint.task_risks);

      const comboPrProvider = new InMemoryPrProvider();
      let comboPushed = false;
      const comboRunner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: makeFakeMaker({
          provider: 'fake-openai',
          handler: (ctx) => {
            if (ctx.task.id === 'c1') {
              return {
                edits: [
                  {
                    path: 'tests/test_consumer.py',
                    content:
                      'import unittest\nfrom api import format_item\n\nclass ConsumerTest(unittest.TestCase):\n    def test_consumer(self):\n        self.assertEqual(format_item(7), "item:7")\n',
                  },
                ],
              };
            }
            return {
              edits: [
                {
                  path: 'api.py',
                  content: 'def format_record(x):\n    return f"record:{x}"\n',
                },
              ],
            };
          },
        }),
        checkerPool: { version: 1, checkers: [makeFakeChecker('fake-google')] },
        publication: {
          enabled: true,
          prProvider: comboPrProvider,
          gitPusher: async () => {
            comboPushed = true;
          },
        },
      });

      const comboSummary = await comboRunner.runAll({ planId: 'plan-combo-break' });
      // Both cards passed individually...
      expect(comboSummary.finalRuns.every((r) => r.state === 'APPROVED')).toBe(true);
      expect(await resolveRefSha(comboRepo.repoPath, 'refs/heads/orch/plan-combo-break')).toMatch(
        /^[0-9a-f]{40}$/,
      );
      // ...but consolidated final review ran real Python tests on combined tree and CAUGHT the ImportError!
      expect(comboSummary.publications?.[0]?.status).toBe('CONSOLIDATED_REVIEW_FAILED');
      expect(comboPushed).toBe(false);
      expect(comboPrProvider.createCalls).toBe(0);
      expect(
        repo.getPlanPublication('plan-combo-break', 'orch/plan-combo-break')
          ?.consolidated_review_status,
      ).toBe('FAILED');
    } finally {
      handle.close();
    }
  }, 30_000);
});
