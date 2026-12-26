import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PlanSpec } from '@memorybox/contracts';
import { lintPlanSpec } from '@memorybox/orch-core';
import { OrchestratorRepository, openOrchestratorDb } from '@memorybox/orch-persistence';
import {
  ForbiddenSandboxEnvError,
  InitialCommitBlockedError,
  MAX_CONSECUTIVE_IDENTICAL_MAKER_CLI_ERRORS,
  OrchestratorRunner,
  ProcessSupervisor,
  SystemdInhibitor,
  buildExecutorSandboxCommand,
  checkMaskedBinarySymlinks,
  collectWorktreeChanges,
  computeClockDelta,
  createSafeInitialCommit,
  detectRepoStack,
  detectRepoStackAtCommit,
  ensureDisposableWorktree,
  inspectRepoPreflight,
  parseProcStat,
  parseSafeCounterexampleCommand,
  readClockSample,
  readProcessIdentity,
  recoverOrchestratorState,
  resolveGateCatalogAtCommit,
  resolveMemoryBoxContextConfig,
  resolveWorktreesRoot,
  runBaselineGatePreflight,
  runCounterexampleInDisposableWorktree,
  runDeterministicGates,
  runGit,
  runOrchDoctor,
  type CheckerExecutor,
  type MakerExecutor,
} from '../src/index.js';

describe('@memorybox/orch-runtime primitives', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('builds bwrap command with --unshare-user, --unshare-pid, --die-with-parent, --clearenv, MEMORYBOX_ROLE=executor and rejects TELEGRAM_BOT_TOKEN', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-rt-sbx-'));
    tempDirs.push(dir);
    const worktreeDir = path.join(dir, 'wt');
    const emptyRoDir = path.join(dir, 'empty');
    const fakeHome = path.join(dir, 'home');
    await fs.mkdir(path.join(fakeHome, '.memorybox'), { recursive: true });
    await fs.mkdir(path.join(fakeHome, '.orchestrator'), { recursive: true });
    await fs.mkdir(worktreeDir, { recursive: true });

    const cmd = buildExecutorSandboxCommand({
      worktreeDir,
      emptyRoDir,
      homeDir: fakeHome,
      command: ['echo', 'hello'],
    });

    expect(cmd.executable).toBe('bwrap');
    expect(cmd.argv).toContain('--unshare-user');
    expect(cmd.argv).toContain('--unshare-pid');
    expect(cmd.argv).toContain('--die-with-parent');
    expect(cmd.argv).toContain('--clearenv');
    expect(cmd.argv).toContain('MEMORYBOX_ROLE');
    expect(cmd.argv).toContain('executor');
    const bytecodeIdx = cmd.argv.indexOf('PYTHONDONTWRITEBYTECODE');
    expect(bytecodeIdx).toBeGreaterThan(-1);
    expect(cmd.argv[bytecodeIdx - 1]).toBe('--setenv');
    expect(cmd.argv[bytecodeIdx + 1]).toBe('1');
    expect(cmd.argv).toContain(path.join(fakeHome, '.memorybox'));
    expect(cmd.argv).toContain(path.join(fakeHome, '.orchestrator'));

    expect(() =>
      buildExecutorSandboxCommand({
        worktreeDir,
        emptyRoDir,
        homeDir: fakeHome,
        command: ['echo', 'hello'],
        allowlistedEnv: { TELEGRAM_BOT_TOKEN: '123:secret' },
      }),
    ).toThrow(ForbiddenSandboxEnvError);
  });

  it('reads CLOCK_BOOTTIME sample, detects synthetic host suspend, and parses /proc/<pid>/stat with spaces/parens', () => {
    const sample = readClockSample();
    expect(sample.monotonicMs).toBeGreaterThan(0);

    const delta = computeClockDelta(
      { monotonicMs: 1000, boottimeMs: 1000, hasLinuxBoottime: true },
      { monotonicMs: 1500, boottimeMs: 8500, hasLinuxBoottime: true },
    );
    expect(delta.suspendDetected).toBe(true);
    expect(delta.suspendedMs).toBe(7000);
    expect(delta.wallElapsedMs).toBe(7500);

    // Process comm containing spaces and parentheses
    const statLine =
      '4242 (my (weird) proc) S 1 4242 4242 0 -1 4194304 100 0 0 0 1 2 0 0 20 0 1 0 9876543 1000 100 18446744073709551615';
    const parsed = parseProcStat(statLine, 4242);
    expect(parsed).toEqual({ pid: 4242, pgid: 4242, procStartTime: '9876543', state: 'S' });

    const selfId = readProcessIdentity(process.pid);
    expect(selfId?.pid).toBe(process.pid);
    expect(selfId?.procStartTime).not.toBeNull();
  });

  it('supervises process with idle timeout, kills process group, and redacts secrets in artifact logs', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-rt-sup-'));
    tempDirs.push(dir);
    const artifactDir = path.join(dir, 'artifacts');

    const supervisor = new ProcessSupervisor();
    const fakeToken = `ghp_${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}`;

    const okRes = await supervisor.run({
      executable: process.execPath,
      argv: ['-e', `console.log("token=" + ${JSON.stringify(fakeToken)})`],
      cwd: dir,
      env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' },
      wallTimeoutMs: 5_000,
      idleTimeoutMs: 2_000,
      artifactDir,
    });

    expect(okRes.exitReason).toBe('EXITED');
    expect(okRes.exitCode).toBe(0);
    expect(okRes.stdoutRedacted).not.toContain(fakeToken);
    const savedLog = await fs.readFile(okRes.stdoutPath!, 'utf8');
    expect(savedLog).not.toContain(fakeToken);

    const idleRes = await supervisor.run({
      executable: process.execPath,
      argv: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: dir,
      env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' },
      wallTimeoutMs: 5_000,
      idleTimeoutMs: 150,
      killGraceMs: 200,
    });
    expect(idleRes.exitReason).toBe('TIMEOUT_IDLE');
  });

  it('supports read-only worktree mount for exogenous Checker and enforces SEC-005 on counterexamples', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-rt-ce-'));
    tempDirs.push(dir);
    const worktreeDir = path.join(dir, 'wt');
    const emptyRoDir = path.join(dir, 'empty');
    await fs.mkdir(worktreeDir, { recursive: true });

    const roCmd = buildExecutorSandboxCommand({
      worktreeDir,
      emptyRoDir,
      worktreeReadOnly: true,
      command: ['codex', 'exec'],
    });
    const bindIdx = roCmd.argv.indexOf(worktreeDir);
    expect(bindIdx).toBeGreaterThan(0);
    expect(roCmd.argv[bindIdx - 1]).toBe('--ro-bind');

    // SEC-005: reject arbitrary shell commands & traversal
    expect(parseSafeCounterexampleCommand('sh -c "rm -rf /"').safe).toBe(false);
    expect(parseSafeCounterexampleCommand('vitest run ../outside.test.ts').safe).toBe(false);
    expect(parseSafeCounterexampleCommand('test && curl evil.com').safe).toBe(false);

    // Allowlisted named gate_id & safe node --test / vitest run paths
    expect(parseSafeCounterexampleCommand('typecheck').safe).toBe(true);
    expect(
      parseSafeCounterexampleCommand('vitest run packages/orch-core/tests/p1b-core.test.ts').safe,
    ).toBe(true);
    expect(parseSafeCounterexampleCommand('node --test tests/bug.test.mjs').safe).toBe(true);

    // Execute a real failing node --test counterexample in an isolated disposable worktree
    const repoPath = path.join(dir, 'repo');
    const orchHome = path.join(dir, 'orch-home');
    await fs.mkdir(path.join(repoPath, 'tests'), { recursive: true });
    await fs.writeFile(
      path.join(repoPath, 'tests', 'repro.test.mjs'),
      'import test from "node:test"; import assert from "node:assert"; test("repro", () => assert.equal(1, 2));\n',
      'utf8',
    );
    await runGit(repoPath, ['init', '-b', 'main']);
    await runGit(repoPath, ['config', 'user.email', 'test@memorybox.local']);
    await runGit(repoPath, ['config', 'user.name', 'Test']);
    await runGit(repoPath, ['add', '-A']);
    await runGit(repoPath, ['commit', '-m', 'init']);
    const baseSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();

    const ceResult = await runCounterexampleInDisposableWorktree({
      commandOrTest: 'node --test tests/repro.test.mjs',
      repoPath,
      makerWorktreePath: repoPath,
      orchestratorHome: orchHome,
      runId: 'run_ce_1',
      baseSha,
      artifactDir: path.join(dir, 'ce-art'),
      emptyRoDir,
      supervisor: new ProcessSupervisor(),
      allowUnsandboxedForTest: true,
    });
    expect(ceResult.status).toBe('confirmed');
    expect(ceResult.exitCode).not.toBe(0);
  });

  it('mounts only the verified own worktree gitdir read-only for codexRuntime and rejects tampered .git pointers', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-rt-gitdir-'));
    tempDirs.push(dir);
    const repoPath = path.join(dir, 'repo');
    const orchHome = path.join(dir, '.orchestrator');
    const emptyRoDir = path.join(dir, 'empty');
    await fs.mkdir(repoPath, { recursive: true });
    await fs.mkdir(orchHome, { recursive: true });
    await fs.writeFile(path.join(repoPath, 'seed.txt'), 'secret\n', 'utf8');
    await runGit(repoPath, ['init', '-b', 'main']);
    await runGit(repoPath, ['config', 'user.email', 'test@memorybox.local']);
    await runGit(repoPath, ['config', 'user.name', 'Test']);
    await runGit(repoPath, ['add', '-A']);
    await runGit(repoPath, ['commit', '-m', 'init']);
    const baseSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();

    const worktreesRoot = resolveWorktreesRoot(orchHome);
    const runA = path.join(worktreesRoot, 'run-a');
    const runB = path.join(worktreesRoot, 'run-b');
    await ensureDisposableWorktree({ repoPath, worktreePath: runA, baseSha });
    await ensureDisposableWorktree({ repoPath, worktreePath: runB, baseSha });

    const realRepo = await fs.realpath(repoPath);
    const gitDirA = path.join(realRepo, '.git', 'worktrees', 'run-a');
    const gitDirB = path.join(realRepo, '.git', 'worktrees', 'run-b');

    const cmd = buildExecutorSandboxCommand({
      worktreeDir: runA,
      emptyRoDir,
      maskDirs: [repoPath, orchHome],
      codexRuntime: { reviewSource: runA, access: 'maker' },
      command: ['codex', 'exec'],
    });

    const tmpfsRepoIdx = cmd.argv.findIndex(
      (arg, idx) => arg === '--tmpfs' && cmd.argv[idx + 1] === repoPath,
    );
    const roBindGitDirIdx = cmd.argv.findIndex(
      (arg, idx) =>
        arg === '--ro-bind' && cmd.argv[idx + 1] === gitDirA && cmd.argv[idx + 2] === gitDirA,
    );
    const remountRepoIdx = cmd.argv.findIndex(
      (arg, idx) => arg === '--remount-ro' && cmd.argv[idx + 1] === repoPath,
    );
    expect(tmpfsRepoIdx).toBeGreaterThan(-1);
    expect(roBindGitDirIdx).toBeGreaterThan(tmpfsRepoIdx);
    expect(remountRepoIdx).toBeGreaterThan(roBindGitDirIdx);
    expect(cmd.argv).not.toContain(gitDirB);
    // orchHome stays masked via emptyRoDir, not tmpfs.
    expect(
      cmd.argv.findIndex(
        (arg, idx) =>
          arg === '--ro-bind' && cmd.argv[idx + 1] === emptyRoDir && cmd.argv[idx + 2] === orchHome,
      ),
    ).toBeGreaterThan(-1);

    // Clean review tree (no .git file) keeps repo masked with emptyRoDir and mounts no gitdir.
    const cleanReviewDir = path.join(dir, 'review-clean');
    await fs.mkdir(cleanReviewDir, { recursive: true });
    const checkerCmd = buildExecutorSandboxCommand({
      worktreeDir: runA,
      emptyRoDir,
      worktreeReadOnly: true,
      maskDirs: [repoPath, runA, orchHome],
      codexRuntime: { reviewSource: cleanReviewDir },
      command: ['codex', 'exec'],
    });
    expect(checkerCmd.argv).not.toContain(gitDirA);
    expect(
      checkerCmd.argv.findIndex(
        (arg, idx) =>
          arg === '--ro-bind' &&
          checkerCmd.argv[idx + 1] === emptyRoDir &&
          checkerCmd.argv[idx + 2] === repoPath,
      ),
    ).toBeGreaterThan(-1);

    // Tampered .git pointing to sibling worktree gitdir must be rejected (fail closed).
    await fs.writeFile(path.join(runA, '.git'), `gitdir: ${gitDirB}\n`, 'utf8');
    const siblingTamperCmd = buildExecutorSandboxCommand({
      worktreeDir: runA,
      emptyRoDir,
      maskDirs: [repoPath, orchHome],
      codexRuntime: { reviewSource: runA, access: 'maker' },
      command: ['codex', 'exec'],
    });
    expect(siblingTamperCmd.argv).not.toContain(gitDirB);
    expect(siblingTamperCmd.argv).not.toContain(gitDirA);

    // Tampered .git pointing to <repo>/.git or orchHome must be rejected.
    await fs.writeFile(path.join(runA, '.git'), `gitdir: ${path.join(realRepo, '.git')}\n`, 'utf8');
    const commonGitTamperCmd = buildExecutorSandboxCommand({
      worktreeDir: runA,
      emptyRoDir,
      maskDirs: [repoPath, orchHome],
      codexRuntime: { reviewSource: runA, access: 'maker' },
      command: ['codex', 'exec'],
    });
    expect(commonGitTamperCmd.argv).not.toContain(path.join(realRepo, '.git'));

    // Symlink .git must be rejected.
    await fs.rm(path.join(runA, '.git'));
    await fs.symlink(path.join(runB, '.git'), path.join(runA, '.git'));
    const symlinkTamperCmd = buildExecutorSandboxCommand({
      worktreeDir: runA,
      emptyRoDir,
      maskDirs: [repoPath, orchHome],
      codexRuntime: { reviewSource: runA, access: 'maker' },
      command: ['codex', 'exec'],
    });
    expect(symlinkTamperCmd.argv).not.toContain(gitDirB);
    expect(symlinkTamperCmd.argv).not.toContain(gitDirA);
  });

  it('runs Python deterministic gates cleanly without pnpm/typecheck, keeps worktree diff clean, and fails closed when no valid gate applies', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-rt-pystack-'));
    tempDirs.push(dir);
    const repoPath = path.join(dir, 'foco-repo');
    await fs.mkdir(path.join(repoPath, 'tests'), { recursive: true });
    await fs.writeFile(
      path.join(repoPath, 'foco.py'),
      'def add(a, b):\n    return a + b\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(repoPath, 'tests', 'test_foco.py'),
      'import unittest\nfrom foco import add\n\nclass TestFoco(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n',
      'utf8',
    );
    await runGit(repoPath, ['init', '-b', 'main']);
    await runGit(repoPath, ['config', 'user.email', 'test@memorybox.local']);
    await runGit(repoPath, ['config', 'user.name', 'Test']);
    await runGit(repoPath, ['add', '-A']);
    await runGit(repoPath, ['commit', '-m', 'seed']);
    const baseSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();

    expect(detectRepoStack(repoPath).kind).toBe('python');

    const orchHome = path.join(dir, 'orch');
    const handle = openOrchestratorDb({ dbPath: path.join(orchHome, 'state.sqlite') });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const plan: PlanSpec = {
        schema_version: 1,
        plan_id: 'plan-py-gate',
        version: 1,
        repo_path: repoPath,
        base_ref: 'main',
        base_sha: baseSha,
        constraints: [],
        authorized_effects: [],
        tasks: [
          {
            id: 't1',
            title: 'Update foco.py',
            objective: 'Add multiply helper',
            non_goals: [],
            depends_on: [],
            touches_paths: ['foco.py'],
            forbidden_paths: [],
            acceptance: [
              { cmd: 'typecheck', required: true },
              { cmd: 'test', required: true },
            ],
            authorized_effects: [],
            max_repair_attempts: 2,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 4,
          },
          {
            id: 't2',
            title: 'Only inapplicable typecheck',
            objective: 'Must fail closed when zero valid required checks execute',
            non_goals: [],
            depends_on: [],
            touches_paths: ['foco.py'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'typecheck', required: true }],
            authorized_effects: [],
            max_repair_attempts: 2,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 4,
          },
        ],
      };
      const lint = lintPlanSpec(plan);
      expect(lint.valid).toBe(true);
      const runs = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks).runs;
      const run1 = runs.find((r) => r.task_id === 't1')!;
      const run2 = runs.find((r) => r.task_id === 't2')!;

      const worktree1 = path.join(resolveWorktreesRoot(orchHome), run1.run_id);
      await ensureDisposableWorktree({ repoPath, worktreePath: worktree1, baseSha });
      await fs.writeFile(
        path.join(worktree1, 'foco.py'),
        'def add(a, b):\n    return a + b\n\ndef mul(a, b):\n    return a * b\n',
        'utf8',
      );
      const { lease: lease1 } = repo.acquireLease({ runId: run1.run_id, holderId: 'test' });
      const att1 = repo.createAttempt({
        runId: run1.run_id,
        role: 'maker',
        expectedFencingToken: lease1.fencing_token,
      });
      const exec1 = repo.recordExecutionSpawned({
        attemptId: att1.attempt_id,
        runId: run1.run_id,
        provider: 'claude-code',
        billingMode: 'subscription',
        pid: null,
        pgid: null,
        procStartTime: null,
      });

      const gateRes1 = await runDeterministicGates({
        repo,
        supervisor: new ProcessSupervisor(),
        plan,
        task: plan.tasks[0]!,
        runId: run1.run_id,
        attemptId: att1.attempt_id,
        makerExecutionId: exec1.execution_id,
        fencingToken: lease1.fencing_token,
        worktreePath: worktree1,
        baseSha,
        artifactDir: path.join(dir, 'art1'),
      });
      expect(gateRes1.passed).toBe(true);
      expect(gateRes1.checks.find((c) => c.gateId === 'typecheck')?.status).toBe('skipped');
      expect(gateRes1.checks.find((c) => c.gateId === 'test')?.status).toBe('passed');
      // Worktree diffHash must stay identical after Python tests (no __pycache__ / .pytest_cache)
      const afterChanges = await collectWorktreeChanges(worktree1, baseSha);
      expect(afterChanges.diffHash).toBe(gateRes1.diffHash);

      // Task 2 has ONLY `typecheck` on a pure Python repo -> must fail closed!
      const { lease: lease2 } = repo.acquireLease({ runId: run2.run_id, holderId: 'test' });
      const att2 = repo.createAttempt({
        runId: run2.run_id,
        role: 'maker',
        expectedFencingToken: lease2.fencing_token,
      });
      const exec2 = repo.recordExecutionSpawned({
        attemptId: att2.attempt_id,
        runId: run2.run_id,
        provider: 'claude-code',
        billingMode: 'subscription',
        pid: null,
        pgid: null,
        procStartTime: null,
      });
      const gateRes2 = await runDeterministicGates({
        repo,
        supervisor: new ProcessSupervisor(),
        plan,
        task: plan.tasks[1]!,
        runId: run2.run_id,
        attemptId: att2.attempt_id,
        makerExecutionId: exec2.execution_id,
        fencingToken: lease2.fencing_token,
        worktreePath: worktree1,
        baseSha,
        artifactDir: path.join(dir, 'art2'),
      });
      expect(gateRes2.passed).toBe(false);
      expect(gateRes2.checks.find((c) => c.gateId === 'typecheck')?.status).toBe('skipped');
      expect(gateRes2.checks.find((c) => c.gateId === 'stack_gate_guard')?.status).toBe('errored');
    } finally {
      handle.close();
    }
  }, 15_000);

  it('isolates missing repo/worktree failures during recovery and execution without affecting other projects', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-rt-isolated-rec-'));
    tempDirs.push(dir);
    const deadRepo = path.join(dir, 'deleted-expense-cli');
    const liveRepo = path.join(dir, 'live-project');
    for (const r of [deadRepo, liveRepo]) {
      await fs.mkdir(r, { recursive: true });
      await fs.writeFile(path.join(r, 'app.txt'), 'init\n', 'utf8');
      await runGit(r, ['init', '-b', 'main']);
      await runGit(r, ['config', 'user.email', 'test@memorybox.local']);
      await runGit(r, ['config', 'user.name', 'Test']);
      await runGit(r, ['add', '-A']);
      await runGit(r, ['commit', '-m', 'seed']);
    }
    const deadSha = (await runGit(deadRepo, ['rev-parse', 'HEAD'])).stdout.trim();
    const liveSha = (await runGit(liveRepo, ['rev-parse', 'HEAD'])).stdout.trim();

    const orchHome = path.join(dir, 'orch');
    const handle = openOrchestratorDb({ dbPath: path.join(orchHome, 'state.sqlite') });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const makePlan = (planId: string, repoPath: string, baseSha: string): PlanSpec => ({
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
            title: 'Update app',
            objective: 'Edit app.txt',
            non_goals: [],
            depends_on: [],
            touches_paths: ['app.txt'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'file_exists', args: { path: 'app.txt' }, required: true }],
            authorized_effects: [],
            max_repair_attempts: 2,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 4,
          },
        ],
      });
      const deadLint = lintPlanSpec(makePlan('plan-dead', deadRepo, deadSha));
      const liveLint = lintPlanSpec(makePlan('plan-live', liveRepo, liveSha));
      const deadRun = repo.importPlan(deadLint.plan!, deadLint.spec_hash!, deadLint.task_risks)
        .runs[0]!;
      const liveRun = repo.importPlan(liveLint.plan!, liveLint.spec_hash!, liveLint.task_risks)
        .runs[0]!;

      // Create real worktrees and put both runs in EXECUTING, then delete deadRepo
      const deadWt = path.join(resolveWorktreesRoot(orchHome), deadRun.run_id);
      const liveWt = path.join(resolveWorktreesRoot(orchHome), liveRun.run_id);
      await ensureDisposableWorktree({
        repoPath: deadRepo,
        worktreePath: deadWt,
        baseSha: deadSha,
      });
      await ensureDisposableWorktree({
        repoPath: liveRepo,
        worktreePath: liveWt,
        baseSha: liveSha,
      });

      for (const [run, wt] of [
        [deadRun, deadWt],
        [liveRun, liveWt],
      ] as const) {
        const { lease } = repo.acquireLease({ runId: run.run_id, holderId: 'crashed' });
        repo.transitionTaskRun({
          runId: run.run_id,
          toState: 'PREPARING',
          expectedFencingToken: lease.fencing_token,
          eventType: 'run.started',
          updates: { worktree_path: wt },
        });
        repo.transitionTaskRun({
          runId: run.run_id,
          toState: 'EXECUTING',
          expectedFencingToken: lease.fencing_token,
          eventType: 'attempt.started',
        });
      }

      // Simulate reboot wiping /tmp/deleted-expense-cli while stale worktree .git still exists
      await fs.rm(deadRepo, { recursive: true, force: true });

      const report = await recoverOrchestratorState({ repo, orchestratorHome: orchHome });
      expect(report.recoveredRuns).toHaveLength(2);
      expect(repo.getTaskRun(deadRun.run_id)?.state).toBe('BLOCKED_ON_HUMAN');
      expect(repo.getTaskRun(deadRun.run_id)?.blocked_reason).toContain('unavailable');
      expect(repo.getTaskRun(liveRun.run_id)?.state).toBe('RETRY_QUEUED');
    } finally {
      handle.close();
    }
  });

  it('fails fast after 3 consecutive identical Maker CLI_ERRORs, and fails over cleanly on eligible Maker/Checker CLI_ERRORs while never failing over after valid code rejection', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-rt-cli-error-'));
    tempDirs.push(dir);
    const repoPath = path.join(dir, 'repo');
    await fs.mkdir(repoPath, { recursive: true });
    await fs.writeFile(path.join(repoPath, 'app.txt'), 'init\n', 'utf8');
    await runGit(repoPath, ['init', '-b', 'main']);
    await runGit(repoPath, ['config', 'user.email', 'test@memorybox.local']);
    await runGit(repoPath, ['config', 'user.name', 'Test']);
    await runGit(repoPath, ['add', '-A']);
    await runGit(repoPath, ['commit', '-m', 'seed']);
    const baseSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();

    const makePlan = (planId: string): PlanSpec => ({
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
          title: 'Update app',
          objective: 'Write done into app.txt',
          non_goals: [],
          depends_on: [],
          touches_paths: ['app.txt'],
          forbidden_paths: [],
          acceptance: [{ cmd: 'grep', args: { path: 'app.txt', pattern: 'done' }, required: true }],
          authorized_effects: [],
          max_repair_attempts: 3,
          max_wall_minutes: 5,
          max_idle_minutes: 2,
          max_model_calls: 12,
        },
      ],
    });

    const orchHome = path.join(dir, 'orch');
    const handle = openOrchestratorDb({ dbPath: path.join(orchHome, 'state.sqlite') });
    try {
      const repo = new OrchestratorRepository(handle.db);

      // 1. Single Maker returning identical CLI_ERROR -> stops at 3 calls (NOT 12!) and fires onRunStateChanged
      const lint1 = lintPlanSpec(makePlan('plan-failfast'));
      const run1 = repo.importPlan(lint1.plan!, lint1.spec_hash!, lint1.task_risks).runs[0]!;
      let maker1Calls = 0;
      const notifiedStates: string[] = [];
      const brokenMaker: MakerExecutor = {
        name: 'broken-claude',
        provider: 'claude-code',
        billingMode: 'subscription',
        modelIdentity: {
          adapter: 'claude',
          model_provider: 'anthropic',
          model_id: 'claude-sonnet-4-6',
          quota_pool_id: 'anthropic:subscription',
          identity_verified: true,
        },
        execute: async () => {
          maker1Calls += 1;
          return {
            outcome: 'CLI_ERROR',
            provider: 'claude-code',
            billingMode: 'subscription',
            exitCode: 1,
            signal: null,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            durationMs: 10,
            stdoutPath: null,
            stderrPath: null,
            summary: 'identical cli infra crash',
          };
        },
      };
      const runner1 = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: brokenMaker,
        allowDirectIntegration: true,
        sleep: async () => undefined,
        hooks: {
          onRunStateChanged: (r) => {
            notifiedStates.push(`${r.run_id}:${r.state}`);
          },
        },
      });
      await runner1.runAll({ runId: run1.run_id });
      expect(maker1Calls).toBe(MAX_CONSECUTIVE_IDENTICAL_MAKER_CLI_ERRORS);
      expect(repo.getTaskRun(run1.run_id)?.state).toBe('BLOCKED_ON_HUMAN');
      expect(repo.getTaskRun(run1.run_id)?.model_calls_used).toBe(
        MAX_CONSECUTIVE_IDENTICAL_MAKER_CLI_ERRORS,
      );
      expect(notifiedStates).toEqual([`${run1.run_id}:BLOCKED_ON_HUMAN`]);
      expect(repo.getProviderHealth('claude-code')?.status).toBe('COOLDOWN');
      expect(repo.getProviderHealth('claude-code')?.resume_at).not.toBeNull();
      // Reset provider health before independent scenario #2 sharing this SQLite DB
      repo.recordProviderSuccess('claude-code');

      // 2. Checker CLI_ERROR failover -> codex fails twice with identical CLI_ERROR, fails over to exogenous agy -> APPROVED!
      const lint2 = lintPlanSpec(makePlan('plan-checker-failover'));
      const run2 = repo.importPlan(lint2.plan!, lint2.spec_hash!, lint2.task_risks).runs[0]!;
      const goodMaker: MakerExecutor = {
        name: 'good-claude',
        provider: 'claude-code',
        billingMode: 'subscription',
        modelIdentity: {
          adapter: 'claude',
          model_provider: 'anthropic',
          model_id: 'claude-sonnet-4-6',
          quota_pool_id: 'anthropic:good',
          identity_verified: true,
        },
        execute: async (ctx) => {
          await fs.writeFile(path.join(ctx.worktreePath, 'app.txt'), 'done\n', 'utf8');
          return {
            outcome: 'COMPLETED',
            provider: 'claude-code',
            billingMode: 'subscription',
            exitCode: 0,
            signal: null,
            inputTokens: 10,
            outputTokens: 10,
            costUsd: 0,
            durationMs: 10,
            stdoutPath: null,
            stderrPath: null,
            summary: 'ok',
          };
        },
      };
      let codexCalls = 0;
      const brokenCodexChecker: CheckerExecutor = {
        name: 'codex-checker',
        provider: 'codex',
        billingMode: 'subscription',
        modelIdentity: {
          adapter: 'codex',
          model_provider: 'openai',
          model_id: 'gpt-6.2-sol',
          quota_pool_id: 'openai:subscription',
          identity_verified: true,
        },
        review: async () => {
          codexCalls += 1;
          return {
            outcome: 'CLI_ERROR',
            provider: 'codex',
            billingMode: 'subscription',
            exitCode: 1,
            signal: null,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            durationMs: 10,
            stdoutPath: null,
            stderrPath: null,
            summary: 'codex transport crash',
          };
        },
      };
      let agyCalls = 0;
      const healthyAgyChecker: CheckerExecutor = {
        name: 'agy-checker',
        provider: 'agy',
        billingMode: 'subscription',
        modelIdentity: {
          adapter: 'agy',
          model_provider: 'google',
          model_id: 'gemini-4-neon-medium',
          quota_pool_id: 'google:agy:gemini',
          identity_verified: true,
        },
        review: async () => {
          agyCalls += 1;
          return {
            outcome: 'COMPLETED',
            provider: 'agy',
            billingMode: 'subscription',
            exitCode: 0,
            signal: null,
            inputTokens: 10,
            outputTokens: 10,
            costUsd: 0,
            durationMs: 10,
            stdoutPath: null,
            stderrPath: null,
            summary: 'approved',
            result: {
              verdict: 'APPROVED',
              scope_compliant: true,
              summary: 'approved',
              evidence: [],
              concerns: [],
            },
          };
        },
      };
      const runner2 = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: goodMaker,
        sleep: async () => undefined,
        checkerPool: { version: 1, checkers: [brokenCodexChecker, healthyAgyChecker] },
      });
      await runner2.runAll({ runId: run2.run_id });
      expect(codexCalls).toBe(2);
      expect(agyCalls).toBe(1);
      expect(repo.getTaskRun(run2.run_id)?.state).toBe('APPROVED');

      // 3. Valid code rejection NEVER triggers failover to another Checker
      const lint3 = lintPlanSpec(makePlan('plan-valid-rejection'));
      const run3 = repo.importPlan(lint3.plan!, lint3.spec_hash!, lint3.task_risks).runs[0]!;
      let agyCallsOnReject = 0;
      const rejectingCodex: CheckerExecutor = {
        ...brokenCodexChecker,
        modelIdentity: { ...brokenCodexChecker.modelIdentity, quota_pool_id: 'openai:reject-test' },
        review: async () => ({
          outcome: 'COMPLETED',
          provider: 'codex',
          billingMode: 'subscription',
          exitCode: 0,
          signal: null,
          inputTokens: 10,
          outputTokens: 10,
          costUsd: 0,
          durationMs: 10,
          stdoutPath: null,
          stderrPath: null,
          summary: 'defect found',
          result: {
            verdict: 'REJECTED_WITH_EVIDENCE',
            scope_compliant: true,
            summary: 'defect found',
            evidence: [{ file: 'app.txt', line: 1, violation: 'missing trailing marker' }],
            concerns: [],
          },
        }),
      };
      const standbyAgy: CheckerExecutor = {
        ...healthyAgyChecker,
        modelIdentity: { ...healthyAgyChecker.modelIdentity, quota_pool_id: 'google:reject-test' },
        review: async (ctx) => {
          agyCallsOnReject += 1;
          return healthyAgyChecker.review(ctx);
        },
      };
      const runner3 = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: goodMaker,
        checkerPool: { version: 1, checkers: [rejectingCodex, standbyAgy] },
      });
      await runner3.runAll({ runId: run3.run_id, maxIterations: 1 });
      expect(agyCallsOnReject).toBe(0);
      expect(repo.getTaskRun(run3.run_id)?.state).toBe('RETRY_QUEUED');

      // 4. Flexible Makers failover after 3 consecutive identical CLI_ERRORs while preserving Checker exogeneity
      const lint4 = lintPlanSpec(makePlan('plan-maker-failover'));
      const run4 = repo.importPlan(lint4.plan!, lint4.spec_hash!, lint4.task_risks).runs[0]!;
      let failingMakerCalls = 0;
      let backupMakerCalls = 0;
      const failingMakerA: MakerExecutor = {
        ...brokenMaker,
        modelIdentity: {
          ...brokenMaker.modelIdentity,
          quota_pool_id: 'anthropic:failover-a',
        },
        execute: async () => {
          failingMakerCalls += 1;
          return {
            outcome: 'CLI_ERROR',
            provider: 'claude-code',
            billingMode: 'subscription',
            exitCode: 1,
            signal: null,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            durationMs: 10,
            stdoutPath: null,
            stderrPath: null,
            summary: 'maker A persistent cli crash',
          };
        },
      };
      const backupMakerB: MakerExecutor = {
        name: 'backup-codex-maker',
        provider: 'codex',
        billingMode: 'subscription',
        modelIdentity: {
          adapter: 'codex',
          model_provider: 'openai',
          model_id: 'gpt-6.2-sol',
          quota_pool_id: 'openai:failover-b',
          identity_verified: true,
        },
        execute: async (ctx) => {
          backupMakerCalls += 1;
          await fs.writeFile(path.join(ctx.worktreePath, 'app.txt'), 'done\n', 'utf8');
          return {
            outcome: 'COMPLETED',
            provider: 'codex',
            billingMode: 'subscription',
            exitCode: 0,
            signal: null,
            inputTokens: 10,
            outputTokens: 10,
            costUsd: 0,
            durationMs: 10,
            stdoutPath: null,
            stderrPath: null,
            summary: 'backup maker ok',
          };
        },
      };
      let exogenousCheckerCalls = 0;
      const exogenousAgy: CheckerExecutor = {
        ...healthyAgyChecker,
        modelIdentity: {
          ...healthyAgyChecker.modelIdentity,
          quota_pool_id: 'google:failover-check',
        },
        review: async (ctx) => {
          exogenousCheckerCalls += 1;
          return healthyAgyChecker.review(ctx);
        },
      };
      const runner4 = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: failingMakerA,
        makers: [failingMakerA, backupMakerB],
        sleep: async () => undefined,
        checkerPool: { version: 1, checkers: [exogenousAgy] },
      });
      await runner4.runAll({ runId: run4.run_id });
      expect(failingMakerCalls).toBe(MAX_CONSECUTIVE_IDENTICAL_MAKER_CLI_ERRORS);
      expect(backupMakerCalls).toBe(1);
      expect(exogenousCheckerCalls).toBe(1);
      expect(repo.getTaskRun(run4.run_id)?.state).toBe('APPROVED');
    } finally {
      handle.close();
    }
  }, 20_000);

  it('reads .orch/gate.yml strictly from baseSha, runs doctor/inhibit/preflight checks, and enforces 0 retries on ENVIRONMENT_ERROR + [10s,1m,5m] backoff on TRANSIENT_ERROR', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-rt-v22a-'));
    tempDirs.push(dir);

    // 1. Masked symlink probe detects symlink pointing into ~/.codex
    const fakeHome = path.join(dir, 'home');
    const fakeBin = path.join(fakeHome, '.local', 'bin');
    const fakeCodexDir = path.join(fakeHome, '.codex');
    await fs.mkdir(fakeBin, { recursive: true });
    await fs.mkdir(fakeCodexDir, { recursive: true });
    const realTarget = path.join(fakeCodexDir, 'codex-real');
    await fs.writeFile(realTarget, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    await fs.symlink(realTarget, path.join(fakeBin, 'codex'));

    const symlinkCheck = checkMaskedBinarySymlinks({
      binaries: ['codex'],
      pathEnv: fakeBin,
      homeDir: fakeHome,
      orchestratorHome: path.join(fakeHome, '.orchestrator'),
    });
    expect(symlinkCheck.status).toBe('fail');
    expect(symlinkCheck.message).toContain('.codex');

    // Doctor with mocked bwrap + mocked probes
    const doctorReport = await runOrchDoctor({
      homeDir: fakeHome,
      orchestratorHome: path.join(fakeHome, '.orchestrator'),
      pathEnv: fakeBin,
      socketPath: path.join(dir, 'missing.sock'),
      probeBwrap: () => ({ available: true, reason: null }),
      execSyncProbe: () => ({ ok: true, stdout: 'v1.0.0', stderr: '' }),
    });
    expect(doctorReport.ok).toBe(false);
    expect(doctorReport.checks.find((c) => c.id === 'masked_symlinks')?.status).toBe('fail');
    expect(doctorReport.checks.find((c) => c.id === 'daemon_sock')?.status).toBe('warn');

    // 2. SystemdInhibitor graceful fallback when binary is absent
    let fallbackMsg = '';
    const inhibitor = new SystemdInhibitor({
      binary: '/nonexistent/systemd-inhibit-binary',
      onFallback: (reason) => {
        fallbackMsg = reason;
      },
    });
    inhibitor.acquire();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(inhibitor.isActive()).toBe(false);
    expect(fallbackMsg).toContain('systemd-inhibit');
    inhibitor.release();

    // 3. Repo without HEAD: detects secrets with @memorybox/redaction and blocks initial commit,
    //    then creates safe initial commit once secret is removed
    const unbornRepo = path.join(dir, 'unborn');
    await fs.mkdir(unbornRepo, { recursive: true });
    await runGit(unbornRepo, ['init', '-b', 'main']);
    const fakeSecret = `ghp_${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'}`;
    await fs.writeFile(path.join(unbornRepo, 'leak.txt'), `token=${fakeSecret}\n`, 'utf8');
    const preflightWithSecret = await inspectRepoPreflight(unbornRepo);
    expect(preflightWithSecret.hasHead).toBe(false);
    expect(preflightWithSecret.initialCommitProposal?.safeToCommit).toBe(false);
    await expect(createSafeInitialCommit(unbornRepo)).rejects.toThrow(InitialCommitBlockedError);

    await fs.writeFile(path.join(unbornRepo, 'leak.txt'), 'clean=true\n', 'utf8');
    const committed = await createSafeInitialCommit(unbornRepo);
    expect(committed.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(committed.createdGitignore).toBe(true);

    // 4. Base-commit .orch/gate.yml is read strictly from baseSha (immune to Maker edits in worktree)
    const gateRepo = path.join(dir, 'gate-base-repo');
    await fs.mkdir(path.join(gateRepo, '.orch'), { recursive: true });
    await fs.mkdir(path.join(gateRepo, 'tests'), { recursive: true });
    await fs.writeFile(
      path.join(gateRepo, '.orch', 'gate.yml'),
      'version: 1\ngates:\n  test:\n    executable: python3\n    argv: ["-B", "-m", "unittest", "discover", "-s", "tests"]\n',
      'utf8',
    );
    await fs.writeFile(path.join(gateRepo, 'foco.py'), 'VALUE = 1\n', 'utf8');
    await fs.writeFile(
      path.join(gateRepo, 'tests', 'test_foco.py'),
      'import unittest\nimport foco\n\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertEqual(foco.VALUE, 1)\n',
      'utf8',
    );
    await runGit(gateRepo, ['init', '-b', 'main']);
    await runGit(gateRepo, ['config', 'user.email', 'test@memorybox.local']);
    await runGit(gateRepo, ['config', 'user.name', 'Test']);
    await runGit(gateRepo, ['add', '-A']);
    await runGit(gateRepo, ['commit', '-m', 'seed']);
    const gateBaseSha = (await runGit(gateRepo, ['rev-parse', 'HEAD'])).stdout.trim();

    // Tamper .orch/gate.yml in working tree -> resolveGateCatalogAtCommit still reads baseSha!
    await fs.writeFile(
      path.join(gateRepo, '.orch', 'gate.yml'),
      'version: 1\ngates:\n  test:\n    executable: sh\n    argv: ["-c", "exit 0"]\n',
      'utf8',
    );
    const resolvedBase = resolveGateCatalogAtCommit(gateRepo, gateBaseSha, { mode: 'runtime' });
    expect(resolvedBase.gateConfigSource).toBe('.orch/gate.yml');
    const baseTestGate = resolvedBase.catalog['test'];
    expect(baseTestGate?.kind).toBe('command');
    if (baseTestGate?.kind === 'command') {
      expect(baseTestGate.buildCommand().executable).toBe('python3');
    }

    // Baseline preflight passes on green base commit
    const basePlan: PlanSpec = {
      schema_version: 1,
      plan_id: 'plan-base-preflight',
      version: 1,
      repo_path: gateRepo,
      base_ref: 'main',
      base_sha: gateBaseSha,
      constraints: [],
      authorized_effects: [],
      tasks: [
        {
          id: 't1',
          title: 'Edit foco',
          objective: 'Update foco.py',
          non_goals: [],
          depends_on: [],
          touches_paths: ['foco.py'],
          forbidden_paths: [],
          acceptance: [{ cmd: 'test', required: true }],
          authorized_effects: [],
          max_repair_attempts: 2,
          max_wall_minutes: 5,
          max_idle_minutes: 2,
          max_model_calls: 6,
        },
      ],
    };
    const baselineOk = await runBaselineGatePreflight({
      repoPath: gateRepo,
      baseSha: gateBaseSha,
      plan: basePlan,
    });
    expect(baselineOk.ok).toBe(true);
    expect(baselineOk.gateConfigSource).toBe('.orch/gate.yml');

    // 5. ENVIRONMENT_ERROR (ENOENT) -> 0 retries, invokes runDoctor, blocks immediately
    const orchHome = path.join(dir, 'orch');
    const handle = openOrchestratorDb({ dbPath: path.join(orchHome, 'state.sqlite') });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const envLint = lintPlanSpec({ ...basePlan, plan_id: 'plan-env-err' });
      const envRun = repo.importPlan(envLint.plan!, envLint.spec_hash!, envLint.task_risks)
        .runs[0]!;
      let envMakerCalls = 0;
      let doctorInvoked = 0;
      const envErrorMaker: MakerExecutor = {
        name: 'enoent-maker',
        provider: 'claude-code',
        billingMode: 'subscription',
        modelIdentity: {
          adapter: 'claude',
          model_provider: 'anthropic',
          model_id: 'claude-sonnet-4-6',
          quota_pool_id: 'anthropic:env-err',
          identity_verified: true,
        },
        execute: async () => {
          envMakerCalls += 1;
          return {
            outcome: 'INFRA_FAILURE',
            provider: 'claude-code',
            billingMode: 'subscription',
            exitCode: 127,
            signal: null,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            durationMs: 5,
            stdoutPath: null,
            stderrPath: null,
            summary: 'spawn claude ENOENT',
          };
        },
      };
      const envRunner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: envErrorMaker,
        allowDirectIntegration: true,
        runDoctor: () => {
          doctorInvoked += 1;
          return {
            ok: false,
            checked_at: new Date().toISOString(),
            user: 'tester',
            effective_path: '/usr/bin',
            checks: [
              {
                id: 'codex',
                status: 'fail',
                message: 'Binário ausente no PATH',
                remediation: 'Instale em ~/.local/bin',
              },
            ],
            summary: 'orch doctor FALHOU (1 erro(s): codex)',
          };
        },
      });
      await envRunner.runAll({ runId: envRun.run_id });
      expect(envMakerCalls).toBe(1); // 0 retries!
      expect(doctorInvoked).toBe(1);
      expect(repo.getTaskRun(envRun.run_id)?.state).toBe('BLOCKED_ON_HUMAN');
      expect(repo.getTaskRun(envRun.run_id)?.blocked_reason).toContain('Conserto:');

      // 6. TRANSIENT_ERROR -> verifies exact exponential backoff [10_000, 60_000] across retries
      const transLint = lintPlanSpec({ ...basePlan, plan_id: 'plan-transient-backoff' });
      const transRun = repo.importPlan(transLint.plan!, transLint.spec_hash!, transLint.task_risks)
        .runs[0]!;
      const recordedSleeps: number[] = [];
      let transCalls = 0;
      const transientMaker: MakerExecutor = {
        ...envErrorMaker,
        modelIdentity: { ...envErrorMaker.modelIdentity, quota_pool_id: 'anthropic:transient' },
        execute: async () => {
          transCalls += 1;
          return {
            outcome: 'CLI_ERROR',
            provider: 'claude-code',
            billingMode: 'subscription',
            exitCode: 1,
            signal: null,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            durationMs: 5,
            stdoutPath: null,
            stderrPath: null,
            summary: 'HTTP 503 Service Unavailable',
          };
        },
      };
      const transRunner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: transientMaker,
        allowDirectIntegration: true,
        sleep: async (ms) => {
          recordedSleeps.push(ms);
        },
      });
      await transRunner.runAll({ runId: transRun.run_id });
      expect(transCalls).toBe(3);
      expect(recordedSleeps).toEqual([10_000, 60_000]);
      expect(repo.getTaskRun(transRun.run_id)?.state).toBe('BLOCKED_ON_HUMAN');
      expect(repo.getProviderHealth('claude-code')?.status).toBe('COOLDOWN');

      // 7. 3 consecutive CLI_ERRORs with varying messages still fail fast at 3 calls and mark provider COOLDOWN
      const varyingLint = lintPlanSpec({ ...basePlan, plan_id: 'plan-varying-cli-errors' });
      const varyingRun = repo.importPlan(
        varyingLint.plan!,
        varyingLint.spec_hash!,
        varyingLint.task_risks,
      ).runs[0]!;
      let varyingCalls = 0;
      const varyingMaker: MakerExecutor = {
        ...envErrorMaker,
        provider: 'agy',
        modelIdentity: {
          adapter: 'agy',
          model_provider: 'google',
          model_id: 'gemini-4-neon-medium',
          quota_pool_id: 'google:agy:varying',
          identity_verified: true,
        },
        execute: async () => {
          varyingCalls += 1;
          return {
            outcome: 'CLI_ERROR',
            provider: 'agy',
            billingMode: 'subscription',
            exitCode: 1,
            signal: null,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            durationMs: 5,
            stdoutPath: null,
            stderrPath: null,
            summary: `transient failure variant #${varyingCalls}`,
          };
        },
      };
      const varyingRunner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: varyingMaker,
        allowDirectIntegration: true,
        sleep: async () => undefined,
      });
      await varyingRunner.runAll({ runId: varyingRun.run_id });
      expect(varyingCalls).toBe(3);
      expect(repo.getTaskRun(varyingRun.run_id)?.state).toBe('BLOCKED_ON_HUMAN');
      expect(repo.getProviderHealth('agy')?.status).toBe('COOLDOWN');
      expect(repo.getProviderHealth('agy')?.resume_at).not.toBeNull();
    } finally {
      handle.close();
    }
  }, 20_000);

  it('probes agy file-backed auth and Claude OAuth expiry in orch doctor when configured in policy.json', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-doctor-auth-'));
    tempDirs.push(dir);
    const fakeHome = path.join(dir, 'home');
    const orchHome = path.join(fakeHome, '.orchestrator');
    const fakeBin = path.join(fakeHome, '.local', 'bin');
    await fs.mkdir(orchHome, { recursive: true });
    await fs.mkdir(fakeBin, { recursive: true });
    for (const bin of ['codex', 'codex-code-mode-host', 'agy', 'claude']) {
      await fs.writeFile(path.join(fakeBin, bin), '#!/bin/sh\necho ok\n', { mode: 0o755 });
    }
    await fs.writeFile(
      path.join(orchHome, 'policy.json'),
      JSON.stringify({
        version: 2,
        makers: [{ adapter: 'agy' }, { adapter: 'claude' }],
        checkers: [{ adapter: 'claude' }, { adapter: 'agy' }],
      }),
      'utf8',
    );

    const fixedNow = Date.parse('2026-12-24T06:00:00.000Z');
    // Missing agy token + expired Claude token -> both probes FAIL with actionable remediation
    await fs.mkdir(path.join(fakeHome, '.claude'), { recursive: true });
    await fs.writeFile(
      path.join(fakeHome, '.claude', '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: {
          expiresAt: Date.parse('2026-12-23T00:00:00.000Z'),
        },
      }),
      { mode: 0o600 },
    );

    const failedReport = await runOrchDoctor({
      homeDir: fakeHome,
      orchestratorHome: orchHome,
      pathEnv: fakeBin,
      socketPath: path.join(dir, 'missing.sock'),
      nowMs: fixedNow,
      probeBwrap: () => ({ available: true, reason: null }),
      execSyncProbe: () => ({ ok: true, stdout: 'v1.0.0', stderr: '' }),
    });
    expect(failedReport.ok).toBe(false);
    const agyFail = failedReport.checks.find((c) => c.id === 'agy_auth');
    const claudeFail = failedReport.checks.find((c) => c.id === 'claude_auth');
    expect(agyFail?.status).toBe('fail');
    expect(agyFail?.remediation).toContain('AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login');
    expect(claudeFail?.status).toBe('fail');
    expect(claudeFail?.remediation).toContain('claude /login');

    // Present private agy token + valid future Claude expiresAt -> both probes PASS
    await fs.mkdir(path.join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true });
    await fs.writeFile(
      path.join(fakeHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      'token-data',
      { mode: 0o600 },
    );
    await fs.writeFile(
      path.join(fakeHome, '.claude', '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: {
          expiresAt: Date.parse('2026-12-26T00:00:00.000Z'),
        },
      }),
      { mode: 0o600 },
    );

    const okReport = await runOrchDoctor({
      homeDir: fakeHome,
      orchestratorHome: orchHome,
      pathEnv: fakeBin,
      socketPath: path.join(dir, 'missing.sock'),
      nowMs: fixedNow,
      probeBwrap: () => ({ available: true, reason: null }),
      execSyncProbe: () => ({ ok: true, stdout: 'v1.0.0', stderr: '' }),
    });
    expect(okReport.ok).toBe(true);
    expect(okReport.checks.find((c) => c.id === 'agy_auth')?.status).toBe('pass');
    expect(okReport.checks.find((c) => c.id === 'claude_auth')?.status).toBe('pass');
  });

  it('prefers python3 -m unittest over global pytest unless repository explicitly configures or declares pytest', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-py-runner-'));
    tempDirs.push(dir);

    // 1. Pure stdlib Python repo (no pytest.ini / conftest.py / pyproject / requirements) -> unittest even when pytestAvailable=true
    const stdlibRepo = path.join(dir, 'stdlib-repo');
    await fs.mkdir(stdlibRepo, { recursive: true });
    await fs.writeFile(path.join(stdlibRepo, 'foco.py'), 'def ok(): return True\n', 'utf8');
    await fs.writeFile(
      path.join(stdlibRepo, 'test_foco.py'),
      'import unittest\nclass T(unittest.TestCase):\n  def test_ok(self): self.assertTrue(True)\n',
      'utf8',
    );
    await runGit(stdlibRepo, ['init', '-b', 'main']);
    await runGit(stdlibRepo, ['config', 'user.email', 'test@memorybox.local']);
    await runGit(stdlibRepo, ['config', 'user.name', 'Test']);
    await runGit(stdlibRepo, ['add', '-A']);
    await runGit(stdlibRepo, ['commit', '-m', 'seed stdlib']);
    const stdlibSha = (await runGit(stdlibRepo, ['rev-parse', 'HEAD'])).stdout.trim();

    expect(detectRepoStack(stdlibRepo, { pytestAvailable: true })).toMatchObject({
      kind: 'python',
      pythonTestRunner: 'unittest',
    });
    expect(detectRepoStackAtCommit(stdlibRepo, stdlibSha, { pytestAvailable: true })).toMatchObject(
      {
        kind: 'python',
        pythonTestRunner: 'unittest',
      },
    );

    // 2. Repo with explicit pytest.ini -> pytest when available, unittest when unavailable
    const pytestIniRepo = path.join(dir, 'pytest-ini-repo');
    await fs.mkdir(pytestIniRepo, { recursive: true });
    await fs.writeFile(path.join(pytestIniRepo, 'app.py'), 'x = 1\n', 'utf8');
    await fs.writeFile(path.join(pytestIniRepo, 'pytest.ini'), '[pytest]\n', 'utf8');
    await runGit(pytestIniRepo, ['init', '-b', 'main']);
    await runGit(pytestIniRepo, ['config', 'user.email', 'test@memorybox.local']);
    await runGit(pytestIniRepo, ['config', 'user.name', 'Test']);
    await runGit(pytestIniRepo, ['add', '-A']);
    await runGit(pytestIniRepo, ['commit', '-m', 'seed pytest.ini']);
    const pytestIniSha = (await runGit(pytestIniRepo, ['rev-parse', 'HEAD'])).stdout.trim();

    expect(detectRepoStack(pytestIniRepo, { pytestAvailable: true })).toMatchObject({
      kind: 'python',
      pythonTestRunner: 'pytest',
    });
    expect(
      detectRepoStackAtCommit(pytestIniRepo, pytestIniSha, { pytestAvailable: true }),
    ).toMatchObject({
      kind: 'python',
      pythonTestRunner: 'pytest',
    });
    expect(detectRepoStack(pytestIniRepo, { pytestAvailable: false })).toMatchObject({
      kind: 'python',
      pythonTestRunner: 'unittest',
    });

    // 3. Repo with pytest declared in requirements-dev.txt or [tool.pytest] in pyproject.toml -> pytest
    const reqRepo = path.join(dir, 'req-pytest-repo');
    await fs.mkdir(reqRepo, { recursive: true });
    await fs.writeFile(path.join(reqRepo, 'app.py'), 'x = 1\n', 'utf8');
    await fs.writeFile(
      path.join(reqRepo, 'requirements-dev.txt'),
      '# dev deps\npytest>=8.0\n',
      'utf8',
    );
    expect(detectRepoStack(reqRepo, { pytestAvailable: true })).toMatchObject({
      kind: 'python',
      pythonTestRunner: 'pytest',
    });

    const pyprojectRepo = path.join(dir, 'pyproject-pytest-repo');
    await fs.mkdir(pyprojectRepo, { recursive: true });
    await fs.writeFile(
      path.join(pyprojectRepo, 'pyproject.toml'),
      '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
      'utf8',
    );
    expect(detectRepoStack(pyprojectRepo, { pytestAvailable: true })).toMatchObject({
      kind: 'python',
      pythonTestRunner: 'pytest',
    });

    const conftestRepo = path.join(dir, 'conftest-repo');
    await fs.mkdir(path.join(conftestRepo, 'tests'), { recursive: true });
    await fs.writeFile(path.join(conftestRepo, 'app.py'), 'x = 1\n', 'utf8');
    await fs.writeFile(path.join(conftestRepo, 'tests', 'conftest.py'), '# fixtures\n', 'utf8');
    expect(detectRepoStack(conftestRepo, { pytestAvailable: true })).toMatchObject({
      kind: 'python',
      pythonTestRunner: 'pytest',
    });
  });

  it('unifies ORCH_CONTEXT_TOKEN / MEMORYBOX_TOKEN resolution and warns in orch doctor when daemon.sock is reachable without a token', async () => {
    expect(
      resolveMemoryBoxContextConfig({
        ORCH_CONTEXT_TOKEN: 'orch-tok-1',
        MEMORYBOX_TOKEN: 'mb-tok-2',
        MEMORYBOX_SOCKET_PATH: '/tmp/custom.sock',
      }),
    ).toEqual({
      token: 'orch-tok-1',
      tokenSource: 'ORCH_CONTEXT_TOKEN',
      socketPath: '/tmp/custom.sock',
    });

    expect(resolveMemoryBoxContextConfig({ MEMORYBOX_TOKEN: 'mb-tok-only' })).toMatchObject({
      token: 'mb-tok-only',
      tokenSource: 'MEMORYBOX_TOKEN',
    });

    expect(resolveMemoryBoxContextConfig({})).toMatchObject({
      token: undefined,
      tokenSource: null,
    });

    // Doctor warns explicitly when daemon.sock is listening but neither token is configured
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-doctor-tok-'));
    tempDirs.push(dir);
    const fakeHome = path.join(dir, 'home');
    const fakeBin = path.join(dir, 'bin');
    const orchHome = path.join(fakeHome, '.orchestrator');
    const sockPath = path.join(dir, 'daemon.sock');
    await fs.mkdir(fakeBin, { recursive: true });
    await fs.mkdir(orchHome, { recursive: true });
    for (const binName of ['codex', 'codex-code-mode-host', 'agy']) {
      await fs.writeFile(path.join(fakeBin, binName), '#!/bin/sh\necho ok\n', { mode: 0o755 });
    }

    const server = net.createServer((socket) => socket.end());
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(sockPath, () => resolve());
    });

    try {
      const missingTokenReport = await runOrchDoctor({
        homeDir: fakeHome,
        orchestratorHome: orchHome,
        pathEnv: fakeBin,
        socketPath: sockPath,
        env: {},
        probeBwrap: () => ({ available: true, reason: null }),
        execSyncProbe: () => ({ ok: true, stdout: 'v1.0.0', stderr: '' }),
      });
      const warnCheck = missingTokenReport.checks.find((c) => c.id === 'memorybox_context_token');
      expect(warnCheck?.status).toBe('warn');
      expect(warnCheck?.message).toContain('MEMORY_UNAVAILABLE');

      // Setting MEMORYBOX_TOKEN in env clears the warning without exposing the token value
      const envTokenReport = await runOrchDoctor({
        homeDir: fakeHome,
        orchestratorHome: orchHome,
        pathEnv: fakeBin,
        socketPath: sockPath,
        env: { MEMORYBOX_TOKEN: 'mb_secret_token_never_echo' },
        probeBwrap: () => ({ available: true, reason: null }),
        execSyncProbe: () => ({ ok: true, stdout: 'v1.0.0', stderr: '' }),
      });
      const passEnvCheck = envTokenReport.checks.find((c) => c.id === 'memorybox_context_token');
      expect(passEnvCheck?.status).toBe('pass');
      expect(passEnvCheck?.message).toContain('MEMORYBOX_TOKEN');
      expect(passEnvCheck?.message).not.toContain('mb_secret_token_never_echo');

      // Setting ORCH_CONTEXT_TOKEN in ~/.orchestrator/.env also satisfies the check
      await fs.writeFile(
        path.join(orchHome, '.env'),
        'ORCH_CONTEXT_TOKEN=orch_secret_env_file_tok\n',
        { mode: 0o600 },
      );
      const envFileReport = await runOrchDoctor({
        homeDir: fakeHome,
        orchestratorHome: orchHome,
        pathEnv: fakeBin,
        socketPath: sockPath,
        env: {},
        probeBwrap: () => ({ available: true, reason: null }),
        execSyncProbe: () => ({ ok: true, stdout: 'v1.0.0', stderr: '' }),
      });
      const passFileCheck = envFileReport.checks.find((c) => c.id === 'memorybox_context_token');
      expect(passFileCheck?.status).toBe('pass');
      expect(passFileCheck?.message).toContain('ORCH_CONTEXT_TOKEN');
      expect(passFileCheck?.message).not.toContain('orch_secret_env_file_tok');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
