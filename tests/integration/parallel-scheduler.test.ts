import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PlanSpec } from '../../packages/contracts/src/index.js';
import { FakeAdapter, FakeCheckerAdapter } from '../../packages/orch-adapters/src/index.js';
import {
  affinityPreference,
  computeCanonicalSpecHash,
  routingTaskClass,
  type AffinitySample,
} from '../../packages/orch-core/src/index.js';
import {
  OrchestratorRepository,
  openOrchestratorDb,
  type OrchestratorDbHandle,
} from '../../packages/orch-persistence/src/index.js';
import { OrchestratorRunner, runGit } from '../../packages/orch-runtime/src/index.js';

describe('parallel Orchestrator worker scheduling', () => {
  let root: string;
  let home: string;
  let project: string;
  let plan: PlanSpec;
  let handle: OrchestratorDbHandle;
  let repo: OrchestratorRepository;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-parallel-'));
    home = path.join(root, 'orchestrator');
    project = path.join(root, 'project');
    await fs.mkdir(project);
    await runGit(project, ['init', '-qb', 'main']);
    await runGit(project, ['config', 'user.name', 'Parallel fixture']);
    await runGit(project, ['config', 'user.email', 'fixture@example.org']);
    const ids = ['a', 'b', 'c'];
    for (const id of ids) await fs.writeFile(path.join(project, id + '.txt'), 'base\n');
    await runGit(project, ['add', '.']);
    await runGit(project, ['commit', '-qm', 'base']);
    const base = (await runGit(project, ['rev-parse', 'HEAD'])).stdout.trim();
    plan = {
      schema_version: 1,
      plan_id: 'parallel',
      version: 1,
      repo_path: project,
      base_ref: 'main',
      base_sha: base,
      constraints: [],
      authorized_effects: [],
      tasks: ids.map((id, index) => ({
        id,
        title: 'Change ' + id,
        objective: 'Change ' + id,
        depends_on: index === 2 ? ['a'] : [],
        non_goals: [],
        touches_paths: [id + '.txt'],
        forbidden_paths: [],
        authorized_effects: [],
        acceptance: [{ cmd: 'file_exists', args: { path: id + '.txt' }, required: true }],
        max_repair_attempts: 2,
        max_model_calls: 5,
        max_idle_minutes: 1,
        max_wall_minutes: 1,
      })),
    };
    handle = openOrchestratorDb({ orchestratorHome: home });
    repo = new OrchestratorRepository(handle.db);
  });

  afterEach(async () => {
    handle?.close();
    if (root !== undefined) await fs.rm(root, { recursive: true, force: true });
  });

  function submit() {
    repo.importPlan(plan, computeCanonicalSpecHash(plan), []);
  }

  it.each([false, true])(
    'runs independent tasks concurrently (multi-provider %s) and respects DAG and Checker identity',
    async (mixed) => {
      submit();
      const simultaneous = new Set<string>();
      const firstBatch = new Set<string>();
      const barrier = Promise.withResolvers<void>();
      const makers = (mixed ? ['fake-openai', 'fake-google'] : ['fake-openai']).map(
        (provider) =>
          new FakeAdapter({
            provider,
            handler: async (ctx) => {
              if (ctx.task.id === 'c')
                expect(
                  repo.listTaskRuns(plan.plan_id).find(({ task_id }) => task_id === 'a')?.state,
                ).toBe('APPROVED');
              simultaneous.add(ctx.runId);
              if (ctx.task.id !== 'c') firstBatch.add(provider);
              if (simultaneous.size === 2) barrier.resolve();
              if (ctx.task.id !== 'c') await barrier.promise;
              return { edits: [{ path: ctx.task.id + '.txt', content: provider + '\n' }] };
            },
          }),
      );
      const checkers = (mixed ? ['fake-openai', 'fake-google'] : ['fake-reviewer']).map(
        (provider) =>
          new FakeCheckerAdapter({
            provider,
            handler: (ctx) => {
              expect(repo.listDiffAuthors(ctx.runId)).not.toContain(provider);
              return {
                result: {
                  verdict: 'APPROVED',
                  scope_compliant: true,
                  summary: 'Approved',
                  evidence: [],
                  concerns: [],
                },
              };
            },
          }),
      );
      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: home,
        maker: makers[0]!,
        makers,
        checkerPool: { version: 1, checkers },
        concurrency: { global: 2, perQuotaPool: mixed ? 1 : 2 },
      });
      const report = await runner.runAll();
      expect(report.finalRuns.map(({ state }) => state)).toEqual([
        'APPROVED',
        'APPROVED',
        'APPROVED',
      ]);
      expect(firstBatch.size).toBe(mixed ? 2 : 1);
    },
  );

  it('reassigns pending tasks after a Maker reaches quota while its sibling is executing', async () => {
    submit();
    const failedProviderCalls: string[] = [];
    const healthyCalls: string[] = [];
    const exhausted = new FakeAdapter({
      provider: 'fake-exhausted',
      handler: async (ctx) => {
        failedProviderCalls.push(ctx.task.id);
        await delay(25);
        return { outcome: 'QUOTA_EXHAUSTED' };
      },
    });
    const healthy = new FakeAdapter({
      provider: 'fake-healthy',
      handler: async (ctx) => {
        healthyCalls.push(ctx.task.id);
        await delay(60);
        return { edits: [{ path: ctx.task.id + '.txt', content: 'capacity available\n' }] };
      },
    });
    const runner = new OrchestratorRunner({
      repo,
      orchestratorHome: home,
      maker: exhausted,
      makers: [exhausted, healthy],
      allowDirectIntegration: true,
      concurrency: { global: 2, perQuotaPool: 1 },
    });
    const report = await runner.runAll();
    expect(failedProviderCalls).toEqual(['a']);
    expect(healthyCalls).toEqual(['b', 'a', 'c']);
    expect(report.finalRuns.map(({ state }) => state)).toEqual([
      'APPROVED',
      'APPROVED',
      'APPROVED',
    ]);
    expect(report.finalRuns.every(({ repair_attempts_used }) => repair_attempts_used === 0)).toBe(
      true,
    );
  });

  it('waits without calling a Maker if its quota pool has no capacity', async () => {
    submit();
    const maker = new FakeAdapter({
      handler: () => {
        throw new Error('Maker must not run');
      },
    });
    repo.recordProviderFailure({
      provider: 'quota-pool:' + maker.modelIdentity.quota_pool_id,
      errorKind: 'QUOTA_EXHAUSTED',
      cooldownMs: 60_000,
    });
    const runner = new OrchestratorRunner({
      repo,
      orchestratorHome: home,
      maker,
      makers: [maker],
      allowDirectIntegration: true,
      concurrency: { global: 3, perQuotaPool: 3 },
    });
    const report = await runner.runAll();
    expect(report.processedRuns).toEqual([]);
    expect(report.finalRuns.map(({ state }) => state)).toEqual([
      'WAITING_CAPACITY',
      'WAITING_CAPACITY',
      'QUEUED',
    ]);
  });

  it('honors provider overrides even with affinity enabled', async () => {
    submit();
    const denied = new FakeAdapter({
      provider: 'fake-denied',
      handler: () => {
        throw new Error('Excluded Maker must not run');
      },
    });
    const permitted = new FakeAdapter({
      provider: 'fake-permitted',
      handler: (ctx) => ({
        edits: [{ path: ctx.task.id + '.txt', content: 'permitted\n' }],
      }),
    });
    repo.setProviderPolicy({
      allowedProviders: [],
      excludedProviders: ['fake-denied'],
      preferredOrder: [],
    });
    const runner = new OrchestratorRunner({
      repo,
      orchestratorHome: home,
      maker: denied,
      makers: [denied, permitted],
      allowDirectIntegration: true,
      affinity: { enabled: true },
    });
    await runner.runAll();
    const receipts = repo.listAffinityReceipts(project);
    expect(receipts).toHaveLength(3);
    expect(
      receipts.every(
        ({ model_provider, first_pass }) => model_provider === 'fake-permitted' && first_pass === 1,
      ),
    ).toBe(true);
  });

  it('serializes CAS across sibling runs and preserves both disjoint changes on the same ref', async () => {
    plan = { ...plan, tasks: plan.tasks.slice(0, 2) };
    submit();
    const ref = 'refs/orchestrator/parallel/shared';
    handle.db.prepare('UPDATE task_runs SET target_ref = ?').run(ref);
    let active = 0;
    const maker = new FakeAdapter({
      handler: (ctx) => ({
        edits: [{ path: ctx.task.id + '.txt', content: 'accepted ' + ctx.task.id + '\n' }],
      }),
    });
    const runner = new OrchestratorRunner({
      repo,
      orchestratorHome: home,
      maker,
      allowDirectIntegration: true,
      concurrency: { global: 2, perQuotaPool: 2 },
      hooks: {
        onBeforeUpdateRef: async () => {
          expect(++active).toBe(1);
          await delay(60);
        },
        onAfterUpdateRef: () => {
          active--;
        },
      },
    });
    const report = await runner.runAll();
    expect(report.finalRuns.map(({ state }) => state)).toEqual(['APPROVED', 'APPROVED']);
    expect((await runGit(project, ['show', ref + ':a.txt'])).stdout).toBe('accepted a\n');
    expect((await runGit(project, ['show', ref + ':b.txt'])).stdout).toBe('accepted b\n');
    expect(
      (await runGit(project, ['rev-list', '--count', plan.base_sha + '..' + ref])).stdout.trim(),
    ).toBe('2');
    expect((await runGit(project, ['rev-parse', 'main'])).stdout.trim()).toBe(plan.base_sha);
  });
});

describe('telemetry affinity thresholds', () => {
  const taskClass = routingTaskClass({ acceptance: [{ cmd: 'file_exists', required: true }] });
  function samples(
    modelKey: string,
    count: number,
    costUsd: number,
    firstPass: (index: number) => boolean,
  ): AffinitySample[] {
    return Array.from({ length: count }, (_, index) => ({
      role: 'maker',
      taskClass,
      modelKey,
      costUsd,
      firstPass: firstPass(index),
      completedAt: new Date(index * 1_000).toISOString(),
    }));
  }
  const baseline = samples('current', 50, 1, (index) => index % 5 !== 0);
  const choose = (results: AffinitySample[], model = 'candidate') =>
    affinityPreference({
      role: 'maker',
      taskClass,
      modelKeys: ['current', model],
      samples: [...baseline, ...results],
    });
  it('requires 50 comparable samples for each exact model and a consistent benefit', () => {
    expect(choose(samples('candidate', 49, 0.5, () => true))).toBeUndefined();
    expect(choose(samples('candidate', 50, 0.9, (index) => index % 5 !== 0))).toBeUndefined();
    expect(choose(samples('candidate', 50, 0.8, (index) => index % 5 !== 0))).toBe('candidate');
    expect(choose(samples('candidate', 50, 1, () => true))).toBe('candidate');
    expect(
      choose(
        samples('candidate', 50, 0.5, () => true),
        'upgraded',
      ),
    ).toBeUndefined();
  });
});
