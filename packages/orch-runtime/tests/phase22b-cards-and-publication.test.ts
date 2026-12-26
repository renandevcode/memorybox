import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PlanSpec } from '@memorybox/contracts';
import { lintPlanSpec } from '@memorybox/orch-core';
import { OrchestratorRepository, openOrchestratorDb } from '@memorybox/orch-persistence';
import {
  OrchestratorRunner,
  ProcessSupervisor,
  publishCompletedPlanBranches,
  pushOrchBranch,
  resolveRefSha,
  runGit,
  type CheckerExecutor,
  type MakerExecutor,
  type MakerInvocationContext,
  type MakerOutcomeKind,
  type PullRequestInfo,
  type PullRequestProvider,
} from '../src/index.js';

async function initTempRepo(
  root: string,
  files: Record<string, string> = { 'src/base.txt': 'seed\n' },
): Promise<{ readonly repoPath: string; readonly baseSha: string }> {
  const repoPath = path.join(root, 'repo');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repoPath, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, 'utf8');
  }
  await runGit(repoPath, ['init', '-b', 'main']);
  await runGit(repoPath, ['config', 'user.name', 'Test User']);
  await runGit(repoPath, ['config', 'user.email', 'test@example.com']);
  await runGit(repoPath, ['add', '-A']);
  await runGit(repoPath, ['commit', '-m', 'chore: seed']);
  const baseSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
  return { repoPath, baseSha };
}

function makeFakeMaker(input: {
  readonly provider?: string;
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
  return {
    name: `fake-${provider}`,
    provider,
    billingMode: 'subscription',
    modelIdentity: {
      adapter: 'codex',
      model_provider: provider,
      model_id: 'fake-model',
      quota_pool_id: `pool-${provider}`,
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
        model: 'fake-model',
        billingMode: 'subscription',
        exitCode: (res.outcome ?? 'COMPLETED') === 'COMPLETED' ? 0 : 1,
        signal: null,
        inputTokens: 10,
        outputTokens: 10,
        costUsd: 0,
        durationMs: 5,
        stdoutPath: null,
        stderrPath: null,
        summary: res.summary ?? 'completed',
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
      model_id: 'fake-checker-model',
      quota_pool_id: `pool-${provider}`,
      identity_verified: true,
    },
    async review() {
      return {
        outcome: 'COMPLETED',
        provider,
        model: 'fake-checker-model',
        billingMode: 'subscription',
        exitCode: 0,
        signal: null,
        inputTokens: 5,
        outputTokens: 5,
        costUsd: 0,
        durationMs: 5,
        stdoutPath: null,
        stderrPath: null,
        summary: 'Looks good',
        result: {
          verdict: 'APPROVED',
          scope_compliant: true,
          summary: 'Looks good',
          evidence: [],
          concerns: [],
        },
      };
    },
  };
}

class InMemoryPullRequestProvider implements PullRequestProvider {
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
      number: 100 + this.openPrs.length + 1,
      url: `https://github.com/example/repo/pull/${100 + this.openPrs.length + 1}`,
      headBranch: input.headBranch,
      baseBranch: input.baseBranch,
    };
    this.openPrs.push(pr);
    return pr;
  }
}

describe('Phase 2.2-B — sequential cards, ephemeral handoff, local branch resume & daemon publication', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('passes ephemeral handoff note (<=10 lines) between sequential cards, commits with core.hooksPath=/dev/null on orch/<plan_id>, and writes read-only Markdown board outside repo', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-p22b-handoff-'));
    tempDirs.push(dir);
    const { repoPath, baseSha } = await initTempRepo(dir);
    const orchHome = path.join(dir, 'orch-home');

    // Install a hostile pre-commit hook that ALWAYS fails if hooksPath is not /dev/null!
    const hookPath = path.join(repoPath, '.git', 'hooks', 'pre-commit');
    await fs.writeFile(hookPath, '#!/bin/sh\necho "HOOK MUST NOT RUN" >&2\nexit 1\n', {
      mode: 0o755,
    });

    const handle = openOrchestratorDb({ orchestratorHome: orchHome });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const plan: PlanSpec = {
        schema_version: 1,
        plan_id: 'plan-handoff-hooks',
        version: 1,
        repo_path: repoPath,
        base_ref: 'main',
        base_sha: baseSha,
        constraints: [],
        authorized_effects: [],
        tasks: [
          {
            id: 'card-1',
            title: 'Criar modulo alpha',
            objective: 'Create src/alpha.txt',
            non_goals: ['Do not edit beta'],
            depends_on: [],
            touches_paths: ['src/alpha.txt'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'file_exists', args: { path: 'src/alpha.txt' }, required: true }],
            authorized_effects: [],
            max_repair_attempts: 2,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 4,
          },
          {
            id: 'card-2',
            title: 'Fix integracao beta',
            objective: 'Create src/beta.txt using alpha',
            non_goals: [],
            depends_on: ['card-1'],
            touches_paths: ['src/beta.txt'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'file_exists', args: { path: 'src/beta.txt' }, required: true }],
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
      repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks);

      let card2ReceivedHandoff: string | null | undefined;
      const maker = makeFakeMaker({
        provider: 'fake-openai',
        handler: (ctx) => {
          if (ctx.task.id === 'card-1') {
            expect(ctx.cardNumber).toBe(1);
            expect(ctx.previousCardHandoffNote).toBeNull();
            return {
              edits: [{ path: 'src/alpha.txt', content: 'alpha ready\n' }],
              summary: 'Created alpha module cleanly\nExported helper constant',
            };
          }
          expect(ctx.cardNumber).toBe(2);
          card2ReceivedHandoff = ctx.previousCardHandoffNote;
          return {
            edits: [{ path: 'src/beta.txt', content: 'beta wired to alpha\n' }],
            summary: 'Wired beta to alpha',
          };
        },
      });
      const checker = makeFakeChecker('fake-google');

      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker,
        checkerPool: { version: 1, checkers: [checker] },
      });

      const summary = await runner.runAll({ planId: plan.plan_id });
      expect(summary.finalRuns.every((r) => r.state === 'APPROVED')).toBe(true);

      // Surgical ephemeral handoff note <= 10 lines injected into Card #2
      expect(card2ReceivedHandoff).toBeTruthy();
      expect(card2ReceivedHandoff!.split('\n').length).toBeLessThanOrEqual(10);
      expect(card2ReceivedHandoff).toContain('Card #1 concluído: Criar modulo alpha');

      // Daemon created feat(#1) and fix(#2) commits on local branch orch/plan-handoff-hooks (main untouched)
      const branchRef = 'refs/heads/orch/plan-handoff-hooks';
      const branchTip = await resolveRefSha(repoPath, branchRef);
      expect(branchTip).toMatch(/^[0-9a-f]{40}$/);
      expect(await resolveRefSha(repoPath, 'refs/heads/main')).toBe(baseSha);

      const logSubjects = (
        await runGit(repoPath, ['log', '--format=%s', `${baseSha}..${branchRef}`])
      ).stdout
        .trim()
        .split('\n');
      expect(logSubjects).toEqual(['fix(#2): Fix integracao beta', 'feat(#1): Criar modulo alpha']);

      // Read-only Markdown board written in orchestratorHome/boards/ (0o444), NEVER committed to Git
      const boardPath = path.join(orchHome, 'boards', 'plan-handoff-hooks.md');
      const boardStat = await fs.stat(boardPath);
      expect(boardStat.mode & 0o777).toBe(0o444);
      const boardContent = await fs.readFile(boardPath, 'utf8');
      expect(boardContent).toContain('- [x] #1 Criar modulo alpha');
      expect(boardContent).toContain('- [x] #2 Fix integracao beta');

      const repoFilesOnBranch = (
        await runGit(repoPath, ['ls-tree', '-r', '--name-only', branchRef])
      ).stdout.trim();
      expect(repoFilesOnBranch).not.toContain('board');
      expect(repoFilesOnBranch).not.toContain('handoff');
    } finally {
      handle.close();
    }
  }, 15_000);

  it('continues independent cards when one branch pauses in BLOCKED_ON_HUMAN', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-p22b-independent-'));
    tempDirs.push(dir);
    const { repoPath, baseSha } = await initTempRepo(dir);
    const orchHome = path.join(dir, 'orch-home');

    const handle = openOrchestratorDb({ orchestratorHome: orchHome });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const plan: PlanSpec = {
        schema_version: 1,
        plan_id: 'plan-branch-block',
        version: 1,
        repo_path: repoPath,
        base_ref: 'main',
        base_sha: baseSha,
        constraints: [],
        authorized_effects: [],
        tasks: [
          {
            id: 'c1',
            title: 'Card 1 blocked',
            objective: 'Blocks on human decision',
            non_goals: [],
            depends_on: [],
            touches_paths: ['src/c1.txt'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'file_exists', args: { path: 'src/c1.txt' }, required: true }],
            authorized_effects: [],
            max_repair_attempts: 2,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 3,
          },
          {
            id: 'c2',
            title: 'Card 2 depends on 1',
            objective: 'Must wait for c1',
            non_goals: [],
            depends_on: ['c1'],
            touches_paths: ['src/c2.txt'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'file_exists', args: { path: 'src/c2.txt' }, required: true }],
            authorized_effects: [],
            max_repair_attempts: 2,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 3,
          },
          {
            id: 'c3',
            title: 'Card 3 independent',
            objective: 'Must run even though c1 is blocked',
            non_goals: [],
            depends_on: [],
            touches_paths: ['src/c3.txt'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'file_exists', args: { path: 'src/c3.txt' }, required: true }],
            authorized_effects: [],
            max_repair_attempts: 2,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 3,
          },
        ],
      };

      const lint = lintPlanSpec(plan);
      repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks);

      const maker = makeFakeMaker({
        handler: (ctx) => {
          if (ctx.task.id === 'c1') {
            return {
              outcome: 'AUTH_ERROR',
              summary: 'Missing credentials for external service',
            };
          }
          return {
            edits: [{ path: `src/${ctx.task.id}.txt`, content: 'done\n' }],
          };
        },
      });

      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker,
        allowDirectIntegration: true,
        runDoctor: () => ({
          ok: true,
          checked_at: new Date().toISOString(),
          user: 'tester',
          effective_path: '/usr/bin:/bin',
          summary: 'ok',
          checks: [],
        }),
      });

      const summary = await runner.runAll({ planId: plan.plan_id });
      const byTask = new Map(summary.finalRuns.map((r) => [r.task_id, r.state]));
      expect(byTask.get('c1')).toBe('BLOCKED_ON_HUMAN');
      expect(byTask.get('c2')).toBe('QUEUED');
      expect(byTask.get('c3')).toBe('APPROVED');

      const cards = repo.listPlanCards(plan.plan_id);
      expect(cards.map((c) => [c.card_number, c.status])).toEqual([
        [1, 'blocked'],
        [2, 'todo'],
        [3, 'done'],
      ]);
    } finally {
      handle.close();
    }
  }, 15_000);

  it('preserves completed commits on local branch orch/<plan_id> across WAITING_CAPACITY without opening premature PR, then resumes automatically and publishes 1 PR', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-p22b-capacity-'));
    tempDirs.push(dir);
    const { repoPath, baseSha } = await initTempRepo(dir);
    const orchHome = path.join(dir, 'orch-home');

    const handle = openOrchestratorDb({ orchestratorHome: orchHome });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const plan: PlanSpec = {
        schema_version: 1,
        plan_id: 'plan-capacity-resume',
        version: 1,
        repo_path: repoPath,
        base_ref: 'main',
        base_sha: baseSha,
        constraints: [],
        authorized_effects: [],
        tasks: [1, 2, 3, 4].map((n) => ({
          id: `c${n}`,
          title: `Implementar parte ${n}`,
          objective: `Create src/part-${n}.txt`,
          non_goals: [],
          depends_on: n === 1 ? [] : [`c${n - 1}`],
          touches_paths: [`src/part-${n}.txt`],
          forbidden_paths: [],
          acceptance: [{ cmd: 'file_exists', args: { path: `src/part-${n}.txt` }, required: true }],
          authorized_effects: [],
          max_repair_attempts: 2,
          max_wall_minutes: 5,
          max_idle_minutes: 2,
          max_model_calls: 5,
        })),
      };

      const lint = lintPlanSpec(plan);
      repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks);

      let quotaExhausted = false;
      const pushedBranches: string[] = [];
      const prProvider = new InMemoryPullRequestProvider();

      const maker = makeFakeMaker({
        provider: 'fake-openai',
        handler: (ctx) => {
          if (ctx.task.id === 'c3' && quotaExhausted) {
            return {
              outcome: 'QUOTA_EXHAUSTED',
              summary: 'Quota window reached at 3am',
              retryAfterMs: 60_000,
            };
          }
          if (ctx.task.id === 'c2') {
            quotaExhausted = true;
          }
          return {
            edits: [
              { path: `src/part-${ctx.cardNumber}.txt`, content: `part ${ctx.cardNumber}\n` },
            ],
            summary: `Implemented part ${ctx.cardNumber} cleanly`,
          };
        },
      });
      const checker = makeFakeChecker('fake-google');

      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker,
        makers: [maker],
        checkerPool: { version: 1, checkers: [checker] },
        publication: {
          enabled: true,
          prProvider,
          gitPusher: async ({ branchName }) => {
            pushedBranches.push(branchName);
          },
        },
      });

      // Round 1: Cards #1 and #2 complete; Card #3 hits quota -> WAITING_CAPACITY!
      const round1 = await runner.runAll({ planId: plan.plan_id });
      const r1States = new Map(round1.finalRuns.map((r) => [r.task_id, r.state]));
      expect(r1States.get('c1')).toBe('APPROVED');
      expect(r1States.get('c2')).toBe('APPROVED');
      expect(r1States.get('c3')).toBe('WAITING_CAPACITY');
      expect(r1States.get('c4')).toBe('QUEUED');

      // Commits #1 and #2 MUST be preserved on local branch orch/plan-capacity-resume
      const branchRef = 'refs/heads/orch/plan-capacity-resume';
      const midCount = (
        await runGit(repoPath, ['rev-list', '--count', `${baseSha}..${branchRef}`])
      ).stdout.trim();
      expect(midCount).toBe('2');
      // ZERO premature push or Draft PR while waiting for capacity!
      expect(pushedBranches).toHaveLength(0);
      expect(prProvider.createCalls).toBe(0);

      // Quota resets -> expire cooldown and resume automatically from Card #3!
      quotaExhausted = false;
      handle.db.prepare("UPDATE provider_health SET resume_at = '2000-01-01T00:00:00.000Z'").run();

      const round2 = await runner.runAll({ planId: plan.plan_id });
      expect(round2.finalRuns.every((r) => r.state === 'APPROVED')).toBe(true);

      // Same branch now has all 4 sequential commits feat(#1)..feat(#4)
      const finalCount = (
        await runGit(repoPath, ['rev-list', '--count', `${baseSha}..${branchRef}`])
      ).stdout.trim();
      expect(finalCount).toBe('4');

      // Pushed once to orch/plan-capacity-resume and opened exactly 1 PR (never merged)
      expect(pushedBranches).toEqual(['orch/plan-capacity-resume']);
      expect(prProvider.createCalls).toBe(1);
      const pubs = repo.listPlanPublications(plan.plan_id);
      expect(pubs).toHaveLength(1);
      expect(pubs[0]).toMatchObject({
        branch_name: 'orch/plan-capacity-resume',
        consolidated_review_status: 'PASSED',
        push_status: 'PUSHED',
        pr_status: 'CREATED',
        pr_number: 101,
        handoff_proposals_emitted: 3, // Capped at max 3 out of 4 cards!
      });
      const proposedRules = repo
        .listOutbox('PENDING')
        .filter((o) => o.event_type === 'rule.proposed');
      expect(proposedRules).toHaveLength(3);
      expect(repo.getPlan(plan.plan_id)?.status).toBe('COMPLETED');
    } finally {
      handle.close();
    }
  }, 20_000);

  it('catches cross-card integration breaks in consolidated final review and blocks push/PR', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-p22b-consolidated-'));
    tempDirs.push(dir);
    const { repoPath, baseSha } = await initTempRepo(dir, {
      'src/a.txt': 'v1\n',
      'src/b.txt': 'v1\n',
    });
    const orchHome = path.join(dir, 'orch-home');

    const handle = openOrchestratorDb({ orchestratorHome: orchHome });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const plan: PlanSpec = {
        schema_version: 1,
        plan_id: 'plan-cross-card-break',
        version: 1,
        repo_path: repoPath,
        base_ref: 'main',
        base_sha: baseSha,
        constraints: [],
        authorized_effects: [],
        tasks: [
          {
            id: 'c1',
            title: 'Card 1',
            objective: 'Edit a.txt',
            non_goals: [],
            depends_on: [],
            touches_paths: ['src/a.txt'],
            forbidden_paths: [],
            acceptance: [
              { cmd: 'grep', args: { path: 'src/a.txt', pattern: 'v2' }, required: true },
            ],
            authorized_effects: [],
            max_repair_attempts: 1,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 3,
          },
          {
            id: 'c2',
            title: 'Card 2',
            objective: 'Edit b.txt',
            non_goals: [],
            depends_on: ['c1'],
            touches_paths: ['src/b.txt'],
            forbidden_paths: [],
            acceptance: [
              { cmd: 'grep', args: { path: 'src/b.txt', pattern: 'v2' }, required: true },
            ],
            authorized_effects: [],
            max_repair_attempts: 1,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 3,
          },
        ],
      };

      const lint = lintPlanSpec(plan);
      repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks);

      const prProvider = new InMemoryPullRequestProvider();
      let pushCalled = false;

      const maker = makeFakeMaker({
        handler: (ctx) => ({
          edits: [{ path: ctx.task.id === 'c1' ? 'src/a.txt' : 'src/b.txt', content: 'v2\n' }],
        }),
      });

      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker,
        allowDirectIntegration: true,
        publication: {
          enabled: true,
          prProvider,
          gitPusher: async () => {
            pushCalled = true;
          },
          onConsolidatedReview: ({ changes }) => ({
            passed: false,
            summaryRedacted: `Cross-card regression across ${changes.length} files`,
          }),
        },
      });

      const summary = await runner.runAll({ planId: plan.plan_id });
      expect(summary.publications?.some((p) => p.status === 'CONSOLIDATED_REVIEW_FAILED')).toBe(
        true,
      );
      expect(pushCalled).toBe(false);
      expect(prProvider.createCalls).toBe(0);
      expect(
        repo.getPlanPublication(plan.plan_id, 'orch/plan-cross-card-break')
          ?.consolidated_review_status,
      ).toBe('FAILED');
    } finally {
      handle.close();
    }
  }, 15_000);

  it('reconciles existing PR idempotently after daemon reboot without duplicating PRs and forbids pushing non-orch branches', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-p22b-idempotent-pr-'));
    tempDirs.push(dir);
    const { repoPath, baseSha } = await initTempRepo(dir);
    const orchHome = path.join(dir, 'orch-home');

    // Guardrail: pushOrchBranch MUST refuse main/master or any non-orch/* branch
    await expect(pushOrchBranch({ repoPath, branchName: 'main' })).rejects.toThrow(
      /Refusing to push non-orchestrator branch/,
    );

    const handle = openOrchestratorDb({ orchestratorHome: orchHome });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const plan: PlanSpec = {
        schema_version: 1,
        plan_id: 'plan-pr-reconcile',
        version: 1,
        repo_path: repoPath,
        base_ref: 'main',
        base_sha: baseSha,
        constraints: [],
        authorized_effects: [],
        tasks: [
          {
            id: 'c1',
            title: 'Card 1',
            objective: 'Create src/ok.txt',
            non_goals: [],
            depends_on: [],
            touches_paths: ['src/ok.txt'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'file_exists', args: { path: 'src/ok.txt' }, required: true }],
            authorized_effects: [],
            max_repair_attempts: 1,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 3,
          },
        ],
      };

      const lint = lintPlanSpec(plan);
      repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks);

      const prProvider = new InMemoryPullRequestProvider();
      // Simulate a crash right after PR was already created on GitHub before SQLite saved pr_status!
      prProvider.openPrs.push({
        number: 77,
        url: 'https://github.com/example/repo/pull/77',
        headBranch: 'orch/plan-pr-reconcile',
        baseBranch: 'main',
      });

      const maker = makeFakeMaker({
        handler: () => ({ edits: [{ path: 'src/ok.txt', content: 'ok\n' }] }),
      });

      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker,
        allowDirectIntegration: true,
        publication: {
          enabled: true,
          prProvider,
          gitPusher: async () => undefined,
        },
      });

      const summary = await runner.runAll({ planId: plan.plan_id });
      expect(summary.publications?.[0]).toMatchObject({
        status: 'PR_RECONCILED',
      });
      expect(prProvider.createCalls).toBe(0);
      expect(prProvider.findCalls).toBe(1);
      expect(repo.getPlanPublication(plan.plan_id, 'orch/plan-pr-reconcile')).toMatchObject({
        pr_status: 'RECONCILED',
        pr_number: 77,
        pr_url: 'https://github.com/example/repo/pull/77',
      });

      // Re-running publication after another reboot is a pure no-op (ALREADY_PUBLISHED)
      const second = await publishCompletedPlanBranches({
        planId: plan.plan_id,
        repo,
        orchestratorHome: orchHome,
        supervisor: new ProcessSupervisor(),
        options: {
          enabled: true,
          prProvider,
          gitPusher: async () => undefined,
        },
      });
      expect(second[0]?.status).toBe('ALREADY_PUBLISHED');
      expect(prProvider.createCalls).toBe(0);
    } finally {
      handle.close();
    }
  }, 15_000);

  it('removes and prunes disposable worktrees on APPROVED and FAILED_TERMINAL runs, and isolates consolidated_review with PYTHONDONTWRITEBYTECODE=1 without dirtying main repo', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-v225-worktree-cleanup-'));
    tempDirs.push(dir);
    const { repoPath, baseSha } = await initTempRepo(dir, {
      'app.py': 'def add(a, b):\n    return a + b\n',
      'test_app.py':
        'import unittest\nfrom app import add\n\nclass TestApp(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(1, 2), 3)\n',
    });
    const orchHome = path.join(dir, 'orch-home');
    const handle = openOrchestratorDb({ dbPath: path.join(orchHome, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const plan: PlanSpec = {
        schema_version: 1,
        plan_id: 'plan-v225-cleanup',
        version: 1,
        repo_path: repoPath,
        base_ref: 'main',
        base_sha: baseSha,
        constraints: [],
        authorized_effects: [],
        tasks: [
          {
            id: 't1',
            title: 'Add sub helper',
            objective: 'Add sub(a, b)',
            non_goals: [],
            depends_on: [],
            touches_paths: ['app.py'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'test', required: true }],
            authorized_effects: [],
            max_repair_attempts: 0,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 3,
          },
          {
            id: 't2',
            title: 'Add test for sub helper',
            objective: 'Test sub(a, b)',
            non_goals: [],
            depends_on: ['t1'],
            touches_paths: ['test_app.py'],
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
      expect(lint.valid).toBe(true);
      const imported = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks);

      let observedConsolidatedWorktree: string | null = null;
      const maker = makeFakeMaker({
        handler: (ctx) => {
          if (ctx.task.id === 't1') {
            return {
              edits: [
                {
                  path: 'app.py',
                  content: 'def add(a, b):\n    return a + b\n\ndef sub(a, b):\n    return a - b\n',
                },
              ],
            };
          }
          return {
            edits: [
              {
                path: 'test_app.py',
                content:
                  'import unittest\nfrom app import add, sub\n\nclass TestApp(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(1, 2), 3)\n    def test_sub(self):\n        self.assertEqual(sub(5, 2), 3)\n',
              },
            ],
          };
        },
      });

      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker,
        allowDirectIntegration: true,
        publication: {
          enabled: false,
          onConsolidatedReview: (input) => {
            observedConsolidatedWorktree = input.worktreePath;
            return { passed: true, summaryRedacted: 'Consolidated Python review passed' };
          },
        },
      });

      const summary = await runner.runAll({ planId: plan.plan_id });
      expect(summary.finalRuns.filter((r) => r.state === 'APPROVED')).toHaveLength(2);
      expect(observedConsolidatedWorktree).not.toBeNull();
      expect(path.resolve(observedConsolidatedWorktree!)).not.toBe(path.resolve(repoPath));

      // All disposable run worktrees AND the consolidated worktree must be removed and pruned!
      for (const run of imported.runs) {
        const refreshed = repo.getTaskRun(run.run_id)!;
        expect(refreshed.worktree_path).not.toBeNull();
        await expect(fs.access(refreshed.worktree_path!)).rejects.toThrow();
      }
      await expect(fs.access(observedConsolidatedWorktree!)).rejects.toThrow();

      const wtList = (await runGit(repoPath, ['worktree', 'list', '--porcelain'])).stdout;
      expect(wtList.match(/^worktree /gm)?.length).toBe(1);

      // Main repository must stay completely clean (no __pycache__ left behind)
      const mainStatus = (await runGit(repoPath, ['status', '--porcelain'])).stdout.trim();
      expect(mainStatus).toBe('');

      // Also verify FAILED_TERMINAL run cleans up its disposable worktree
      const failPlan: PlanSpec = {
        ...plan,
        plan_id: 'plan-v225-fail-cleanup',
        tasks: [
          {
            id: 'tf',
            title: 'Broken edit',
            objective: 'Trigger FAILED_TERMINAL after gate failure',
            non_goals: [],
            depends_on: [],
            touches_paths: ['app.py'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'test', required: true }],
            authorized_effects: [],
            max_repair_attempts: 0,
            max_wall_minutes: 5,
            max_idle_minutes: 2,
            max_model_calls: 2,
          },
        ],
      };
      const failLint = lintPlanSpec(failPlan);
      expect(failLint.valid).toBe(true);
      const failRun = repo.importPlan(failLint.plan!, failLint.spec_hash!, failLint.task_risks)
        .runs[0]!;
      const failingRunner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: makeFakeMaker({
          handler: () => ({
            edits: [{ path: 'app.py', content: 'def add(a, b):\n    return 999\n' }],
          }),
        }),
        allowDirectIntegration: true,
      });
      const failSummary = await failingRunner.runAll({ planId: failPlan.plan_id });
      expect(
        failSummary.finalRuns.filter((r) => r.state === 'FAILED_TERMINAL').map((r) => r.run_id),
      ).toContain(failRun.run_id);
      const refreshedFail = repo.getTaskRun(failRun.run_id)!;
      expect(refreshedFail.worktree_path).not.toBeNull();
      await expect(fs.access(refreshedFail.worktree_path!)).rejects.toThrow();
      const wtListAfterFail = (await runGit(repoPath, ['worktree', 'list', '--porcelain'])).stdout;
      expect(wtListAfterFail.match(/^worktree /gm)?.length).toBe(1);
    } finally {
      handle.close();
    }
  }, 20_000);
});
