import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PlanSpec } from '../../packages/contracts/src/index.js';
import { computeCanonicalSpecHash, lintPlanSpec } from '../../packages/orch-core/src/index.js';
import {
  OrchestratorRepository,
  openOrchestratorDb,
} from '../../packages/orch-persistence/src/index.js';
import {
  OrchestratorRunner,
  ProcessSupervisor,
  buildExecutorSandboxCommand,
  collectWorktreeChanges,
  createCandidateCommit,
  detectRepoStack,
  ensureDisposableWorktree,
  probeBwrapAvailability,
  removeDisposableWorktree,
  resolveRefSha,
  resolveSandboxEmptyDir,
  resolveWorktreesRoot,
  runBaselineGatePreflight,
  runDeterministicGates,
  runGit,
  type CheckerExecutor,
  type MakerExecutor,
} from '../../packages/orch-runtime/src/index.js';
import {
  ClaudeCheckerAdapter,
  FakeAdapter,
  FakeCheckerAdapter,
  classifyCliOutput,
} from '../../packages/orch-adapters/src/index.js';
import {
  TelegramHitlBot,
  encodeDecisionCallbackData,
  type SendMessageParams,
  type TelegramBotApiClient,
  type TelegramMessage,
  type TelegramUpdate,
} from '../../packages/orch-telegram/src/index.js';

class InMemoryTelegramApi implements TelegramBotApiClient {
  private readonly updates: TelegramUpdate[] = [];
  readonly sentMessages: Array<TelegramMessage & { readonly params: SendMessageParams }> = [];
  private nextMessageId = 1;

  enqueueUpdates(...items: TelegramUpdate[]): void {
    this.updates.push(...items);
  }

  async getUpdates(params: { readonly offset?: number }): Promise<readonly TelegramUpdate[]> {
    const offset = params.offset ?? 0;
    return this.updates.filter((u) => u.update_id >= offset);
  }

  async sendMessage(params: SendMessageParams): Promise<TelegramMessage> {
    const msg: TelegramMessage = {
      message_id: this.nextMessageId++,
      date: Math.floor(Date.now() / 1000),
      chat: { id: params.chat_id, type: 'private' },
      text: params.text,
    };
    this.sentMessages.push({ ...msg, params });
    return msg;
  }

  async editMessageText(): Promise<void> {}
  async editMessageReplyMarkup(): Promise<void> {}
  async answerCallbackQuery(): Promise<void> {}
}

/**
 * Layer-0 Deterministic Replay Suite (zero live LLM calls):
 * Exercises real `bwrap`, Git worktrees, SQLite CAS/outbox, deterministic Python gates,
 * cooldown scheduling, out-of-band Telegram approval SHA binding, and parallel rebase gates.
 */

function isVarTmpWritable(): boolean {
  try {
    const dir = fsSync.mkdtempSync(path.join('/var/tmp', 'mb-vartmp-probe-'));
    fsSync.rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

const REQUIRE_SANDBOX_TESTS = process.env['REQUIRE_SANDBOX_TESTS'] === '1';
const bwrapProbe = probeBwrapAvailability();
const varTmpWritable = isVarTmpWritable();

if (REQUIRE_SANDBOX_TESTS && !bwrapProbe.available) {
  throw new Error(
    `REQUIRE_SANDBOX_TESTS=1 is set, but bwrap cannot create an isolated namespace: ${bwrapProbe.reason ?? 'unknown'}`,
  );
}
if (REQUIRE_SANDBOX_TESTS && !varTmpWritable) {
  throw new Error('REQUIRE_SANDBOX_TESTS=1 is set, but /var/tmp is not writable for sandbox tests');
}

// Nested bwrap tests require a writable /var/tmp; when already executing inside the
// read-only gateSupervisor bwrap without REQUIRE_SANDBOX_TESTS=1, skip nested bwrap blocks cleanly.
const describeSandbox = bwrapProbe.available && varTmpWritable ? describe : describe.skip;

async function initTempRepo(
  root: string,
  files: Record<string, string>,
): Promise<{ readonly repoPath: string; readonly baseSha: string }> {
  const repoPath = path.join(root, 'repo');
  for (const [rel, content] of Object.entries(files)) {
    const dest = path.join(repoPath, rel);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, content, 'utf8');
  }
  await runGit(repoPath, ['init', '-b', 'main']);
  await runGit(repoPath, ['config', 'user.name', 'Layer0 Replay']);
  await runGit(repoPath, ['config', 'user.email', 'replay@memorybox.local']);
  await runGit(repoPath, ['add', '-A']);
  await runGit(repoPath, ['commit', '-m', 'chore: seed']);
  const baseSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
  return { repoPath, baseSha };
}

describe('Orchestrator Layer-0 Deterministic Replay (no live LLMs)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // Scenarios 1, 2, 3 — Real `bwrap` execution with recorded/fake CLIs & real Python
  // -------------------------------------------------------------------------
  describeSandbox('real bwrap replay scenarios (B2.1, B2.2, B2.3)', () => {
    it('B2.1: auto-denied tool permission / CLI error inside real bwrap classifies explicitly and blocks without any worktree write or commit', async () => {
      const root = await fs.mkdtemp(path.join('/var/tmp', 'orch-l0-b21-'));
      tempDirs.push(root);
      const { repoPath, baseSha } = await initTempRepo(root, { 'app.py': 'x = 1\n' });
      const orchHome = path.join(root, '.orchestrator');
      await fs.mkdir(orchHome, { recursive: true });
      const fakeBinDir = path.join(root, 'bin');
      await fs.mkdir(fakeBinDir, { recursive: true });
      const fakeAgy = path.join(fakeBinDir, 'fake-agy.sh');
      await fs.writeFile(
        fakeAgy,
        `#!/bin/sh
printf '%s\n' '{"status":"SUCCESS","response":"","denied_actions":[{"action":"bash","display_name":"Bash"}],"usage":{"input_tokens":120,"output_tokens":0}}'
exit 0
`,
        { mode: 0o755 },
      );

      const handle = openOrchestratorDb({ orchestratorHome: orchHome });
      try {
        const repo = new OrchestratorRepository(handle.db);
        const plan: PlanSpec = {
          schema_version: 1,
          plan_id: 'plan-l0-b21',
          version: 1,
          repo_path: repoPath,
          base_ref: 'main',
          base_sha: baseSha,
          constraints: [],
          authorized_effects: [],
          tasks: [
            {
              id: 't1',
              title: 'Denied permission replay',
              objective: 'Must block explicitly on denied_actions inside bwrap',
              non_goals: [],
              depends_on: [],
              touches_paths: ['app.py'],
              forbidden_paths: [],
              acceptance: [{ cmd: 'file_exists', args: { path: 'app.py' }, required: true }],
              authorized_effects: [],
              max_repair_attempts: 1,
              max_wall_minutes: 2,
              max_idle_minutes: 1,
              max_model_calls: 4,
            },
          ],
        };
        const lint = lintPlanSpec(plan);
        const run = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks).runs[0]!;

        const bwrapDeniedMaker: MakerExecutor = {
          name: 'bwrap-fake-agy',
          provider: 'agy',
          billingMode: 'subscription',
          modelIdentity: {
            adapter: 'agy',
            model_provider: 'google',
            model_id: 'gemini-replay',
            quota_pool_id: 'google:agy:gemini',
            identity_verified: true,
          },
          async execute(ctx) {
            const sandbox = buildExecutorSandboxCommand({
              worktreeDir: ctx.worktreePath,
              emptyRoDir: ctx.emptyRoDir,
              maskDirs: [ctx.plan.repo_path, orchHome],
              networkDisabled: true,
              command: [fakeAgy],
            });
            const res = await ctx.supervisor.run({
              ...sandbox,
              wallTimeoutMs: ctx.wallTimeoutMs,
              idleTimeoutMs: ctx.idleTimeoutMs,
              artifactDir: ctx.artifactDir,
              onSpawned: ctx.onSpawned,
            });
            const classified = classifyCliOutput({
              cli: 'agy',
              exitCode: res.exitCode,
              stdout: res.stdoutRedacted,
              stderr: res.stderrRedacted,
              trustedDiagnosticsOnly: true,
            });
            expect(classified.ok).toBe(false);
            return {
              outcome:
                !classified.ok && classified.errorKind === 'CLI_ERROR'
                  ? 'CLI_ERROR'
                  : 'INFRA_FAILURE',
              provider: 'agy',
              model: 'gemini-replay',
              billingMode: 'subscription',
              exitCode: res.exitCode,
              signal: res.signal,
              inputTokens: !classified.ok ? (classified.inputTokens ?? 0) : 0,
              outputTokens: 0,
              costUsd: 0,
              durationMs: res.durationMs,
              stdoutPath: res.stdoutPath,
              stderrPath: res.stderrPath,
              summary: !classified.ok ? classified.detail : 'unexpected',
            };
          },
        };

        const runner = new OrchestratorRunner({
          repo,
          orchestratorHome: orchHome,
          maker: bwrapDeniedMaker,
          allowDirectIntegration: true,
          transientBackoffMs: [0, 0, 0],
        });
        await runner.runAll({ planId: plan.plan_id });

        const finalRun = repo.getTaskRun(run.run_id)!;
        expect(finalRun.state).toBe('BLOCKED_ON_HUMAN');
        expect(finalRun.blocked_reason).toContain('agy auto-denied tool permission (Bash)');
        expect(finalRun.integrated_commit).toBeNull();
        expect(await resolveRefSha(repoPath, finalRun.target_ref)).toBeNull();
        expect(
          (await runGit(finalRun.worktree_path!, ['status', '--porcelain'])).stdout.trim(),
        ).toBe('');
      } finally {
        handle.close();
      }
    }, 20_000);

    it('B2.2: real Python inside bwrap produces zero __pycache__/*.pyc under PYTHONDONTWRITEBYTECODE=1 while scope_guard still blocks out-of-scope edits', async () => {
      const root = await fs.mkdtemp(path.join('/var/tmp', 'orch-l0-b22-'));
      tempDirs.push(root);
      const { repoPath, baseSha } = await initTempRepo(root, {
        'mod.py': 'def double(n):\n    return n * 2\n',
        'outside.py': 'PROTECTED = True\n',
        'test_mod.py':
          'import unittest\nfrom mod import double\n\nclass T(unittest.TestCase):\n    def test_d(self):\n        self.assertEqual(double(3), 6)\n',
      });
      const orchHome = path.join(root, '.orchestrator');
      await fs.mkdir(orchHome, { recursive: true });
      const handle = openOrchestratorDb({ orchestratorHome: orchHome });

      try {
        const repo = new OrchestratorRepository(handle.db);
        const plan: PlanSpec = {
          schema_version: 1,
          plan_id: 'plan-l0-b22',
          version: 1,
          repo_path: repoPath,
          base_ref: 'main',
          base_sha: baseSha,
          constraints: [],
          authorized_effects: [],
          tasks: [
            {
              id: 't-clean',
              title: 'Clean Python edit with subprocess inside bwrap',
              objective: 'Edit mod.py and run python3 import + subprocess without creating .pyc',
              non_goals: [],
              depends_on: [],
              touches_paths: ['mod.py'],
              forbidden_paths: [],
              acceptance: [{ cmd: 'test', required: true }],
              authorized_effects: [],
              max_repair_attempts: 0,
              max_wall_minutes: 2,
              max_idle_minutes: 1,
              max_model_calls: 2,
            },
            {
              id: 't-oob',
              title: 'Out of scope write inside bwrap',
              objective: 'Attempt writing outside touches_paths and get blocked by scope_guard',
              non_goals: [],
              depends_on: [],
              touches_paths: ['mod.py'],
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
        const lint = lintPlanSpec(plan);
        const runs = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks).runs;
        const cleanRun = runs.find((r) => r.task_id === 't-clean')!;
        const oobRun = runs.find((r) => r.task_id === 't-oob')!;

        const bwrapPythonMaker: MakerExecutor = {
          name: 'bwrap-python-maker',
          provider: 'agy',
          billingMode: 'subscription',
          modelIdentity: {
            adapter: 'agy',
            model_provider: 'google',
            model_id: 'gemini-replay',
            quota_pool_id: 'google:agy:gemini',
            identity_verified: true,
          },
          async execute(ctx) {
            const pyScript =
              ctx.task.id === 't-clean'
                ? [
                    'import os, subprocess, sys',
                    'assert os.environ.get("PYTHONDONTWRITEBYTECODE") == "1"',
                    'open("mod.py", "w").write("def double(n):\\n    return n + n\\n")',
                    'import mod; assert mod.double(4) == 8',
                    'subprocess.run([sys.executable, "-c", "import mod; assert mod.double(5) == 10"], check=True)',
                  ].join('\n')
                : 'open("mod.py", "w").write("def double(n): return n * 2\\n"); open("outside.py", "w").write("HACKED=1\\n")';
            const sandbox = buildExecutorSandboxCommand({
              worktreeDir: ctx.worktreePath,
              emptyRoDir: ctx.emptyRoDir,
              maskDirs: [ctx.plan.repo_path, orchHome],
              networkDisabled: true,
              command: ['python3', '-c', pyScript],
            });
            const res = await ctx.supervisor.run({
              ...sandbox,
              wallTimeoutMs: ctx.wallTimeoutMs,
              idleTimeoutMs: ctx.idleTimeoutMs,
              artifactDir: ctx.artifactDir,
              onSpawned: ctx.onSpawned,
            });
            expect(res.exitCode, res.stderrRedacted).toBe(0);
            return {
              outcome: 'COMPLETED',
              provider: 'agy',
              model: 'gemini-replay',
              billingMode: 'subscription',
              exitCode: 0,
              signal: null,
              inputTokens: 10,
              outputTokens: 10,
              costUsd: 0,
              durationMs: res.durationMs,
              stdoutPath: res.stdoutPath,
              stderrPath: res.stderrPath,
              summary: 'python bwrap edit done',
            };
          },
        };

        const runner = new OrchestratorRunner({
          repo,
          orchestratorHome: orchHome,
          maker: bwrapPythonMaker,
          allowDirectIntegration: true,
        });
        await runner.runAll({ planId: plan.plan_id });

        // Clean task: zero __pycache__/*.pyc -> scope_guard passes + unittest passes -> APPROVED!
        expect(repo.getTaskRun(cleanRun.run_id)?.state).toBe('APPROVED');
        const cleanGates = repo.listGateRuns(cleanRun.run_id);
        expect(cleanGates.find((g) => g.gate_id === 'scope_guard')?.status).toBe('passed');
        expect(cleanGates.find((g) => g.gate_id === 'test')?.status).toBe('passed');

        // Out-of-scope task: scope_guard blocks outside.py -> FAILED_TERMINAL (max_repair_attempts=0)
        expect(repo.getTaskRun(oobRun.run_id)?.state).toBe('FAILED_TERMINAL');
        const oobScope = repo.listGateRuns(oobRun.run_id).find((g) => g.gate_id === 'scope_guard');
        expect(oobScope?.status).toBe('failed');
        expect(oobScope?.output_redacted).toContain('outside.py');
      } finally {
        handle.close();
      }
    }, 25_000);

    it('B2.3: truncated / malformed Checker output inside real bwrap maps to UNAVAILABLE (never APPROVED) and enforces attempt budget on resume', async () => {
      const root = await fs.mkdtemp(path.join('/var/tmp', 'orch-l0-b23-'));
      tempDirs.push(root);
      const { repoPath, baseSha } = await initTempRepo(root, { 'src/app.txt': 'v1\n' });
      const orchHome = path.join(root, '.orchestrator');
      const fakeBinDir = path.join(root, 'bin');
      await fs.mkdir(orchHome, { recursive: true });
      await fs.mkdir(fakeBinDir, { recursive: true });

      const truncatedClaude = path.join(fakeBinDir, 'fake-claude-truncated.sh');
      await fs.writeFile(
        truncatedClaude,
        `#!/bin/sh
printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"result":"{\\"verdict\\":\\"APPROVED\\",\\"summary\\":\\"trunca","usage":{"input_tokens":40,"output_tokens":12},"total_cost_usd":0.001}'
exit 0
`,
        { mode: 0o755 },
      );

      const handle = openOrchestratorDb({ orchestratorHome: orchHome });
      try {
        const repo = new OrchestratorRepository(handle.db);
        const plan: PlanSpec = {
          schema_version: 1,
          plan_id: 'plan-l0-b23',
          version: 1,
          repo_path: repoPath,
          base_ref: 'main',
          base_sha: baseSha,
          constraints: [],
          authorized_effects: [],
          tasks: [
            {
              id: 't1',
              title: 'Truncated checker replay',
              objective: 'Checker returns truncated JSON inside real bwrap',
              non_goals: [],
              depends_on: [],
              touches_paths: ['src/app.txt'],
              forbidden_paths: [],
              acceptance: [{ cmd: 'file_exists', args: { path: 'src/app.txt' }, required: true }],
              authorized_effects: [],
              max_repair_attempts: 1,
              max_wall_minutes: 2,
              max_idle_minutes: 1,
              max_model_calls: 2,
            },
          ],
        };
        const lint = lintPlanSpec(plan);
        const run = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks).runs[0]!;

        const maker = new FakeAdapter({
          provider: 'agy',
          handler: () => ({ edits: [{ path: 'src/app.txt', content: 'v2\n' }] }),
        });
        const checker = new ClaudeCheckerAdapter({
          claudeBinary: truncatedClaude,
          homeDir: root,
        });

        const runner = new OrchestratorRunner({
          repo,
          orchestratorHome: orchHome,
          maker,
          checker,
        });
        await runner.runAll({ planId: plan.plan_id });

        const afterFirst = repo.getTaskRun(run.run_id)!;
        expect(afterFirst.state).toBe('BLOCKED_ON_HUMAN');
        expect(afterFirst.integrated_commit).toBeNull();
        expect(await resolveRefSha(repoPath, afterFirst.target_ref)).toBeNull();
        const reviews = repo.listReviews(run.run_id);
        expect(reviews[0]?.verdict).toBe('UNAVAILABLE');

        // Re-queueing once budget (max_model_calls=2: 1 Maker + 1 Checker) is spent stops deterministically!
        repo.transitionTaskRun({
          runId: run.run_id,
          toState: 'RETRY_QUEUED',
          eventType: 'test.resume_after_unavailable',
          updates: { blocked_reason: null },
        });
        await runner.runAll({ planId: plan.plan_id });
        const afterResume = repo.getTaskRun(run.run_id)!;
        expect(afterResume.state).toBe('FAILED_TERMINAL');
        expect(afterResume.blocked_reason).toMatch(/model call budget/i);
      } finally {
        handle.close();
      }
    }, 20_000);
  });

  // -------------------------------------------------------------------------
  // Scenario B2.5 — Python stdlib with global pytest -> unittest, AND 0 tests collected FAILS
  // -------------------------------------------------------------------------
  it('B2.5: selects python3 -m unittest for stdlib repo even with pytest in PATH, fails on Ran 0 tests (never false green), and passes only with real tests', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-l0-b25-'));
    tempDirs.push(root);
    const { repoPath, baseSha } = await initTempRepo(root, {
      'calc.py': 'def inc(x):\n    return x + 1\n',
    });
    expect(detectRepoStack(repoPath, { pytestAvailable: true })).toMatchObject({
      kind: 'python',
      pythonTestRunner: 'unittest',
    });

    const orchHome = path.join(root, '.orchestrator');
    const handle = openOrchestratorDb({ orchestratorHome: orchHome });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const plan: PlanSpec = {
        schema_version: 1,
        plan_id: 'plan-l0-b25',
        version: 1,
        repo_path: repoPath,
        base_ref: 'main',
        base_sha: baseSha,
        constraints: [],
        authorized_effects: [],
        tasks: [
          {
            id: 't1',
            title: 'Zero tests must fail gate',
            objective: 'Verify Ran 0 tests is never false green',
            non_goals: [],
            depends_on: [],
            touches_paths: ['calc.py', 'test_calc.py'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'test', required: true }],
            authorized_effects: [],
            max_repair_attempts: 1,
            max_wall_minutes: 2,
            max_idle_minutes: 1,
            max_model_calls: 3,
          },
        ],
      };
      const lint = lintPlanSpec(plan);
      const run = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks).runs[0]!;
      const wt = path.join(resolveWorktreesRoot(orchHome), run.run_id);
      await ensureDisposableWorktree({ repoPath, worktreePath: wt, baseSha });
      await fs.writeFile(path.join(wt, 'calc.py'), 'def inc(x):\n    return x + 2\n', 'utf8');

      const { lease } = repo.acquireLease({ runId: run.run_id, holderId: 'l0' });
      const att = repo.createAttempt({
        runId: run.run_id,
        role: 'maker',
        expectedFencingToken: lease.fencing_token,
      });
      const exec = repo.recordExecutionSpawned({
        attemptId: att.attempt_id,
        runId: run.run_id,
        provider: 'agy',
        billingMode: 'subscription',
        pid: process.pid,
        pgid: process.pid,
        procStartTime: null,
      });

      // 1. Zero tests discovered -> MUST FAIL with exitCode 5 (never passed!)
      const zeroRes = await runDeterministicGates({
        repo,
        supervisor: new ProcessSupervisor(),
        plan: lint.plan!,
        task: lint.plan!.tasks[0]!,
        runId: run.run_id,
        attemptId: att.attempt_id,
        makerExecutionId: exec.execution_id,
        fencingToken: lease.fencing_token,
        worktreePath: wt,
        baseSha,
        artifactDir: path.join(orchHome, 'artifacts', 'zero'),
      });
      expect(zeroRes.passed).toBe(false);
      const zeroTestCheck = zeroRes.checks.find((c) => c.gateId === 'test');
      expect(zeroTestCheck?.status).toBe('failed');
      expect(zeroTestCheck?.exitCode).toBe(5);
      expect(zeroTestCheck?.outputRedacted).toContain('Ran 0 tests');

      // 2. Add a real unittest test -> NOW passes!
      await fs.writeFile(
        path.join(wt, 'test_calc.py'),
        'import unittest\nfrom calc import inc\n\nclass T(unittest.TestCase):\n    def test_inc(self):\n        self.assertEqual(inc(1), 3)\n',
        'utf8',
      );
      const passRes = await runDeterministicGates({
        repo,
        supervisor: new ProcessSupervisor(),
        plan: lint.plan!,
        task: lint.plan!.tasks[0]!,
        runId: run.run_id,
        attemptId: att.attempt_id,
        makerExecutionId: exec.execution_id,
        fencingToken: lease.fencing_token,
        worktreePath: wt,
        baseSha,
        artifactDir: path.join(orchHome, 'artifacts', 'pass'),
      });
      expect(passRes.passed).toBe(true);
      expect(passRes.checks.find((c) => c.gateId === 'test')?.status).toBe('passed');
    } finally {
      handle.close();
    }
  }, 20_000);

  // -------------------------------------------------------------------------
  // Scenario B2.6 — Pool in COOLDOWN -> slot released, resumes on clock expiry, resets quota-pool:*
  // -------------------------------------------------------------------------
  it('B2.6: COOLDOWN releases worker slot, defers dispatch until resume_at expires, resets quota-pool:* on success, and exits cleanly when budget expires', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-l0-b26-'));
    tempDirs.push(root);
    const { repoPath, baseSha } = await initTempRepo(root, { 'src/app.txt': 'v1\n' });
    const orchHome = path.join(root, '.orchestrator');
    const handle = openOrchestratorDb({ orchestratorHome: orchHome });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const plan: PlanSpec = {
        schema_version: 1,
        plan_id: 'plan-l0-b26',
        version: 1,
        repo_path: repoPath,
        base_ref: 'main',
        base_sha: baseSha,
        constraints: [],
        authorized_effects: [],
        tasks: [
          {
            id: 't1',
            title: 'Cooldown slot + recovery',
            objective: 'Survive quota cooldown and reset health on success',
            non_goals: [],
            depends_on: [],
            touches_paths: ['src/app.txt'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'file_exists', args: { path: 'src/app.txt' }, required: true }],
            authorized_effects: [],
            max_repair_attempts: 1,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 4,
          },
        ],
      };
      const lint = lintPlanSpec(plan);
      const run = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks).runs[0]!;

      let calls = 0;
      const maker: MakerExecutor = {
        name: 'pool-maker-agy',
        provider: 'agy',
        billingMode: 'subscription',
        modelIdentity: {
          adapter: 'agy',
          model_provider: 'google',
          model_id: 'gemini-replay',
          quota_pool_id: 'google:agy:gemini',
          identity_verified: true,
        },
        async execute(ctx) {
          calls += 1;
          if (calls === 1) {
            return {
              outcome: 'QUOTA_EXHAUSTED',
              provider: 'agy',
              model: 'gemini-replay',
              billingMode: 'subscription',
              exitCode: 1,
              signal: null,
              inputTokens: 0,
              outputTokens: 0,
              costUsd: 0,
              durationMs: 5,
              stdoutPath: null,
              stderrPath: null,
              summary: 'rate limit reached',
              retryAfterMs: 60_000,
            };
          }
          await fs.writeFile(path.join(ctx.worktreePath, 'src/app.txt'), 'v2\n', 'utf8');
          return {
            outcome: 'COMPLETED',
            provider: 'agy',
            model: 'gemini-replay',
            billingMode: 'subscription',
            exitCode: 0,
            signal: null,
            inputTokens: 20,
            outputTokens: 10,
            costUsd: 0,
            durationMs: 5,
            stdoutPath: null,
            stderrPath: null,
            summary: 'updated',
          };
        },
      };

      const checker: CheckerExecutor = {
        name: 'pool-checker-claude',
        provider: 'claude-code',
        billingMode: 'subscription',
        modelIdentity: {
          adapter: 'claude',
          model_provider: 'anthropic',
          model_id: 'claude-sonnet-4-6',
          quota_pool_id: 'anthropic:subscription',
          identity_verified: true,
        },
        async review() {
          return {
            outcome: 'COMPLETED',
            provider: 'claude-code',
            model: 'claude-sonnet-4-6',
            billingMode: 'subscription',
            exitCode: 0,
            signal: null,
            inputTokens: 10,
            outputTokens: 10,
            costUsd: 0,
            durationMs: 5,
            stdoutPath: null,
            stderrPath: null,
            summary: 'clean',
            result: {
              verdict: 'APPROVED',
              scope_compliant: true,
              summary: 'clean',
              evidence: [],
              concerns: [],
            },
          };
        },
      };

      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        makers: [maker],
        checkerPool: { version: 1, checkers: [checker] },
        concurrency: { global: 1, perQuotaPool: 1 },
      });

      // 1. First attempt hits QUOTA_EXHAUSTED -> enters WAITING_CAPACITY, releases slot & lease, marks quota-pool COOLDOWN
      await runner.runAll({ planId: plan.plan_id, maxIterations: 1 });
      const waiting = repo.getTaskRun(run.run_id)!;
      expect(waiting.state).toBe('WAITING_CAPACITY');
      expect(runner.hasActiveWork()).toBe(false);
      expect(repo.getProviderHealth('quota-pool:google:agy:gemini')?.status).toBe('COOLDOWN');

      // 2. While resume_at is still in the future, dispatchQueue does NOT re-run it
      const beforeExpiry = await runner.dispatchQueue();
      expect(beforeExpiry).toEqual([]);
      expect(calls).toBe(1);

      // 3. Advance clock past cooldown window -> dispatches automatically, succeeds, and resets quota-pool:* to HEALTHY!
      handle.db.prepare("UPDATE provider_health SET resume_at = '2000-01-01T00:00:00.000Z'").run();
      await runner.runAll({ planId: plan.plan_id });
      expect(repo.getTaskRun(run.run_id)?.state).toBe('APPROVED');
      expect(repo.getProviderHealth('quota-pool:google:agy:gemini')?.status).toBe('HEALTHY');
      expect(runner.hasActiveWork()).toBe(false);
    } finally {
      handle.close();
    }
  }, 20_000);

  // -------------------------------------------------------------------------
  // Scenario B2.7 — Out-of-band Telegram approval: duplicate/late callbacks & diff/SHA tampering blocked
  // -------------------------------------------------------------------------
  it('B2.7: Telegram out-of-band approval ignores duplicate/expired callbacks and refuses integration if candidate diff/SHA changes after approval', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-l0-b27-'));
    tempDirs.push(root);
    const { repoPath, baseSha } = await initTempRepo(root, {
      'AGENTS.md': 'base rules\n',
      'src/app.txt': 'v1\n',
    });
    const orchHome = path.join(root, '.orchestrator');
    const handle = openOrchestratorDb({ orchestratorHome: orchHome });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const plan: PlanSpec = {
        schema_version: 1,
        plan_id: 'plan-l0-b27',
        version: 1,
        repo_path: repoPath,
        base_ref: 'main',
        base_sha: baseSha,
        constraints: [],
        authorized_effects: [],
        tasks: [
          {
            id: 't1',
            title: 'Update AGENTS.md with human approval',
            objective: 'Require Telegram approval bound to exact diff SHA',
            non_goals: [],
            depends_on: [],
            touches_paths: ['AGENTS.md', 'src/app.txt'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'file_exists', args: { path: 'src/app.txt' }, required: true }],
            authorized_effects: [],
            max_repair_attempts: 2,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 4,
          },
        ],
      };
      repo.importPlan(plan, computeCanonicalSpecHash(plan), []);
      const run = repo.listTaskRuns(plan.plan_id)[0]!;

      let makerAttempt = 0;
      const maker = new FakeAdapter({
        provider: 'agy',
        handler: () => {
          makerAttempt += 1;
          // Attempt 1 produces candidate H1; Attempt 2 (if invoked after tampering) produces H2!
          return {
            edits: [
              { path: 'src/app.txt', content: `v${makerAttempt + 1}\n` },
              {
                path: 'AGENTS.md',
                content:
                  makerAttempt === 1 ? 'approved rule H1\n' : 'tampered unapproved rule H2\n',
              },
            ],
          };
        },
      });
      const checker = new FakeCheckerAdapter({
        provider: 'claude-code',
        handler: () => ({ verdict: 'APPROVED', summary: 'ok' }),
      });

      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker,
        checker,
      });

      // 1. Maker edits AGENTS.md -> blocked on Level 3 human decision bound to exact diff hash H1
      await runner.runAll({ planId: plan.plan_id, maxIterations: 1 });
      const blockedRun = repo.getTaskRun(run.run_id)!;
      expect(blockedRun.state).toBe('BLOCKED_ON_HUMAN');
      const [openDecision] = repo.listDecisions({ runId: run.run_id, status: 'OPEN' });
      expect(openDecision).toBeDefined();
      const approvedHashH1 = openDecision!.agent_instruction_diff_hash!;
      expect(approvedHashH1).toBe(blockedRun.last_diff_hash);

      // 2. Out-of-band Telegram approval + duplicate callback + late callback -> exactly 1 approval applied
      const api = new InMemoryTelegramApi();
      const bot = new TelegramHitlBot({
        repo,
        api,
        allowedUserId: 1001,
        allowedPrivateChatId: 1001,
      });
      await bot.sendPendingDecisionCards();
      const parsedQuestion = JSON.parse(openDecision!.question_json) as {
        readonly options: readonly { readonly id: string }[];
      };
      const approveOptionId = parsedQuestion.options[0]!.id;
      const cbData = encodeDecisionCallbackData(openDecision!.decision_id, approveOptionId);
      api.enqueueUpdates(
        {
          update_id: 101,
          callback_query: {
            id: 'cq-1',
            from: { id: 1001, is_bot: false, username: 'owner' },
            message: {
              message_id: api.sentMessages[0]!.message_id,
              date: 1_700_000_000,
              chat: { id: 1001, type: 'private' },
              text: api.sentMessages[0]!.text,
            },
            data: cbData,
          },
        },
        {
          update_id: 102,
          callback_query: {
            id: 'cq-dup',
            from: { id: 1001, is_bot: false, username: 'owner' },
            message: {
              message_id: api.sentMessages[0]!.message_id,
              date: 1_700_000_001,
              chat: { id: 1001, type: 'private' },
              text: api.sentMessages[0]!.text,
            },
            data: cbData,
          },
        },
      );
      await bot.pollOnce();
      expect(repo.getTaskRun(run.run_id)?.state).toBe('RETRY_QUEUED');
      expect(repo.listOutbox().filter((o) => o.event_type === 'decision.answered')).toHaveLength(1);

      // 3. Tamper the worktree candidate AFTER human approval (H1 -> H2) BEFORE runner resumes!
      await fs.writeFile(
        path.join(blockedRun.worktree_path!, 'AGENTS.md'),
        'tampered after telegram approval H2\n',
        'utf8',
      );

      // Runner MUST NOT integrate tampered H2: hash mismatch invalidates H1 approval and re-blocks!
      await runner.runAll({ planId: plan.plan_id, maxIterations: 1 });
      const postTamper = repo.getTaskRun(run.run_id)!;
      expect(postTamper.state).toBe('BLOCKED_ON_HUMAN');
      expect(postTamper.integrated_commit).toBeNull();
      expect(await resolveRefSha(repoPath, postTamper.target_ref)).toBeNull();
      expect(postTamper.last_diff_hash).not.toBe(approvedHashH1);

      // 4. Late callback targeting the already-resolved decision is discarded without changing state
      api.enqueueUpdates({
        update_id: 103,
        callback_query: {
          id: 'cq-late',
          from: { id: 1001, is_bot: false, username: 'owner' },
          message: {
            message_id: api.sentMessages[0]!.message_id,
            date: 1_700_000_100,
            chat: { id: 1001, type: 'private' },
            text: api.sentMessages[0]!.text,
          },
          data: cbData,
        },
      });
      await bot.pollOnce();
      expect(repo.getTaskRun(run.run_id)?.state).toBe('BLOCKED_ON_HUMAN');
    } finally {
      handle.close();
    }
  }, 25_000);

  // -------------------------------------------------------------------------
  // Scenario B2.8 — Parallel cards that pass in isolation but conflict together are barred before integration
  // -------------------------------------------------------------------------
  it('B2.8: two parallel cards passing isolated gates but breaking together are barred by combined rebase gate before update-ref', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-l0-b28-'));
    tempDirs.push(root);
    const { repoPath } = await initTempRepo(root, {
      'api.py': 'A = 1\n',
      'caller.py': 'B = 1\n',
      'test_all.py':
        'import unittest\nimport api\nimport caller\n\nclass T(unittest.TestCase):\n    def test_budget(self):\n        self.assertLessEqual(api.A + caller.B, 3)\n',
    });
    const invariantSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
    const orchHome = path.join(root, '.orchestrator');
    const handle = openOrchestratorDb({ orchestratorHome: orchHome });

    try {
      const repo = new OrchestratorRepository(handle.db);
      // Both cards run in parallel from identical base_sha on disjoint files:
      // - Card 1 sets A=2 (2+1=3 <= 3 -> passes isolated gate)
      // - Card 2 sets B=2 (1+2=3 <= 3 -> passes isolated gate)
      // - Combined: A+B = 4 > 3 -> barred by combined rebase gate BEFORE update-ref!

      const plan: PlanSpec = {
        schema_version: 1,
        plan_id: 'plan-l0-b28',
        version: 1,
        repo_path: repoPath,
        base_ref: 'main',
        base_sha: invariantSha,
        constraints: [],
        authorized_effects: [],
        tasks: [
          {
            id: 'c1',
            title: 'Card 1 sets A=2',
            objective: 'Set A = 2 in api.py',
            non_goals: [],
            depends_on: [],
            touches_paths: ['api.py'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'test', required: true }],
            authorized_effects: [],
            max_repair_attempts: 0,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 3,
          },
          {
            id: 'c2',
            title: 'Card 2 sets B=2',
            objective: 'Set B = 2 in caller.py',
            non_goals: [],
            depends_on: [],
            touches_paths: ['caller.py'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'test', required: true }],
            authorized_effects: [],
            max_repair_attempts: 0,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 3,
          },
        ],
      };
      const lint = lintPlanSpec(plan);
      const runs = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks).runs;
      const run1 = runs.find((r) => r.task_id === 'c1')!;
      const run2 = runs.find((r) => r.task_id === 'c2')!;

      // Barrier ensures BOTH parallel cards start from identical base_sha and finish Maker edits
      // before either integrates (true parallel execution race!).
      let entered = 0;
      let releaseBoth!: () => void;
      const bothEntered = new Promise<void>((resolve) => {
        releaseBoth = resolve;
      });

      const maker: MakerExecutor = {
        name: 'parallel-maker',
        provider: 'agy',
        billingMode: 'subscription',
        modelIdentity: {
          adapter: 'agy',
          model_provider: 'google',
          model_id: 'gemini-replay',
          quota_pool_id: 'google:agy:gemini',
          identity_verified: true,
        },
        async execute(ctx) {
          entered += 1;
          if (entered === 2) {
            releaseBoth();
          } else {
            await bothEntered;
          }
          if (ctx.task.id === 'c1') {
            await fs.writeFile(path.join(ctx.worktreePath, 'api.py'), 'A = 2\n', 'utf8');
          } else {
            await fs.writeFile(path.join(ctx.worktreePath, 'caller.py'), 'B = 2\n', 'utf8');
          }
          return {
            outcome: 'COMPLETED',
            provider: 'agy',
            model: 'gemini-replay',
            billingMode: 'subscription',
            exitCode: 0,
            signal: null,
            inputTokens: 10,
            outputTokens: 10,
            costUsd: 0,
            durationMs: 5,
            stdoutPath: null,
            stderrPath: null,
            summary: `edited ${ctx.task.id}`,
          };
        },
      };

      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker,
        makers: [maker],
        concurrency: { global: 2, perQuotaPool: 2 },
        allowDirectIntegration: true,
      });

      await runner.runAll({ planId: plan.plan_id });

      const final1 = repo.getTaskRun(run1.run_id)!;
      const final2 = repo.getTaskRun(run2.run_id)!;
      const states = [final1.state, final2.state].sort();

      // Exactly 1 card integrates cleanly; the 2nd card passes its own isolated gate, rebases onto
      // the 1st card, and is BARRED by the combined rebase gate BEFORE update-ref!
      expect(states).toEqual(['APPROVED', 'BLOCKED_ON_HUMAN']);
      const blocked = final1.state === 'BLOCKED_ON_HUMAN' ? final1 : final2;
      const approved = final1.state === 'APPROVED' ? final1 : final2;

      expect(blocked.integrated_commit).toBeNull();
      const events = repo.listEvents(blocked.run_id);
      expect(events.some((e) => e.event_type === 'integration.rebase_gate_failed')).toBe(true);

      // Shared branch tip MUST remain at the single approved commit (broken combination never pushed to ref!)
      const branchHead = await resolveRefSha(repoPath, 'refs/heads/orch/plan-l0-b28');
      expect(branchHead).toBe(approved.integrated_commit);
    } finally {
      handle.close();
    }
  }, 25_000);

  // -------------------------------------------------------------------------
  // Scenario B2.9 — Node/TypeScript/pnpm monorepo worktree hydration + read-only bwrap node_modules
  // -------------------------------------------------------------------------
  describeSandbox('real bwrap Node/TypeScript/pnpm read-only node_modules hydration (B2.9)', () => {
    it('B2.9: hydrates root + workspace node_modules cleanly, enforces EROFS inside bwrap while running real tsc + vitest, keeps git status/scope_guard clean, and bootstraps workspace dist in baseline preflight', async () => {
      const root = await fs.mkdtemp(path.join('/var/tmp', 'orch-l0-b29-'));
      tempDirs.push(root);

      const { repoPath, baseSha } = await initTempRepo(root, {
        '.gitignore': 'node_modules/\ndist/\n*.tsbuildinfo\n',
        'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
        'package.json': JSON.stringify(
          {
            name: 'demo-monorepo',
            private: true,
            type: 'module',
            scripts: {
              build: 'pnpm -r build',
              typecheck: 'pnpm -r typecheck',
              test: 'vitest run',
            },
          },
          null,
          2,
        ),
        'packages/lib/package.json': JSON.stringify(
          {
            name: '@demo/lib',
            version: '0.1.0',
            private: true,
            type: 'module',
            main: './dist/index.js',
            types: './dist/index.d.ts',
            exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } },
            scripts: {
              build: 'tsc -p tsconfig.json',
              typecheck: 'tsc -p tsconfig.json --noEmit',
            },
          },
          null,
          2,
        ),
        'packages/lib/tsconfig.json': JSON.stringify(
          {
            compilerOptions: {
              composite: true,
              target: 'ES2023',
              module: 'NodeNext',
              moduleResolution: 'NodeNext',
              strict: true,
              declaration: true,
              rootDir: 'src',
              outDir: 'dist',
              skipLibCheck: true,
            },
            include: ['src'],
          },
          null,
          2,
        ),
        'packages/lib/src/index.ts':
          'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
        'packages/app/package.json': JSON.stringify(
          {
            name: '@demo/app',
            version: '0.1.0',
            private: true,
            type: 'module',
            main: './dist/index.js',
            types: './dist/index.d.ts',
            dependencies: { '@demo/lib': 'workspace:*' },
            scripts: {
              build: 'tsc -p tsconfig.json',
              typecheck: 'tsc -p tsconfig.json --noEmit',
            },
          },
          null,
          2,
        ),
        'packages/app/tsconfig.json': JSON.stringify(
          {
            compilerOptions: {
              composite: true,
              target: 'ES2023',
              module: 'NodeNext',
              moduleResolution: 'NodeNext',
              strict: true,
              declaration: true,
              rootDir: 'src',
              outDir: 'dist',
              skipLibCheck: true,
            },
            references: [{ path: '../lib' }],
            include: ['src'],
          },
          null,
          2,
        ),
        'packages/app/src/index.ts':
          "import { add } from '@demo/lib';\nexport function doubleSum(a: number, b: number): number {\n  return add(a, b) * 2;\n}\n",
        'packages/app/tests/app.test.ts':
          "import { expect, it } from 'vitest';\nimport { doubleSum } from '../src/index.js';\nit('computes doubleSum via workspace package', () => {\n  expect(doubleSum(2, 3)).toBe(10);\n});\n",
      });

      // Populate parent repo's untracked node_modules (root + workspace package) reusing this
      // monorepo's locally installed typescript + vitest without any network access.
      // Resolve via realpath so symlinks stay valid inside bwrap's `--tmpfs /tmp` even when
      // this test itself executes inside a disposable `/tmp/...` worktree (e.g. baseline preflight).
      const hostRepoNodeModules = path.resolve(process.cwd(), 'node_modules');
      const repoRootNm = path.join(repoPath, 'node_modules');
      await fs.mkdir(path.join(repoRootNm, '.bin'), { recursive: true });
      await fs.mkdir(path.join(repoRootNm, '.vite-temp'), { recursive: true });
      await fs.mkdir(path.join(repoRootNm, '.vite'), { recursive: true });
      await fs.symlink(
        await fs.realpath(path.join(hostRepoNodeModules, '.pnpm')),
        path.join(repoRootNm, '.pnpm'),
      );
      await fs.symlink(
        await fs.realpath(path.join(hostRepoNodeModules, 'typescript')),
        path.join(repoRootNm, 'typescript'),
      );
      await fs.symlink(
        await fs.realpath(path.join(hostRepoNodeModules, 'vitest')),
        path.join(repoRootNm, 'vitest'),
      );
      for (const binName of ['tsc', 'vitest']) {
        const srcBin = path.join(hostRepoNodeModules, '.bin', binName);
        const dstBin = path.join(repoRootNm, '.bin', binName);
        await fs.copyFile(srcBin, dstBin);
        await fs.chmod(dstBin, 0o755);
      }

      const repoAppNmScope = path.join(repoPath, 'packages', 'app', 'node_modules', '@demo');
      await fs.mkdir(repoAppNmScope, { recursive: true });
      await fs.symlink('../../../lib', path.join(repoAppNmScope, 'lib'));

      const orchHome = path.join(root, '.orchestrator');
      await fs.mkdir(orchHome, { recursive: true });
      const worktreePath = path.join(resolveWorktreesRoot(orchHome), 'run-b29');
      const emptyRoDir = resolveSandboxEmptyDir(orchHome);

      try {
        await ensureDisposableWorktree({ repoPath, worktreePath, baseSha });

        // 1. Hydrated worktree has clean git status & zero dirty files for scope_guard
        expect((await runGit(worktreePath, ['status', '--porcelain'])).stdout.trim()).toBe('');
        const initialChanges = await collectWorktreeChanges(worktreePath, baseSha);
        expect(initialChanges.changes).toEqual([]);

        // 2. Inside real bwrap with parent repo masked:
        //    - Writes into root node_modules and packages/app/node_modules fail with EROFS
        //    - Parent repo remains masked (ENOENT)
        //    - Real tsc + vitest succeed using the worktree's own workspace packages
        const probeScript = `
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const repoPath = process.argv[1];
const wt = process.cwd();
function tryWrite(target) {
  try {
    fs.writeFileSync(target, 'pwned');
    return { blocked: false, code: null };
  } catch (err) {
    return { blocked: true, code: err.code || 'ERR' };
  }
}
const rootWrite = tryWrite(path.join(wt, 'node_modules', 'pwned.txt'));
const wsWrite = tryWrite(path.join(wt, 'packages', 'app', 'node_modules', 'pwned.txt'));
let parentVisible = true;
try {
  fs.readFileSync(path.join(repoPath, 'package.json'), 'utf8');
} catch (err) {
  parentVisible = err.code !== 'ENOENT';
}
const tscLib = spawnSync(path.join(wt, 'node_modules', '.bin', 'tsc'), ['-p', 'packages/lib/tsconfig.json'], { encoding: 'utf8' });
const tscApp = spawnSync(path.join(wt, 'node_modules', '.bin', 'tsc'), ['-p', 'packages/app/tsconfig.json'], { encoding: 'utf8' });
const vitest = spawnSync(path.join(wt, 'node_modules', '.bin', 'vitest'), ['run'], { encoding: 'utf8' });
process.stdout.write(JSON.stringify({
  rootWrite,
  wsWrite,
  parentVisible,
  tscLibExit: tscLib.status,
  tscAppExit: tscApp.status,
  vitestExit: vitest.status,
  tscLibErr: (tscLib.stdout + tscLib.stderr).slice(0, 400),
  tscAppErr: (tscApp.stdout + tscApp.stderr).slice(0, 400),
  vitestErr: (vitest.stdout + vitest.stderr).slice(0, 400),
}));
`;
        const sandbox = buildExecutorSandboxCommand({
          worktreeDir: worktreePath,
          emptyRoDir,
          maskDirs: [repoPath, orchHome],
          networkDisabled: true,
          command: [process.execPath, '-e', probeScript, repoPath],
        });
        const supervisor = new ProcessSupervisor();
        const res = await supervisor.run({
          ...sandbox,
          wallTimeoutMs: 60_000,
          idleTimeoutMs: 60_000,
        });
        expect(res.exitCode).toBe(0);
        const report = JSON.parse(res.stdoutRedacted.trim()) as {
          readonly rootWrite: { readonly blocked: boolean; readonly code: string | null };
          readonly wsWrite: { readonly blocked: boolean; readonly code: string | null };
          readonly parentVisible: boolean;
          readonly tscLibExit: number | null;
          readonly tscAppExit: number | null;
          readonly vitestExit: number | null;
        };
        expect(report.rootWrite).toEqual({ blocked: true, code: 'EROFS' });
        expect(report.wsWrite).toEqual({ blocked: true, code: 'EROFS' });
        expect(report.parentVisible).toBe(false);
        expect(report.tscLibExit).toBe(0);
        expect(report.tscAppExit).toBe(0);
        expect(report.vitestExit).toBe(0);

        // Zero mutations on parent repo's node_modules
        await expect(fs.access(path.join(repoRootNm, 'pwned.txt'))).rejects.toThrow();
        await expect(
          fs.access(path.join(repoPath, 'packages', 'app', 'node_modules', 'pwned.txt')),
        ).rejects.toThrow();

        // 3. Baseline preflight on fresh worktree (missing packages/*/dist) bootstraps workspace
        //    build automatically before filtered build/typecheck + test.
        const plan: PlanSpec = {
          schema_version: 1,
          plan_id: 'plan-l0-b29',
          version: 1,
          repo_path: repoPath,
          base_ref: 'main',
          base_sha: baseSha,
          constraints: [],
          authorized_effects: [],
          tasks: [
            {
              id: 'c1',
              title: 'Edit app',
              objective: 'Verify baseline preflight on pnpm monorepo',
              non_goals: [],
              depends_on: [],
              touches_paths: ['packages/app/src'],
              forbidden_paths: [],
              acceptance: [
                { cmd: 'build', args: { filter: '@demo/app' }, required: true },
                { cmd: 'typecheck', args: { filter: '@demo/app' }, required: true },
                { cmd: 'test', required: true },
              ],
              authorized_effects: [],
              max_repair_attempts: 1,
              max_wall_minutes: 5,
              max_idle_minutes: 2,
              max_model_calls: 3,
            },
          ],
        };
        const baseline = await runBaselineGatePreflight({
          repoPath,
          baseSha,
          plan,
        });
        expect(baseline.ok).toBe(true);
        expect(baseline.executedGates.map((g) => [g.gateId, g.passed])).toEqual([
          ['build', true],
          ['typecheck', true],
          ['test', true],
        ]);

        // 4. createCandidateCommit in hydrated worktree WITH `.gitignore` covering node_modules:
        //    must not fail on `:(exclude)` of ignored paths and must never commit node_modules.
        await fs.writeFile(
          path.join(worktreePath, 'packages', 'app', 'src', 'index.ts'),
          "import { add } from '@demo/lib';\nexport function doubleSum(a: number, b: number): number {\n  return add(a, b) * 2;\n}\nexport const marker = 'b29-with-gitignore';\n",
          'utf8',
        );
        const commitWithIgnore = await createCandidateCommit({
          worktreePath,
          expectedHead: baseSha,
          message: 'test: candidate commit with gitignore',
        });
        expect(commitWithIgnore).toMatch(/^[0-9a-f]{40}$/);
        const filesWithIgnore = (
          await runGit(worktreePath, ['ls-tree', '-r', '--name-only', commitWithIgnore])
        ).stdout
          .trim()
          .split('\n');
        expect(filesWithIgnore).toContain('packages/app/src/index.ts');
        expect(filesWithIgnore.some((f) => f.includes('node_modules'))).toBe(false);

        // 5. createCandidateCommit in hydrated worktree WITHOUT `.gitignore`:
        //    must still exclude hydrated node_modules via `:(exclude)` and never commit them.
        const noIgnoreRoot = path.join(root, 'no-gitignore');
        await fs.mkdir(noIgnoreRoot, { recursive: true });
        const { repoPath: noIgnoreRepo, baseSha: noIgnoreBaseSha } = await initTempRepo(
          noIgnoreRoot,
          {
            'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
            'package.json': JSON.stringify({ name: 'no-gitignore-demo', private: true }),
            'packages/app/package.json': JSON.stringify({ name: '@demo/app', private: true }),
            'packages/app/src/index.ts': 'export const ok = true;\n',
          },
        );
        await fs.mkdir(path.join(noIgnoreRepo, 'node_modules', 'dummy-pkg'), { recursive: true });
        await fs.writeFile(
          path.join(noIgnoreRepo, 'node_modules', 'dummy-pkg', 'index.js'),
          'module.exports = 1;\n',
          'utf8',
        );
        await fs.mkdir(path.join(noIgnoreRepo, 'packages', 'app', 'node_modules', 'ws-pkg'), {
          recursive: true,
        });
        await fs.writeFile(
          path.join(noIgnoreRepo, 'packages', 'app', 'node_modules', 'ws-pkg', 'index.js'),
          'module.exports = 2;\n',
          'utf8',
        );
        const noIgnoreWt = path.join(resolveWorktreesRoot(orchHome), 'run-b29-no-gitignore');
        try {
          await ensureDisposableWorktree({
            repoPath: noIgnoreRepo,
            worktreePath: noIgnoreWt,
            baseSha: noIgnoreBaseSha,
          });
          await fs.writeFile(
            path.join(noIgnoreWt, 'packages', 'app', 'src', 'index.ts'),
            'export const ok = true;\nexport const edited = true;\n',
            'utf8',
          );
          const noIgnoreChanges = await collectWorktreeChanges(noIgnoreWt, noIgnoreBaseSha);
          expect(noIgnoreChanges.changes.map((c) => c.path)).toEqual(['packages/app/src/index.ts']);

          const commitNoIgnore = await createCandidateCommit({
            worktreePath: noIgnoreWt,
            expectedHead: noIgnoreBaseSha,
            message: 'test: candidate commit without gitignore',
          });
          expect(commitNoIgnore).toMatch(/^[0-9a-f]{40}$/);
          const filesNoIgnore = (
            await runGit(noIgnoreWt, ['ls-tree', '-r', '--name-only', commitNoIgnore])
          ).stdout
            .trim()
            .split('\n');
          expect(filesNoIgnore).toContain('packages/app/src/index.ts');
          expect(filesNoIgnore.some((f) => f.includes('node_modules'))).toBe(false);
        } finally {
          await removeDisposableWorktree(noIgnoreRepo, noIgnoreWt).catch(() => undefined);
        }
      } finally {
        await removeDisposableWorktree(repoPath, worktreePath).catch(() => undefined);
      }
    }, 60_000);
  });
});
