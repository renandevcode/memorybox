import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import type { PlanSpec } from '@memorybox/contracts';
import { FakeAdapter, FakeCheckerAdapter } from '@memorybox/orch-adapters';
import { OrchestratorRepository, openOrchestratorDb } from '@memorybox/orch-persistence';
import { probeBwrapAvailability, runGit } from '@memorybox/orch-runtime';
import type { SendMessageParams, TelegramBotApiClient } from '@memorybox/orch-telegram';
import { runOrchCli } from '../src/index.js';
import { loadDaemonPolicy } from '../src/daemon-policy.js';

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

async function initTempRepo(
  root: string,
): Promise<{ readonly repoPath: string; readonly baseSha: string }> {
  const repoPath = path.join(root, 'repo');
  await fs.mkdir(path.join(repoPath, 'src'), { recursive: true });
  await fs.writeFile(path.join(repoPath, 'src', 'index.ts'), 'export const ok = false;\n', 'utf8');
  await runGit(repoPath, ['init', '-b', 'main']);
  await runGit(repoPath, ['config', 'user.email', 'test@memorybox.local']);
  await runGit(repoPath, ['config', 'user.name', 'Test']);
  await runGit(repoPath, ['add', '-A']);
  await runGit(repoPath, ['commit', '-m', 'seed']);
  const baseSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
  return { repoPath, baseSha };
}

describe('@memorybox/orch-cli', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('supports lint (JSON & YAML), import, status, run, resume and cancel end-to-end', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-cli-e2e-'));
    tempDirs.push(dir);
    const { repoPath, baseSha } = await initTempRepo(dir);
    const dbPath = path.join(dir, 'orch', 'state.sqlite');

    const plan: PlanSpec = {
      schema_version: 1,
      plan_id: 'plan-cli-1',
      version: 1,
      repo_path: repoPath,
      base_ref: 'main',
      base_sha: baseSha,
      constraints: [],
      authorized_effects: [],
      tasks: [
        {
          id: 't1',
          title: 'Flip ok to true',
          objective: 'Update src/index.ts to export ok = true',
          non_goals: [],
          depends_on: [],
          touches_paths: ['src/**'],
          forbidden_paths: [],
          acceptance: [
            { cmd: 'grep', args: { path: 'src/index.ts', pattern: 'ok = true' }, required: true },
          ],
          authorized_effects: [],
          max_repair_attempts: 2,
          max_wall_minutes: 5,
          max_idle_minutes: 2,
          max_model_calls: 3,
        },
        {
          id: 't2',
          title: 'Second task to cancel',
          objective: 'Placeholder',
          non_goals: [],
          depends_on: [],
          touches_paths: ['src/other.ts'],
          forbidden_paths: [],
          acceptance: [{ cmd: 'file_exists', args: { path: 'src/other.ts' }, required: true }],
          authorized_effects: [],
          max_repair_attempts: 2,
          max_wall_minutes: 5,
          max_idle_minutes: 2,
          max_model_calls: 3,
        },
      ],
    };

    const yamlPlanPath = path.join(dir, 'plan.yaml');
    await fs.writeFile(yamlPlanPath, YAML.stringify(plan), 'utf8');

    // 1. orch lint on YAML plan
    const lintBuf = createBufferIo();
    expect(await runOrchCli(['lint', yamlPlanPath, '--json'], { io: lintBuf.io })).toBe(0);
    const lintJson = JSON.parse(lintBuf.getOut()) as {
      readonly valid: boolean;
      readonly spec_hash: string;
    };
    expect(lintJson.valid).toBe(true);
    expect(lintJson.spec_hash).toMatch(/^sha256:/);

    // 2. orch import from YAML plan
    const importBuf = createBufferIo();
    expect(
      await runOrchCli(['import', yamlPlanPath, '--db', dbPath, '--json'], { io: importBuf.io }),
    ).toBe(0);
    const importJson = JSON.parse(importBuf.getOut()) as {
      readonly runs: Array<{ readonly run_id: string; readonly task_id: string }>;
    };
    expect(importJson.runs).toHaveLength(2);
    const runT2 = importJson.runs.find((r) => r.task_id === 't2')!;

    // 3. orch cancel on t2 before running
    const cancelBuf = createBufferIo();
    expect(
      await runOrchCli(['cancel', runT2.run_id, '--db', dbPath, '--json'], { io: cancelBuf.io }),
    ).toBe(0);
    const cancelJson = JSON.parse(cancelBuf.getOut()) as { readonly cancelled: string[] };
    expect(cancelJson.cancelled).toEqual([runT2.run_id]);

    // 4. orch run executes t1 with FakeAdapter + FakeCheckerAdapter (default P1B REVIEWING flow)
    const maker = new FakeAdapter({
      handler: () => ({
        edits: [{ path: 'src/index.ts', content: 'export const ok = true;\n' }],
      }),
    });
    const checker = new FakeCheckerAdapter({
      provider: 'codex',
      handler: () => ({
        result: {
          verdict: 'APPROVED',
          scope_compliant: true,
          summary: 'CLI checker approved',
          evidence: [],
          concerns: [],
        },
      }),
    });
    const runBuf = createBufferIo();
    expect(
      await runOrchCli(['run', '--plan', 'plan-cli-1', '--db', dbPath, '--json'], {
        io: runBuf.io,
        makerOverride: maker,
        checkerOverride: checker,
      }),
    ).toBe(0);

    // 5. orch status confirms t1 APPROVED and t2 CANCELLED
    const statusBuf = createBufferIo();
    expect(
      await runOrchCli(['status', '--plan', 'plan-cli-1', '--db', dbPath, '--json'], {
        io: statusBuf.io,
      }),
    ).toBe(0);
    const statusJson = JSON.parse(statusBuf.getOut()) as {
      readonly runs: Array<{ readonly task_id: string; readonly state: string }>;
    };
    expect(statusJson.runs.find((r) => r.task_id === 't1')?.state).toBe('APPROVED');
    expect(statusJson.runs.find((r) => r.task_id === 't2')?.state).toBe('CANCELLED');

    // 6. orch resume is idempotent when nothing left to run
    const resumeBuf = createBufferIo();
    expect(
      await runOrchCli(['resume', '--plan', 'plan-cli-1', '--db', dbPath, '--json'], {
        io: resumeBuf.io,
        makerOverride: maker,
        checkerOverride: checker,
      }),
    ).toBe(0);

    // 7. orch digest (--json and --send-telegram via fake Telegram API)
    const sentMessages: SendMessageParams[] = [];
    const fakeTgApi: TelegramBotApiClient = {
      getUpdates: async () => [],
      sendMessage: async (params) => {
        sentMessages.push(params);
        return {
          message_id: 901,
          date: 1,
          chat: { id: params.chat_id, type: 'private' },
          text: params.text,
        };
      },
      editMessageText: async () => undefined,
      editMessageReplyMarkup: async () => undefined,
      answerCallbackQuery: async () => undefined,
    };

    const digestBuf = createBufferIo();
    expect(
      await runOrchCli(
        ['digest', '--plan', 'plan-cli-1', '--db', dbPath, '--json', '--send-telegram'],
        {
          io: digestBuf.io,
          telegramApiOverride: fakeTgApi,
          telegramUserIdOverride: 42,
          telegramChatIdOverride: 42,
        },
      ),
    ).toBe(0);
    const digestJson = JSON.parse(digestBuf.getOut()) as {
      readonly summary: { readonly approved: number; readonly outcomes_recorded: number };
      readonly telegram_sent: boolean;
      readonly telegram_message_id: number;
    };
    expect(digestJson.summary.approved).toBe(1);
    expect(digestJson.summary.outcomes_recorded).toBe(1);
    expect(digestJson.telegram_sent).toBe(true);
    expect(digestJson.telegram_message_id).toBe(901);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]!.text).toContain('📋 Resumo do dia');

    // 8. orch plan validate / request-approval / submit (SEC-002)
    const plan2: PlanSpec = { ...plan, plan_id: 'plan-cli-approved', tasks: [plan.tasks[0]!] };
    const plan2Path = path.join(dir, 'plan2.json');
    await fs.writeFile(plan2Path, JSON.stringify(plan2, null, 2), 'utf8');

    const valBuf = createBufferIo();
    expect(await runOrchCli(['plan', 'validate', plan2Path, '--json'], { io: valBuf.io })).toBe(0);

    const reqBuf = createBufferIo();
    expect(
      await runOrchCli(['plan', 'request-approval', plan2Path, '--db', dbPath, '--json'], {
        io: reqBuf.io,
      }),
    ).toBe(0);
    const reqJson = JSON.parse(reqBuf.getOut()) as {
      readonly challenge: { readonly challenge_id: string; readonly required_channel: string };
    };
    expect(reqJson.challenge.required_channel).toBe('telegram');

    const verifiedBuf = createBufferIo();
    expect(
      await runOrchCli(
        [
          'plan',
          'request-approval',
          plan2Path,
          '--channel',
          'interactive_verified',
          '--db',
          dbPath,
          '--json',
        ],
        { io: verifiedBuf.io },
      ),
    ).toBe(0);
    expect(
      (JSON.parse(verifiedBuf.getOut()) as { challenge: { required_channel: string } }).challenge
        .required_channel,
    ).toBe('interactive_verified');

    // Unapproved submit MUST fail (exit 1)
    const failSubBuf = createBufferIo();
    expect(
      await runOrchCli(
        [
          'plan',
          'submit',
          plan2Path,
          '--challenge',
          reqJson.challenge.challenge_id,
          '--db',
          dbPath,
        ],
        { io: failSubBuf.io },
      ),
    ).toBe(1);

    // Approve out-of-band, then submit succeeds
    const handle = openOrchestratorDb({ dbPath });
    try {
      const repo = new OrchestratorRepository(handle.db);
      repo.recordPlanApprovalCardSent({
        challengeId: reqJson.challenge.challenge_id,
        chatId: '1001',
        messageId: 31,
      });
      repo.approveAndActivatePlanChallengeCas({
        challengeId: reqJson.challenge.challenge_id,
        approvedBy: 'telegram:1001',
        humanMessageId: '31',
      });
    } finally {
      handle.close();
    }

    const okSubBuf = createBufferIo();
    expect(
      await runOrchCli(
        [
          'plan',
          'submit',
          plan2Path,
          '--challenge',
          reqJson.challenge.challenge_id,
          '--db',
          dbPath,
          '--json',
        ],
        { io: okSubBuf.io },
      ),
    ).toBe(0);
    const subJson = JSON.parse(okSubBuf.getOut()) as {
      readonly plan_id: string;
      readonly status: string;
    };
    expect(subJson.plan_id).toBe('plan-cli-approved');
    expect(subJson.status).toBe('APPROVED');
  });

  it('scopes orch resume <run_id> strictly to the requested run without touching deleted repos from other projects', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-cli-resume-scoped-'));
    tempDirs.push(dir);
    const deadRepo = path.join(dir, 'expense-cli-deleted');
    await fs.mkdir(path.join(deadRepo, 'src'), { recursive: true });
    await fs.writeFile(path.join(deadRepo, 'src', 'index.ts'), 'export const old = 1;\n', 'utf8');
    await runGit(deadRepo, ['init', '-b', 'main']);
    await runGit(deadRepo, ['config', 'user.email', 'test@memorybox.local']);
    await runGit(deadRepo, ['config', 'user.name', 'Test']);
    await runGit(deadRepo, ['add', '-A']);
    await runGit(deadRepo, ['commit', '-m', 'seed']);
    const deadSha = (await runGit(deadRepo, ['rev-parse', 'HEAD'])).stdout.trim();

    const { repoPath: liveRepo, baseSha: liveSha } = await initTempRepo(dir);
    const dbPath = path.join(dir, 'orch', 'state.sqlite');

    const deadPlan: PlanSpec = {
      schema_version: 1,
      plan_id: 'plan-old-expense',
      version: 1,
      repo_path: deadRepo,
      base_ref: 'main',
      base_sha: deadSha,
      constraints: [],
      authorized_effects: [],
      tasks: [
        {
          id: 't-old',
          title: 'Old deleted repo task',
          objective: 'Should never be touched when resuming another run_id',
          non_goals: [],
          depends_on: [],
          touches_paths: ['src/**'],
          forbidden_paths: [],
          acceptance: [{ cmd: 'file_exists', args: { path: 'src/index.ts' }, required: true }],
          authorized_effects: [],
          max_repair_attempts: 2,
          max_wall_minutes: 5,
          max_idle_minutes: 2,
          max_model_calls: 3,
        },
      ],
    };
    const livePlan: PlanSpec = {
      schema_version: 1,
      plan_id: 'plan-live-target',
      version: 1,
      repo_path: liveRepo,
      base_ref: 'main',
      base_sha: liveSha,
      constraints: [],
      authorized_effects: [],
      tasks: [
        {
          id: 't-live',
          title: 'Live target task',
          objective: 'Update src/index.ts to ok = true',
          non_goals: [],
          depends_on: [],
          touches_paths: ['src/**'],
          forbidden_paths: [],
          acceptance: [
            { cmd: 'grep', args: { path: 'src/index.ts', pattern: 'ok = true' }, required: true },
          ],
          authorized_effects: [],
          max_repair_attempts: 2,
          max_wall_minutes: 5,
          max_idle_minutes: 2,
          max_model_calls: 3,
        },
      ],
    };

    const deadPlanFile = path.join(dir, 'dead.json');
    const livePlanFile = path.join(dir, 'live.json');
    await fs.writeFile(deadPlanFile, JSON.stringify(deadPlan), 'utf8');
    await fs.writeFile(livePlanFile, JSON.stringify(livePlan), 'utf8');

    const io1 = createBufferIo();
    expect(
      await runOrchCli(['import', deadPlanFile, '--db', dbPath, '--json'], { io: io1.io }),
    ).toBe(0);
    const deadRunId = (
      JSON.parse(io1.getOut()) as { readonly runs: Array<{ readonly run_id: string }> }
    ).runs[0]!.run_id;

    const io2 = createBufferIo();
    expect(
      await runOrchCli(['import', livePlanFile, '--db', dbPath, '--json'], { io: io2.io }),
    ).toBe(0);
    const liveRunId = (
      JSON.parse(io2.getOut()) as { readonly runs: Array<{ readonly run_id: string }> }
    ).runs[0]!.run_id;

    // Put old run in EXECUTING (active) and live run in BLOCKED_ON_HUMAN, then delete old repo!
    const handle = openOrchestratorDb({ dbPath });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const { lease } = repo.acquireLease({ runId: deadRunId, holderId: 'old-daemon' });
      repo.transitionTaskRun({
        runId: deadRunId,
        toState: 'PREPARING',
        expectedFencingToken: lease.fencing_token,
        eventType: 'run.started',
      });
      repo.transitionTaskRun({
        runId: liveRunId,
        toState: 'BLOCKED_ON_HUMAN',
        eventType: 'test.paused',
        updates: { blocked_reason: 'Paused before fix' },
      });
    } finally {
      handle.close();
    }
    await fs.rm(deadRepo, { recursive: true, force: true });

    const maker = new FakeAdapter({
      handler: () => ({
        edits: [{ path: 'src/index.ts', content: 'export const ok = true;\n' }],
      }),
    });
    const checker = new FakeCheckerAdapter({
      provider: 'codex',
      handler: () => ({
        result: {
          verdict: 'APPROVED',
          scope_compliant: true,
          summary: 'Approved scoped resume',
          evidence: [],
          concerns: [],
        },
      }),
    });

    const resumeIo = createBufferIo();
    expect(
      await runOrchCli(['resume', liveRunId, '--db', dbPath, '--json'], {
        io: resumeIo.io,
        makerOverride: maker,
        checkerOverride: checker,
      }),
    ).toBe(0);

    const summary = JSON.parse(resumeIo.getOut()) as {
      readonly recovery: { readonly recoveredRuns: unknown[] };
      readonly processedRuns: string[];
      readonly finalRuns: Array<{ readonly run_id: string; readonly state: string }>;
    };
    // Old deleted project run was NOT touched by recovery or dispatch
    expect(summary.recovery.recoveredRuns).toHaveLength(0);
    expect(summary.processedRuns).toEqual([liveRunId]);
    expect(summary.finalRuns).toHaveLength(1);
    expect(summary.finalRuns[0]).toMatchObject({ run_id: liveRunId, state: 'APPROVED' });

    const verifyHandle = openOrchestratorDb({ dbPath });
    try {
      const repo = new OrchestratorRepository(verifyHandle.db);
      expect(repo.getTaskRun(deadRunId)?.state).toBe('PREPARING');
      expect(repo.getTaskRun(liveRunId)?.state).toBe('APPROVED');
    } finally {
      verifyHandle.close();
    }
  });

  it('runs orch doctor --json with --repo preflight checks for unborn HEAD and dirty tree', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-cli-doctor-'));
    tempDirs.push(dir);
    const unbornRepo = path.join(dir, 'unborn');
    await fs.mkdir(unbornRepo, { recursive: true });
    await runGit(unbornRepo, ['init', '-b', 'main']);
    await fs.writeFile(path.join(unbornRepo, 'app.py'), 'print("hi")\n', 'utf8');

    const io = createBufferIo();
    const exitCode = await runOrchCli(
      ['doctor', '--home', path.join(dir, 'orch'), '--repo', unbornRepo, '--json'],
      { io: io.io },
    );
    expect([0, 1]).toContain(exitCode);
    const report = JSON.parse(io.getOut()) as {
      readonly ok: boolean;
      readonly checks: Array<{ readonly id: string; readonly status: string }>;
    };
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.id === 'repo_head')?.status).toBe('fail');
    expect(report.checks.some((c) => c.id === 'masked_symlinks')).toBe(true);
    expect(report.checks.some((c) => c.id === 'disk_space')).toBe(true);
    expect(report.checks.some((c) => c.id === 'loginctl_linger')).toBe(true);
  });

  it('defaults daemon execution parallelism to parallel=1 and caps opt-in concurrency at <=2', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-cli-policy-'));
    tempDirs.push(dir);

    // Default (no policy.json) -> parallel = 1
    const defaultPolicy = await loadDaemonPolicy(dir);
    expect(defaultPolicy.concurrency).toEqual({ global: 1, perQuotaPool: 1 });

    // Policy v2 without concurrency -> parallel = 1
    const v2DefaultPath = path.join(dir, 'policy-v2-default.json');
    await fs.writeFile(
      v2DefaultPath,
      JSON.stringify({
        version: 2,
        makers: [{ adapter: 'codex' }],
        checkers: [{ adapter: 'agy' }],
      }),
      'utf8',
    );
    const v2Default = await loadDaemonPolicy(dir, v2DefaultPath);
    expect(v2Default.concurrency).toEqual({ global: 1, perQuotaPool: 1 });

    // Policy v2 with opt-in concurrency > 2 -> capped at <= 2
    const v2OptInPath = path.join(dir, 'policy-v2-optin.json');
    await fs.writeFile(
      v2OptInPath,
      JSON.stringify({
        version: 2,
        makers: [{ adapter: 'codex' }],
        checkers: [{ adapter: 'agy' }],
        concurrency: { global: 4, per_quota_pool: 3 },
      }),
      'utf8',
    );
    const v2OptIn = await loadDaemonPolicy(dir, v2OptInPath);
    expect(v2OptIn.concurrency).toEqual({ global: 2, perQuotaPool: 2, quotaPools: {} });
  });

  it('renders orch watch (--once, --json, polling) and orch status --short deterministically, and generates OnFailure= watchdog unit + Telegram alert', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-cli-watch-'));
    tempDirs.push(dir);
    const { repoPath, baseSha } = await initTempRepo(dir);
    const dbPath = path.join(dir, 'orch', 'state.sqlite');
    const planPath = path.join(dir, 'plan.json');

    const plan: PlanSpec = {
      schema_version: 1,
      plan_id: 'plan-cli-watch',
      version: 1,
      repo_path: repoPath,
      base_ref: 'main',
      base_sha: baseSha,
      constraints: [],
      authorized_effects: [],
      tasks: [
        {
          id: 'c1',
          title: 'Criar módulo A',
          objective: 'Criar A',
          non_goals: [],
          depends_on: [],
          touches_paths: ['src/a.ts'],
          forbidden_paths: [],
          acceptance: [{ cmd: 'file_exists', args: { path: 'src/a.ts' }, required: true }],
          authorized_effects: [],
          max_repair_attempts: 2,
          max_wall_minutes: 10,
          max_idle_minutes: 5,
          max_model_calls: 6,
        },
        {
          id: 'c2',
          title: 'Criar módulo B',
          objective: 'Criar B',
          non_goals: [],
          depends_on: ['c1'],
          touches_paths: ['src/b.ts'],
          forbidden_paths: [],
          acceptance: [{ cmd: 'file_exists', args: { path: 'src/b.ts' }, required: true }],
          authorized_effects: [],
          max_repair_attempts: 2,
          max_wall_minutes: 10,
          max_idle_minutes: 5,
          max_model_calls: 6,
        },
      ],
    };
    await fs.writeFile(planPath, JSON.stringify(plan), 'utf8');

    const ioImport = createBufferIo();
    expect(
      await runOrchCli(['import', planPath, '--db', dbPath, '--json'], { io: ioImport.io }),
    ).toBe(0);

    // 1. orch watch --once (PT-BR panel)
    const ioWatch = createBufferIo();
    expect(
      await runOrchCli(['watch', '--plan', 'plan-cli-watch', '--once', '--db', dbPath], {
        io: ioWatch.io,
      }),
    ).toBe(0);
    expect(ioWatch.getOut()).toContain('[░░] 0/2 cards (0%)');
    expect(ioWatch.getOut()).toContain('Cards: · #1  · #2');
    expect(ioWatch.getOut()).toContain('Você não precisa fazer nada.');

    // 2. orch watch --interval 250 (2 polling frames without inotify)
    const ioPoll = createBufferIo();
    expect(
      await runOrchCli(['watch', '--plan', 'plan-cli-watch', '--interval', '250', '--db', dbPath], {
        io: ioPoll.io,
        watchMaxFrames: 2,
      }),
    ).toBe(0);
    expect(ioPoll.getOut().match(/0\/2 cards/g)?.length).toBe(2);

    // 3. orch status --short (1-line summary) and --short --json
    const ioShort = createBufferIo();
    expect(
      await runOrchCli(['status', '--plan', 'plan-cli-watch', '--short', '--db', dbPath], {
        io: ioShort.io,
      }),
    ).toBe(0);
    const shortLines = ioShort.getOut().trim().split('\n');
    expect(shortLines).toHaveLength(1);
    expect(shortLines[0]).toContain('[░░] 0/2 cards (0%)');

    const ioShortJson = createBufferIo();
    expect(
      await runOrchCli(
        ['status', '--plan', 'plan-cli-watch', '--short', '--json', '--db', dbPath],
        { io: ioShortJson.io },
      ),
    ).toBe(0);
    const parsedShort = JSON.parse(ioShortJson.getOut()) as {
      readonly plan_id: string;
      readonly short_line: string;
    };
    expect(parsedShort.plan_id).toBe('plan-cli-watch');
    expect(parsedShort.short_line).toContain('0/2 cards');

    // 4. systemd-unit includes OnFailure= and watchdog-unit invokes notify-failure
    const ioUnit = createBufferIo();
    expect(await runOrchCli(['daemon', 'systemd-unit'], { io: ioUnit.io })).toBe(0);
    expect(ioUnit.getOut()).toContain('OnFailure=orch-daemon-failure@%n.service');

    const ioWatchdog = createBufferIo();
    expect(await runOrchCli(['daemon', 'watchdog-unit'], { io: ioWatchdog.io })).toBe(0);
    expect(ioWatchdog.getOut()).toContain('Type=oneshot');
    expect(ioWatchdog.getOut()).toContain('EnvironmentFile=%h/.orchestrator/.env');
    expect(ioWatchdog.getOut()).toContain('daemon notify-failure --unit %i');

    // 5. notify-failure sends 1 clean Telegram alert without needing the daemon running
    const sentMessages: SendMessageParams[] = [];
    const fakeApi: TelegramBotApiClient = {
      getUpdates: async () => [],
      sendMessage: async (params) => {
        sentMessages.push(params);
        return { message_id: 77, date: 1700000000, chat: { id: params.chat_id, type: 'private' } };
      },
      editMessageText: async () => undefined,
      editMessageReplyMarkup: async () => undefined,
      answerCallbackQuery: async () => undefined,
    };
    const ioAlert = createBufferIo();
    expect(
      await runOrchCli(
        [
          'daemon',
          'notify-failure',
          '--unit',
          'orch-daemon.service',
          '--home',
          path.join(dir, 'orch'),
          '--json',
        ],
        {
          io: ioAlert.io,
          telegramApiOverride: fakeApi,
          telegramChatIdOverride: 1001,
        },
      ),
    ).toBe(0);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]!.text).toContain('O serviço do Orquestrador parou inesperadamente');
    expect(sentMessages[0]!.text).toContain('orch-daemon.service');
  });

  it('uses bwrap-backed DaemonGateSupervisor by default in orch run even without --policy', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-cli-bwrap-default-'));
    tempDirs.push(dir);
    const repoPath = path.join(dir, 'repo');
    await fs.mkdir(repoPath, { recursive: true });
    await fs.writeFile(path.join(repoPath, 'app.py'), 'def add(a, b):\n    return a + b\n', 'utf8');
    await fs.writeFile(
      path.join(repoPath, 'test_app.py'),
      'import unittest\nfrom app import add\n\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(1, 2), 3)\n',
      'utf8',
    );
    await runGit(repoPath, ['init', '-b', 'main']);
    await runGit(repoPath, ['config', 'user.email', 'cli@memorybox.local']);
    await runGit(repoPath, ['config', 'user.name', 'CLI']);
    await runGit(repoPath, ['add', '-A']);
    await runGit(repoPath, ['commit', '-m', 'seed']);
    const baseSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();

    const orchHome = path.join(dir, 'orch-home');
    const dbPath = path.join(orchHome, 'state.sqlite');
    const planPath = path.join(dir, 'plan.yaml');
    const plan: PlanSpec = {
      schema_version: 1,
      plan_id: 'plan-cli-bwrap-no-policy',
      version: 1,
      repo_path: repoPath,
      base_ref: 'main',
      base_sha: baseSha,
      constraints: [],
      authorized_effects: [],
      tasks: [
        {
          id: 't1',
          title: 'Python command gate without --policy',
          objective: 'Ensure DaemonGateSupervisor (bwrap) runs command gates by default',
          non_goals: [],
          depends_on: [],
          touches_paths: ['app.py'],
          forbidden_paths: [],
          acceptance: [{ cmd: 'test', required: true }],
          authorized_effects: [],
          max_repair_attempts: 0,
          max_wall_minutes: 2,
          max_idle_minutes: 1,
          max_model_calls: 2,
        },
      ],
    };
    await fs.writeFile(planPath, YAML.stringify(plan), 'utf8');

    const importIo = createBufferIo();
    expect(
      await runOrchCli(['import', planPath, '--db', dbPath, '--json'], { io: importIo.io }),
    ).toBe(0);

    const runIo = createBufferIo();
    expect(
      await runOrchCli(['run', '--plan', plan.plan_id, '--db', dbPath, '--json'], {
        io: runIo.io,
        makerOverride: new FakeAdapter({
          handler: () => ({
            edits: [{ path: 'app.py', content: 'def add(a, b):\n    return a + b + 0\n' }],
          }),
        }),
        checkerOverride: new FakeCheckerAdapter({
          provider: 'codex',
          handler: () => ({
            result: {
              verdict: 'APPROVED',
              scope_compliant: true,
              summary: 'ok',
              evidence: [],
              concerns: [],
            },
          }),
        }),
      }),
    ).toBe(0);

    const handle = openOrchestratorDb({ dbPath });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const run = repo.listTaskRuns(plan.plan_id)[0]!;
      const testGate = repo.listGateRuns(run.run_id).find((g) => g.gate_id === 'test');
      expect(testGate).toBeDefined();
      if (probeBwrapAvailability().available) {
        // Real host with bwrap: command gate ran inside bwrap and succeeded
        expect(testGate?.status).toBe('passed');
        expect(run.state).toBe('APPROVED');
      } else {
        // Nested sandbox without userns: proves bwrap WAS invoked (fail-closed, never bare host exec!)
        expect(testGate?.status).toBe('failed');
        expect(testGate?.output_redacted).toMatch(/bwrap/i);
      }
    } finally {
      handle.close();
    }
  }, 20_000);
});
