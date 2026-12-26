import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { PlanSpec } from '../../packages/contracts/src/index.js';
import { extendGateCatalog, lintPlanSpec } from '../../packages/orch-core/src/index.js';
import {
  OrchestratorRepository,
  StaleFencingTokenError,
  openOrchestratorDb,
} from '../../packages/orch-persistence/src/index.js';
import {
  OrchestratorRunner,
  ensureDisposableWorktree,
  isProcessAlive,
  recoverOrchestratorState,
  resolveRefSha,
  resolveWorktreesRoot,
  runGit,
} from '../../packages/orch-runtime/src/index.js';
import { FakeAdapter } from '../../packages/orch-adapters/src/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HARNESS_PATH = path.join(REPO_ROOT, 'tests', 'recovery', 'recovery-worker-harness.mjs');

async function initTempRepo(rootDir: string): Promise<{
  readonly repoPath: string;
  readonly baseSha: string;
}> {
  const repoPath = path.join(rootDir, 'repo');
  await fs.mkdir(path.join(repoPath, 'src'), { recursive: true });
  await fs.mkdir(path.join(repoPath, 'tests'), { recursive: true });
  await fs.mkdir(path.join(repoPath, 'forbidden'), { recursive: true });

  await fs.writeFile(
    path.join(repoPath, 'src', 'app.ts'),
    'export const version = "v1";\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(repoPath, 'src', 'rename-me.ts'),
    'export const oldName = true;\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(repoPath, 'tests', 'existing.test.ts'),
    'export const existingTest = true;\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(repoPath, 'forbidden', 'secret.ts'),
    'export const secret = 1;\n',
    'utf8',
  );
  await fs.writeFile(path.join(repoPath, 'eslint.config.mjs'), 'export default [];\n', 'utf8');

  await runGit(repoPath, ['init', '-b', 'main']);
  await runGit(repoPath, ['config', 'user.email', 'recovery@memorybox.local']);
  await runGit(repoPath, ['config', 'user.name', 'Recovery Test']);
  await runGit(repoPath, ['add', '-A']);
  await runGit(repoPath, ['commit', '-m', 'seed repo']);
  const baseSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
  return { repoPath, baseSha };
}

function makeSimplePlan(
  repoPath: string,
  baseSha: string,
  overrides?: {
    readonly planId?: string;
    readonly acceptance?: PlanSpec['tasks'][number]['acceptance'];
    readonly touchesPaths?: string[];
    readonly forbiddenPaths?: string[];
    readonly authorizedEffects?: PlanSpec['tasks'][number]['authorized_effects'];
  },
): PlanSpec {
  return {
    schema_version: 1,
    plan_id: overrides?.planId ?? 'plan-rec-1',
    version: 1,
    repo_path: repoPath,
    base_ref: 'main',
    base_sha: baseSha,
    constraints: [],
    authorized_effects: [],
    tasks: [
      {
        id: 't1',
        title: 'Recovery test task',
        objective: 'Update app.ts safely',
        non_goals: [],
        depends_on: [],
        touches_paths: overrides?.touchesPaths ?? ['src/**', 'tests/**'],
        forbidden_paths: overrides?.forbiddenPaths ?? ['forbidden/**'],
        acceptance: overrides?.acceptance ?? [
          { cmd: 'file_exists', args: { path: 'src/app.ts' }, required: true },
        ],
        authorized_effects: overrides?.authorizedEffects ?? [],
        max_repair_attempts: 3,
        max_wall_minutes: 5,
        max_idle_minutes: 2,
        max_model_calls: 6,
      },
    ],
  };
}

/**
 * Spawns the real orchestrator worker harness, waits for its `READY_FOR_SIGKILL:<payload>`
 * signal, then immediately kills it with real `SIGKILL` (`kill -9`) and awaits process exit.
 */
async function spawnAndKill9(args: {
  readonly mode: string;
  readonly dbPath: string;
  readonly orchHome: string;
  readonly planId: string;
}): Promise<{ readonly signalPayload: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [HARNESS_PATH, args.mode, args.dbPath, args.orchHome, args.planId],
      {
        cwd: REPO_ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let stdout = '';
    let stderr = '';
    let killed = false;
    let payload = '';

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(
        new Error(
          `Harness timed out waiting for READY_FOR_SIGKILL (mode=${args.mode}). stdout=${stdout} stderr=${stderr}`,
        ),
      );
    }, 15_000);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      const match = stdout.match(/READY_FOR_SIGKILL:([^\n]+)\n/);
      if (match !== null && !killed) {
        killed = true;
        payload = match[1]!;
        // Real SIGKILL (kill -9) against the running orchestrator process!
        child.kill('SIGKILL');
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.once('close', (code, sig) => {
      clearTimeout(timer);
      if (!killed) {
        reject(
          new Error(
            `Harness exited prematurely (code=${String(code)}, sig=${String(sig)}) before READY_FOR_SIGKILL. stderr=${stderr}`,
          ),
        );
        return;
      }
      expect(sig).toBe('SIGKILL');
      resolve({ signalPayload: payload });
    });
  });
}

describe('P1A Mandatory Recovery & Scope Guard Suite (pnpm test:recovery)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('recovers from real kill -9 during EXECUTING: kills verified orphan, preserves staged/unstaged/untracked/renames, keeps repair_budget=0 and model_calls=1', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-rec-exec-'));
    tempDirs.push(rootDir);
    const { repoPath, baseSha } = await initTempRepo(rootDir);
    const orchHome = path.join(rootDir, 'orch-home');
    const dbPath = path.join(orchHome, 'state.sqlite');

    const initHandle = openOrchestratorDb({ dbPath });
    const plan = makeSimplePlan(repoPath, baseSha, { planId: 'plan-kill-exec' });
    const lint = lintPlanSpec(plan);
    expect(lint.valid).toBe(true);
    const initRepo = new OrchestratorRepository(initHandle.db);
    const imported = initRepo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks);
    const runId = imported.runs[0]!.run_id;
    initHandle.close();

    const { signalPayload } = await spawnAndKill9({
      mode: 'kill-executing',
      dbPath,
      orchHome,
      planId: 'plan-kill-exec',
    });

    const orphanPid = Number.parseInt(signalPayload, 10);
    expect(orphanPid).toBeGreaterThan(0);
    // Child was spawned detached in its own pgid -> survives parent SIGKILL until Boot Recovery kills it!
    expect(isProcessAlive(orphanPid)).toBe(true);

    const recHandle = openOrchestratorDb({ dbPath });
    try {
      const repo = new OrchestratorRepository(recHandle.db);
      expect(repo.getTaskRun(runId)?.state).toBe('EXECUTING');

      const report = await recoverOrchestratorState({
        repo,
        orchestratorHome: orchHome,
        killGraceMs: 500,
      });

      expect(report.recoveredRuns).toHaveLength(1);
      const recovered = report.recoveredRuns[0]!;
      expect(recovered.previousState).toBe('EXECUTING');
      expect(recovered.finalState).toBe('RETRY_QUEUED');
      expect(recovered.killedExecutions.length).toBeGreaterThanOrEqual(1);
      // Orphan child group MUST be dead after recovery
      expect(isProcessAlive(orphanPid)).toBe(false);

      // repair_budget MUST remain untouched (0), while model_calls_used MUST stay preserved (1)
      expect(recovered.repairAttemptsUsed).toBe(0);
      expect(recovered.modelCallsUsed).toBe(1);

      // Verify full crash preservation (staged + unstaged + untracked + renames)
      expect(recovered.preservedArtifactDir).not.toBeNull();
      const artDir = recovered.preservedArtifactDir!;
      const stagedPatch = await fs.readFile(path.join(artDir, 'staged.patch'), 'utf8');
      const unstagedPatch = await fs.readFile(path.join(artDir, 'unstaged.patch'), 'utf8');
      const untrackedCopy = await fs.readFile(
        path.join(artDir, 'untracked', 'src', 'untracked-new.ts'),
        'utf8',
      );
      const renamesJson = JSON.parse(
        await fs.readFile(path.join(artDir, 'renames.json'), 'utf8'),
      ) as Array<{ readonly path: string; readonly oldPath?: string }>;

      expect(stagedPatch).toContain('preserved-staged');
      expect(unstagedPatch).toContain('preserved-unstaged');
      expect(untrackedCopy).toContain('preserved-untracked');
      expect(
        renamesJson.some((r) => r.path === 'src/renamed.ts' && r.oldPath === 'src/rename-me.ts'),
      ).toBe(true);

      // User's original repo checkout was NEVER touched
      const origStatus = (await runGit(repoPath, ['status', '--porcelain'])).stdout.trim();
      expect(origStatus).toBe('');
    } finally {
      recHandle.close();
    }
  }, 30_000);

  it('recovers from real kill -9 during GATE_RUNNING: terminates orphaned gate child, preserves edits, keeps repair_budget=0', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-rec-gate-'));
    tempDirs.push(rootDir);
    const { repoPath, baseSha } = await initTempRepo(rootDir);
    const orchHome = path.join(rootDir, 'orch-home');
    const dbPath = path.join(orchHome, 'state.sqlite');

    const slowCatalog = extendGateCatalog({
      slow_gate: {
        id: 'slow_gate',
        kind: 'command',
        description: 'Slow gate for recovery test',
        defaultTimeoutMs: 60_000,
        allowedArgs: [],
        buildCommand: () => ({
          executable: process.execPath,
          argv: ['-e', 'setInterval(()=>{},1000)'],
        }),
      },
    });

    const initHandle = openOrchestratorDb({ dbPath });
    const plan = makeSimplePlan(repoPath, baseSha, {
      planId: 'plan-kill-gate',
      acceptance: [{ cmd: 'slow_gate', required: true }],
    });
    const lint = lintPlanSpec(plan, { catalog: slowCatalog });
    expect(lint.valid).toBe(true);
    const initRepo = new OrchestratorRepository(initHandle.db);
    const imported = initRepo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks);
    const runId = imported.runs[0]!.run_id;
    initHandle.close();

    const { signalPayload } = await spawnAndKill9({
      mode: 'kill-gate',
      dbPath,
      orchHome,
      planId: 'plan-kill-gate',
    });

    const gatePid = Number.parseInt(signalPayload, 10);
    expect(gatePid).toBeGreaterThan(0);
    expect(isProcessAlive(gatePid)).toBe(true);

    const recHandle = openOrchestratorDb({ dbPath });
    try {
      const repo = new OrchestratorRepository(recHandle.db);
      expect(repo.getTaskRun(runId)?.state).toBe('GATE_RUNNING');

      const report = await recoverOrchestratorState({
        repo,
        orchestratorHome: orchHome,
        killGraceMs: 500,
      });

      const recovered = report.recoveredRuns[0]!;
      expect(recovered.previousState).toBe('GATE_RUNNING');
      expect(recovered.finalState).toBe('RETRY_QUEUED');
      expect(recovered.repairAttemptsUsed).toBe(0);
      expect(isProcessAlive(gatePid)).toBe(false);
      expect(recovered.preservedArtifactDir).not.toBeNull();
      const unstaged = await fs.readFile(
        path.join(recovered.preservedArtifactDir!, 'unstaged.patch'),
        'utf8',
      );
      expect(unstaged).toContain('edited-before-gate-kill');
    } finally {
      recHandle.close();
    }
  }, 30_000);

  it('recovers from real kill -9 during INTEGRATING (before update-ref, after update-ref, and diverged ref) with zero duplicate commits', async () => {
    // --- Case 3a: Crash AFTER integration_intent persisted, BEFORE git update-ref ---
    const rootA = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-rec-int-before-'));
    tempDirs.push(rootA);
    const repoA = await initTempRepo(rootA);
    const homeA = path.join(rootA, 'orch-home');
    const dbPathA = path.join(homeA, 'state.sqlite');

    const initA = openOrchestratorDb({ dbPath: dbPathA });
    const planA = makeSimplePlan(repoA.repoPath, repoA.baseSha, { planId: 'plan-int-before' });
    const lintA = lintPlanSpec(planA);
    const runIdA = new OrchestratorRepository(initA.db).importPlan(
      lintA.plan!,
      lintA.spec_hash!,
      lintA.task_risks,
    ).runs[0]!.run_id;
    initA.close();

    await spawnAndKill9({
      mode: 'kill-integrating-before-ref',
      dbPath: dbPathA,
      orchHome: homeA,
      planId: 'plan-int-before',
    });

    const recA = openOrchestratorDb({ dbPath: dbPathA });
    try {
      const repo = new OrchestratorRepository(recA.db);
      expect(repo.getTaskRun(runIdA)?.state).toBe('INTEGRATING');
      expect(repo.listOpenIntegrationIntents(runIdA)).toHaveLength(1);

      const report = await recoverOrchestratorState({ repo, orchestratorHome: homeA });
      expect(report.recoveredRuns[0]?.reconciledIntentOutcome).toBe('ABORTED');
      expect(report.recoveredRuns[0]?.finalState).toBe('RETRY_QUEUED');
      expect(report.recoveredRuns[0]?.repairAttemptsUsed).toBe(0);

      // Resume cleanly -> produces exactly 1 commit on target_ref
      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: homeA,
        allowDirectIntegration: true,
        maker: new FakeAdapter({
          handler: () => ({
            edits: [{ path: 'src/app.ts', content: 'export const version = "v2-resumed";\n' }],
          }),
        }),
      });
      await runner.runAll({ planId: 'plan-int-before' });

      const finalRun = repo.getTaskRun(runIdA)!;
      expect(finalRun.state).toBe('APPROVED');
      const countStr = (
        await runGit(repoA.repoPath, [
          'rev-list',
          '--count',
          `${repoA.baseSha}..${finalRun.target_ref}`,
        ])
      ).stdout.trim();
      expect(countStr).toBe('1');
    } finally {
      recA.close();
    }

    // --- Case 3b: Crash AFTER git update-ref succeeded, BEFORE SQLite APPROVED commit ---
    const rootB = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-rec-int-after-'));
    tempDirs.push(rootB);
    const repoB = await initTempRepo(rootB);
    const homeB = path.join(rootB, 'orch-home');
    const dbPathB = path.join(homeB, 'state.sqlite');

    const initB = openOrchestratorDb({ dbPath: dbPathB });
    const planB = makeSimplePlan(repoB.repoPath, repoB.baseSha, { planId: 'plan-int-after' });
    const lintB = lintPlanSpec(planB);
    const runIdB = new OrchestratorRepository(initB.db).importPlan(
      lintB.plan!,
      lintB.spec_hash!,
      lintB.task_risks,
    ).runs[0]!.run_id;
    initB.close();

    const { signalPayload } = await spawnAndKill9({
      mode: 'kill-integrating-after-ref',
      dbPath: dbPathB,
      orchHome: homeB,
      planId: 'plan-int-after',
    });
    const [, committedCandidateSha] = signalPayload.split(':');

    const recB = openOrchestratorDb({ dbPath: dbPathB });
    try {
      const repo = new OrchestratorRepository(recB.db);
      expect(repo.getTaskRun(runIdB)?.state).toBe('INTEGRATING');

      const report = await recoverOrchestratorState({ repo, orchestratorHome: homeB });
      expect(report.recoveredRuns[0]?.reconciledIntentOutcome).toBe('COMMITTED');
      expect(report.recoveredRuns[0]?.finalState).toBe('APPROVED');

      const approvedRun = repo.getTaskRun(runIdB)!;
      expect(approvedRun.state).toBe('APPROVED');
      expect(approvedRun.integrated_commit).toBe(committedCandidateSha);
      expect(await resolveRefSha(repoB.repoPath, approvedRun.target_ref)).toBe(
        committedCandidateSha,
      );

      // Re-running OrchestratorRunner is a complete no-op -> ZERO duplicate commits!
      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: homeB,
        allowDirectIntegration: true,
        maker: new FakeAdapter({
          handler: () => {
            throw new Error('Maker should NOT be invoked again after reconciled APPROVED');
          },
        }),
      });
      const summary = await runner.runAll({ planId: 'plan-int-after' });
      expect(summary.processedRuns).toHaveLength(0);
      const countStr = (
        await runGit(repoB.repoPath, [
          'rev-list',
          '--count',
          `${repoB.baseSha}..${approvedRun.target_ref}`,
        ])
      ).stdout.trim();
      expect(countStr).toBe('1');
    } finally {
      recB.close();
    }

    // --- Case 3c: External ref divergence -> CONFLICT & BLOCKED_ON_HUMAN ---
    const rootC = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-rec-int-diverge-'));
    tempDirs.push(rootC);
    const repoC = await initTempRepo(rootC);
    const homeC = path.join(rootC, 'orch-home');
    const dbPathC = path.join(homeC, 'state.sqlite');

    const initC = openOrchestratorDb({ dbPath: dbPathC });
    const planC = makeSimplePlan(repoC.repoPath, repoC.baseSha, { planId: 'plan-int-diverge' });
    const lintC = lintPlanSpec(planC);
    const runC = new OrchestratorRepository(initC.db).importPlan(
      lintC.plan!,
      lintC.spec_hash!,
      lintC.task_risks,
    ).runs[0]!;
    initC.close();

    await spawnAndKill9({
      mode: 'kill-integrating-before-ref',
      dbPath: dbPathC,
      orchHome: homeC,
      planId: 'plan-int-diverge',
    });

    // Externally create target_ref pointing at baseSha (unexpected divergence since ref_existed=0)
    await runGit(repoC.repoPath, ['update-ref', runC.target_ref, repoC.baseSha]);

    const recC = openOrchestratorDb({ dbPath: dbPathC });
    try {
      const repo = new OrchestratorRepository(recC.db);
      const report = await recoverOrchestratorState({ repo, orchestratorHome: homeC });
      expect(report.recoveredRuns[0]?.reconciledIntentOutcome).toBe('CONFLICT');
      expect(report.recoveredRuns[0]?.finalState).toBe('BLOCKED_ON_HUMAN');
      expect(repo.getTaskRun(runC.run_id)?.state).toBe('BLOCKED_ON_HUMAN');
    } finally {
      recC.close();
    }
  }, 30_000);

  it('blocks forbidden_paths, gate config edits, and protected test modifications while allowing new tests (SEC-005) and rejects stale fencing_token (SEC-010)', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-rec-scope-'));
    tempDirs.push(rootDir);
    const { repoPath, baseSha } = await initTempRepo(rootDir);
    const orchHome = path.join(rootDir, 'orch-home');
    const handle = openOrchestratorDb({ dbPath: path.join(orchHome, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);

      // 1. Touching forbidden_paths -> BLOCKED_ON_HUMAN, zero integration
      const planForbidden = makeSimplePlan(repoPath, baseSha, { planId: 'plan-forbidden' });
      const lintF = lintPlanSpec(planForbidden);
      const runF = repo.importPlan(lintF.plan!, lintF.spec_hash!, lintF.task_risks).runs[0]!;
      await new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        allowDirectIntegration: true,
        maker: new FakeAdapter({
          handler: () => ({
            edits: [{ path: 'forbidden/secret.ts', content: 'export const secret = 999;\n' }],
          }),
        }),
      }).runAll({ planId: 'plan-forbidden' });
      expect(repo.getTaskRun(runF.run_id)?.state).toBe('BLOCKED_ON_HUMAN');
      expect(await resolveRefSha(repoPath, runF.target_ref)).toBeNull();

      // 2. Modifying gate config (eslint.config.mjs) without modify_gate_config -> BLOCKED_ON_HUMAN
      const planGateCfg = makeSimplePlan(repoPath, baseSha, {
        planId: 'plan-gate-cfg',
        touchesPaths: ['src/**', 'eslint.config.mjs'],
      });
      const lintG = lintPlanSpec(planGateCfg);
      const runG = repo.importPlan(lintG.plan!, lintG.spec_hash!, lintG.task_risks).runs[0]!;
      await new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        allowDirectIntegration: true,
        maker: new FakeAdapter({
          handler: () => ({
            edits: [{ path: 'eslint.config.mjs', content: 'export default [{ rules: {} }];\n' }],
          }),
        }),
      }).runAll({ planId: 'plan-gate-cfg' });
      expect(repo.getTaskRun(runG.run_id)?.state).toBe('BLOCKED_ON_HUMAN');
      expect(await resolveRefSha(repoPath, runG.target_ref)).toBeNull();

      // 3. Modifying an EXISTING protected test without modify_protected_test -> BLOCKED_ON_HUMAN
      const planProtTest = makeSimplePlan(repoPath, baseSha, { planId: 'plan-prot-test' });
      const lintP = lintPlanSpec(planProtTest);
      const runP = repo.importPlan(lintP.plan!, lintP.spec_hash!, lintP.task_risks).runs[0]!;
      await new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        allowDirectIntegration: true,
        maker: new FakeAdapter({
          handler: () => ({
            edits: [
              { path: 'tests/existing.test.ts', content: 'export const existingTest = false;\n' },
            ],
          }),
        }),
      }).runAll({ planId: 'plan-prot-test' });
      expect(repo.getTaskRun(runP.run_id)?.state).toBe('BLOCKED_ON_HUMAN');

      // 4. Adding a BRAND-NEW test file inside touches_paths -> ALLOWED & APPROVED!
      const planNewTest = makeSimplePlan(repoPath, baseSha, {
        planId: 'plan-new-test',
        acceptance: [
          { cmd: 'file_exists', args: { path: 'tests/new-feature.test.ts' }, required: true },
        ],
      });
      const lintN = lintPlanSpec(planNewTest);
      const runN = repo.importPlan(lintN.plan!, lintN.spec_hash!, lintN.task_risks).runs[0]!;
      await new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        allowDirectIntegration: true,
        maker: new FakeAdapter({
          handler: () => ({
            edits: [
              { path: 'src/app.ts', content: 'export const version = "v2";\n' },
              { path: 'tests/new-feature.test.ts', content: 'export const addedTest = true;\n' },
            ],
          }),
        }),
      }).runAll({ planId: 'plan-new-test' });
      expect(repo.getTaskRun(runN.run_id)?.state).toBe('APPROVED');
      expect(await resolveRefSha(repoPath, runN.target_ref)).not.toBeNull();

      // 5. Stale fencing_token rejected on createIntegrationIntent (SEC-010)
      const planFence = makeSimplePlan(repoPath, baseSha, { planId: 'plan-fence' });
      const lintFence = lintPlanSpec(planFence);
      const runFence = repo.importPlan(lintFence.plan!, lintFence.spec_hash!, lintFence.task_risks)
        .runs[0]!;
      const lease1 = repo.acquireLease({ runId: runFence.run_id, holderId: 'h1' });
      const att1 = repo.createAttempt({
        runId: runFence.run_id,
        role: 'maker',
        expectedFencingToken: lease1.lease.fencing_token,
      });
      repo.markRunRecovering(runFence.run_id, 'sim');
      repo.transitionTaskRun({
        runId: runFence.run_id,
        toState: 'RETRY_QUEUED',
        eventType: 'sim.requeue',
      });
      const lease2 = repo.acquireLease({ runId: runFence.run_id, holderId: 'h2' });
      expect(lease2.lease.fencing_token).toBeGreaterThan(lease1.lease.fencing_token);

      expect(() =>
        repo.createIntegrationIntent({
          runId: runFence.run_id,
          attemptId: att1.attempt_id,
          fencingToken: lease1.lease.fencing_token,
          targetRef: runFence.target_ref,
          expectedHead: baseSha,
          refExisted: false,
          candidateCommit: 'c'.repeat(40),
        }),
      ).toThrow(StaleFencingTokenError);
    } finally {
      handle.close();
    }
  }, 30_000);

  it('reconciles a kill -9 crashed run cleanly (pruning its worktree on APPROVED) while leaving a sibling BLOCKED_ON_HUMAN run and its worktree completely intact', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-rec-preserve-blocked-'));
    tempDirs.push(dir);
    const { repoPath, baseSha } = await initTempRepo(dir);
    const orchHome = path.join(dir, 'orch-home');
    const dbPath = path.join(orchHome, 'state.sqlite');

    const handle = openOrchestratorDb({ dbPath });
    let blockedRunId: string;
    let blockedWorktreePath: string;
    let crashedRunId: string;
    try {
      const repo = new OrchestratorRepository(handle.db);
      const blockedPlan = makeSimplePlan(repoPath, baseSha, { planId: 'plan-awaiting-approval' });
      const lintBlocked = lintPlanSpec(blockedPlan);
      const blockedRun = repo.importPlan(
        lintBlocked.plan!,
        lintBlocked.spec_hash!,
        lintBlocked.task_risks,
      ).runs[0]!;
      blockedRunId = blockedRun.run_id;
      blockedWorktreePath = path.join(resolveWorktreesRoot(orchHome), blockedRunId);
      await ensureDisposableWorktree({
        repoPath,
        worktreePath: blockedWorktreePath,
        baseSha,
      });
      await fs.writeFile(
        path.join(blockedWorktreePath, 'src', 'app.ts'),
        'export const version = "pending-human-approval";\n',
        'utf8',
      );
      repo.transitionTaskRun({
        runId: blockedRunId,
        toState: 'BLOCKED_ON_HUMAN',
        eventType: 'decision.opened',
        updates: {
          worktree_path: blockedWorktreePath,
          blocked_reason: 'Awaiting human approval in Telegram',
        },
      });

      const crashedPlan = makeSimplePlan(repoPath, baseSha, { planId: 'plan-crash-post-ref' });
      const lintCrash = lintPlanSpec(crashedPlan);
      crashedRunId = repo.importPlan(lintCrash.plan!, lintCrash.spec_hash!, lintCrash.task_risks)
        .runs[0]!.run_id;
    } finally {
      handle.close();
    }

    const { signalPayload } = await spawnAndKill9({
      mode: 'kill-integrating-after-ref',
      dbPath,
      orchHome,
      planId: 'plan-crash-post-ref',
    });
    const [, committedCandidateSha] = signalPayload.split(':');

    const handleAfter = openOrchestratorDb({ dbPath });
    try {
      const repo = new OrchestratorRepository(handleAfter.db);
      const report = await recoverOrchestratorState({ repo, orchestratorHome: orchHome });
      const crashedRec = report.recoveredRuns.find((r) => r.runId === crashedRunId);
      expect(crashedRec).toMatchObject({
        finalState: 'APPROVED',
        reconciledIntentOutcome: 'COMMITTED',
      });
      const crashedRun = repo.getTaskRun(crashedRunId)!;
      expect(crashedRun.state).toBe('APPROVED');
      expect(crashedRun.integrated_commit).toBe(committedCandidateSha);
      expect(crashedRun.worktree_path).not.toBeNull();
      // Approved crashed run's disposable worktree must be pruned cleanly
      await expect(fs.access(crashedRun.worktree_path!)).rejects.toThrow();

      // Sibling BLOCKED_ON_HUMAN run awaiting approval MUST NOT be touched or deleted!
      expect(report.recoveredRuns.some((r) => r.runId === blockedRunId)).toBe(false);
      const blockedAfter = repo.getTaskRun(blockedRunId)!;
      expect(blockedAfter.state).toBe('BLOCKED_ON_HUMAN');
      expect(blockedAfter.worktree_path).toBe(blockedWorktreePath);
      expect(await fs.readFile(path.join(blockedWorktreePath, 'src', 'app.ts'), 'utf8')).toBe(
        'export const version = "pending-human-approval";\n',
      );
    } finally {
      handleAfter.close();
    }
  }, 30_000);
});
