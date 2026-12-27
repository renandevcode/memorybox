import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PlanSpec } from '@memorybox/contracts';
import { lintPlanSpec } from '@memorybox/orch-core';
import { OrchestratorRepository, openOrchestratorDb } from '@memorybox/orch-persistence';
import {
  OrchestratorRunner,
  runGit,
  type CheckerExecutor,
  type MakerExecutor,
} from '../src/index.js';

// F3.5: DAG misto (raiz -> dois irmãos paralelos) com failover de Checker exógeno.
// Invariantes: a raiz aprova; irmãos nunca aprovam sem Checker exógeno elegível;
// nenhum Checker same-provider é usado; checkpoint.recorded só para runs parados.

const FILE_BY_TASK: Record<string, string> = {
  t1: 'src/app.ts',
  t2: 'src/b.ts',
  t3: 'src/c.ts',
};

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function initTempRepo(root: string): Promise<{ repoPath: string; baseSha: string }> {
  const repoPath = path.join(root, 'repo');
  await fs.mkdir(path.join(repoPath, 'src'), { recursive: true });
  await fs.writeFile(path.join(repoPath, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
  await runGit(repoPath, ['init', '-b', 'main']);
  await runGit(repoPath, ['-c', 'user.name=Test', '-c', 'user.email=t@e.org', 'add', '.']);
  await runGit(repoPath, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=t@e.org',
    'commit',
    '-m',
    'init',
  ]);
  return { repoPath, baseSha: (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim() };
}

function task(id: string, dependsOn: string[]): PlanSpec['tasks'][number] {
  return {
    id,
    title: `Task ${id}`,
    objective: `Write ${FILE_BY_TASK[id]}`,
    non_goals: [],
    depends_on: dependsOn,
    touches_paths: [FILE_BY_TASK[id]!],
    forbidden_paths: [],
    acceptance: [{ cmd: 'file_exists', args: { path: FILE_BY_TASK[id] }, required: true }],
    authorized_effects: [],
    max_repair_attempts: 1,
    max_wall_minutes: 5,
    max_idle_minutes: 2,
    max_model_calls: 4,
  } as unknown as PlanSpec['tasks'][number];
}

function makeMaker(): MakerExecutor {
  return {
    name: 'agy-maker',
    provider: 'agy',
    billingMode: 'subscription',
    modelIdentity: {
      adapter: 'agy',
      model_provider: 'google',
      model_id: 'gemini-4-neon-medium',
      quota_pool_id: 'google:pool',
      identity_verified: true,
    },
    async execute(ctx) {
      await fs.writeFile(
        path.join(ctx.worktreePath, FILE_BY_TASK[ctx.task.id]!),
        `export const v = "${ctx.task.id}";\n`,
        'utf8',
      );
      return {
        outcome: 'COMPLETED',
        provider: 'agy',
        model: 'gemini-4-neon-medium',
        billingMode: 'subscription',
        exitCode: 0,
        signal: null,
        inputTokens: 10,
        outputTokens: 10,
        costUsd: 0,
        durationMs: 10,
        stdoutPath: null,
        stderrPath: null,
        summary: 'done',
      };
    },
  };
}

describe('F3.5: mixed DAG with exogenous checker failover', () => {
  it('root approves, siblings never approve without an eligible exogenous Checker, checkpoints only for stopped runs', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-dag-failover-'));
    tempDirs.push(dir);
    const home = path.join(dir, 'home');
    await fs.mkdir(home, { recursive: true });
    const { repoPath, baseSha } = await initTempRepo(dir);
    const basePlan: PlanSpec = {
      schema_version: 1,
      plan_id: 'plan-dag-failover',
      version: 1,
      repo_path: repoPath,
      base_ref: 'main',
      base_sha: baseSha,
      constraints: [],
      authorized_effects: [],
      tasks: [task('t1', []), task('t2', ['t1']), task('t3', ['t1'])],
    } as unknown as PlanSpec;
    const lint = lintPlanSpec(basePlan);
    expect(lint.valid).toBe(true);
    const plan = { ...lint.plan!, work_item_id: '01HZZZZZZZZZZZZZZZZZZZZZZZ' } as typeof lint.plan;

    const handle = openOrchestratorDb({ dbPath: path.join(home, 'state.sqlite') });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const imported = repo.importPlan(plan!, lint.spec_hash!, lint.task_risks);
      const runByTask = new Map(imported.runs.map((r) => [r.task_id, r.run_id]));

      let codexReviews = 0;
      let codexExhausted = false;
      let agyCheckerCalls = 0;
      const agyChecker: CheckerExecutor = {
        name: 'agy-checker',
        provider: 'agy',
        billingMode: 'subscription',
        modelIdentity: {
          adapter: 'agy',
          model_provider: 'google',
          model_id: 'gemini-4-neon-medium',
          quota_pool_id: 'google:checker-pool',
          identity_verified: true,
        },
        async inspectQuota() {
          return { status: 'available' };
        },
        async review() {
          agyCheckerCalls += 1;
          throw new Error('same-provider checker must never be invoked on an exogenous plan');
        },
      };
      const codexChecker: CheckerExecutor = {
        name: 'codex-checker',
        provider: 'codex',
        billingMode: 'subscription',
        modelIdentity: {
          adapter: 'codex',
          model_provider: 'openai',
          model_id: 'gpt-6.2-sol',
          quota_pool_id: 'openai:checker-pool',
          identity_verified: true,
        },
        async inspectQuota() {
          return codexExhausted
            ? { status: 'exhausted', resetAt: Date.now() + 60_000 }
            : { status: 'available' };
        },
        async review() {
          codexReviews += 1;
          if (codexReviews === 1) {
            return {
              outcome: 'COMPLETED',
              provider: 'codex',
              model: 'gpt-6.2-sol',
              billingMode: 'subscription',
              exitCode: 0,
              signal: null,
              inputTokens: 10,
              outputTokens: 10,
              costUsd: 0,
              durationMs: 10,
              stdoutPath: null,
              stderrPath: null,
              summary: 'Approved',
              result: {
                verdict: 'APPROVED',
                scope_compliant: true,
                summary: 'Approved',
                evidence: [],
                concerns: [],
              },
            };
          }
          codexExhausted = true;
          return {
            outcome: 'QUOTA_EXHAUSTED',
            provider: 'codex',
            model: 'gpt-6.2-sol',
            billingMode: 'subscription',
            exitCode: 1,
            signal: null,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            durationMs: 5,
            stdoutPath: null,
            stderrPath: null,
            summary: 'quota exhausted',
            retryAfterMs: 60_000,
          };
        },
      };

      const maker = makeMaker();
      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: home,
        maker,
        makers: [maker],
        checkerPool: { version: 1, checkers: [codexChecker, agyChecker] },
        processingPolicy: {
          allowed_providers: ['codex', 'agy'],
          local_only: false,
          external_transmission_allowed: true,
        },
      });
      await runner.runAll({ planId: plan!.plan_id });

      const states = Object.fromEntries(
        [...runByTask.entries()].map(([taskId, runId]) => [taskId, repo.getTaskRun(runId)!.state]),
      );
      expect(states.t1).toBe('APPROVED');
      expect(states.t2).not.toBe('APPROVED');
      expect(states.t3).not.toBe('APPROVED');
      expect(agyCheckerCalls).toBe(0);

      const rows = handle.db
        .prepare("SELECT envelope_json FROM outbox WHERE event_type = 'checkpoint.recorded'")
        .all() as Array<{ envelope_json: string }>;
      const stoppedRunIds = new Set(
        [runByTask.get('t2')!, runByTask.get('t3')!].filter(
          (id) => repo.getTaskRun(id)!.state !== 'APPROVED',
        ),
      );
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        const env = JSON.parse(row.envelope_json) as {
          stream: string;
          payload: { work_item_id: string };
        };
        expect(env.payload.work_item_id).toBe('01HZZZZZZZZZZZZZZZZZZZZZZZ');
        const runId = env.stream.replace(/^run:/, '');
        expect(stoppedRunIds.has(runId)).toBe(true);
        expect(runId).not.toBe(runByTask.get('t1'));
      }
    } finally {
      handle.close();
    }
  });
});
