import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CheckerMode, PlanSpec } from '@memorybox/contracts';
import { lintPlanSpec } from '@memorybox/orch-core';
import { OrchestratorRepository, openOrchestratorDb } from '@memorybox/orch-persistence';
import {
  OrchestratorRunner,
  runGit,
  type CheckerExecutor,
  type CheckerInvocationContext,
  type MakerExecutor,
} from '../src/index.js';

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
  const baseSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
  return { repoPath, baseSha };
}

function makePlan(
  repoPath: string,
  baseSha: string,
  planId: string,
  checkerMode?: CheckerMode,
): PlanSpec {
  return {
    schema_version: 1,
    plan_id: planId,
    version: 1,
    repo_path: repoPath,
    base_ref: 'main',
    base_sha: baseSha,
    ...(checkerMode !== undefined ? { checker_mode: checkerMode } : {}),
    constraints: [],
    authorized_effects: [],
    tasks: [
      {
        id: 't1',
        title: 'Update app value',
        objective: 'Change value from 1 to 2',
        non_goals: [],
        depends_on: [],
        touches_paths: ['src/app.ts'],
        forbidden_paths: [],
        acceptance: [{ cmd: 'file_exists', args: { path: 'src/app.ts' }, required: true }],
        authorized_effects: [],
        max_repair_attempts: 1,
        max_wall_minutes: 5,
        max_idle_minutes: 2,
        max_model_calls: 4,
      },
    ],
  };
}

function makeFakeMaker(provider: 'agy' | 'codex' | 'claude-code'): MakerExecutor {
  const modelProvider =
    provider === 'agy' ? 'google' : provider === 'codex' ? 'openai' : 'anthropic';
  const adapter = provider === 'agy' ? 'agy' : provider === 'codex' ? 'codex' : 'claude';
  const modelId =
    provider === 'agy'
      ? 'gemini-4-neon-medium'
      : provider === 'codex'
        ? 'gpt-6.2-sol'
        : 'claude-sonnet-4-6';
  return {
    name: `${adapter}-maker`,
    provider,
    billingMode: 'subscription',
    modelIdentity: {
      adapter,
      model_provider: modelProvider,
      model_id: modelId,
      quota_pool_id: `${modelProvider}:pool`,
      identity_verified: true,
    },
    async execute(ctx) {
      await fs.writeFile(
        path.join(ctx.worktreePath, 'src', 'app.ts'),
        'export const value = 2;\n',
        'utf8',
      );
      return {
        outcome: 'COMPLETED',
        provider,
        model: modelId,
        billingMode: 'subscription',
        exitCode: 0,
        signal: null,
        inputTokens: 10,
        outputTokens: 10,
        costUsd: 0,
        durationMs: 10,
        stdoutPath: null,
        stderrPath: null,
        summary: 'SECRET_MAKER_PROSE_NEVER_GIVEN_TO_CHECKER',
      };
    },
  };
}

function makeFakeChecker(
  provider: 'agy' | 'codex' | 'claude-code',
  options?: {
    readonly quotaExhausted?: boolean;
    readonly onReview?: (ctx: CheckerInvocationContext) => void;
  },
): CheckerExecutor {
  const modelProvider =
    provider === 'agy' ? 'google' : provider === 'codex' ? 'openai' : 'anthropic';
  const adapter = provider === 'agy' ? 'agy' : provider === 'codex' ? 'codex' : 'claude';
  const modelId =
    provider === 'agy'
      ? 'gemini-4-neon-medium'
      : provider === 'codex'
        ? 'gpt-6.2-sol'
        : 'claude-sonnet-4-6';
  return {
    name: `${adapter}-checker`,
    provider,
    billingMode: 'subscription',
    modelIdentity: {
      adapter,
      model_provider: modelProvider,
      model_id: modelId,
      quota_pool_id: `${modelProvider}:checker-pool`,
      identity_verified: true,
    },
    async inspectQuota() {
      return options?.quotaExhausted
        ? { status: 'exhausted', resetAt: Date.now() + 60_000 }
        : { status: 'available' };
    },
    async review(ctx) {
      options?.onReview?.(ctx);
      if (options?.quotaExhausted) {
        return {
          outcome: 'QUOTA_EXHAUSTED',
          provider,
          model: modelId,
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
      }
      return {
        outcome: 'COMPLETED',
        provider,
        model: modelId,
        billingMode: 'subscription',
        exitCode: 0,
        signal: null,
        inputTokens: 10,
        outputTokens: 10,
        costUsd: 0,
        durationMs: 10,
        stdoutPath: null,
        stderrPath: null,
        summary: 'Approved in clean session',
        result: {
          verdict: 'APPROVED',
          scope_compliant: true,
          summary: 'Approved in clean session',
          evidence: [],
          concerns: [],
        },
      };
    },
  };
}

describe('checker_mode: exogenous vs opt-in same_provider_clean_session', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('includes checker_mode in canonical spec_hash and executes same_provider_clean_session with clean Checker context', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-single-provider-'));
    tempDirs.push(dir);
    const home = path.join(dir, 'home');
    await fs.mkdir(home, { recursive: true });
    const { repoPath, baseSha } = await initTempRepo(dir);

    const exoLint = lintPlanSpec(makePlan(repoPath, baseSha, 'plan-mode-hash'));
    const singleLint = lintPlanSpec(
      makePlan(repoPath, baseSha, 'plan-mode-hash', 'same_provider_clean_session'),
    );
    expect(exoLint.valid).toBe(true);
    expect(singleLint.valid).toBe(true);
    expect(singleLint.spec_hash).not.toBe(exoLint.spec_hash);

    const handle = openOrchestratorDb({ dbPath: path.join(home, 'state.sqlite') });
    try {
      const repo = new OrchestratorRepository(handle.db);
      repo.setProviderPolicy({
        allowedProviders: ['google'],
        excludedProviders: ['openai', 'anthropic'],
        preferredOrder: ['google'],
      });
      const imported = repo.importPlan(
        singleLint.plan!,
        singleLint.spec_hash!,
        singleLint.task_risks,
      );
      const run = imported.runs[0]!;

      let reviewedCtx: CheckerInvocationContext | undefined;
      const agyMaker = makeFakeMaker('agy');
      const agyChecker = makeFakeChecker('agy', {
        onReview: (ctx) => {
          reviewedCtx = ctx;
        },
      });
      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: home,
        maker: agyMaker,
        makers: [agyMaker],
        checkerPool: { version: 1, checkers: [agyChecker] },
      });

      await runner.runAll({ planId: singleLint.plan!.plan_id });
      const finalRun = repo.getTaskRun(run.run_id)!;
      expect(finalRun.state).toBe('APPROVED');
      expect(finalRun.integrated_commit).toBeTruthy();
      expect(reviewedCtx).toBeDefined();
      expect(reviewedCtx!.diffRedacted).toContain('export const value = 2;');
      expect(reviewedCtx!.gateRuns.length).toBeGreaterThan(0);
      // Clean-session Checker NEVER receives Maker prose
      expect(JSON.stringify(reviewedCtx)).not.toContain(
        'SECRET_MAKER_PROSE_NEVER_GIVEN_TO_CHECKER',
      );
    } finally {
      handle.close();
    }
  });

  it('NEVER silently downgrades an exogenous plan to same_provider_clean_session when the exogenous Checker loses quota (goes to WAITING_CAPACITY)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-no-downgrade-'));
    tempDirs.push(dir);
    const home = path.join(dir, 'home');
    await fs.mkdir(home, { recursive: true });
    const { repoPath, baseSha } = await initTempRepo(dir);

    const exoLint = lintPlanSpec(makePlan(repoPath, baseSha, 'plan-exo-strict', 'exogenous'));
    expect(exoLint.valid).toBe(true);

    const handle = openOrchestratorDb({ dbPath: path.join(home, 'state.sqlite') });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const imported = repo.importPlan(exoLint.plan!, exoLint.spec_hash!, exoLint.task_risks);
      const run = imported.runs[0]!;

      let agyCheckerCalls = 0;
      let codexExhausted = false;
      const agyMaker = makeFakeMaker('agy');
      const agyChecker = makeFakeChecker('agy', {
        onReview: () => {
          agyCheckerCalls += 1;
        },
      });
      const codexChecker: CheckerExecutor = {
        ...makeFakeChecker('codex'),
        async inspectQuota() {
          return codexExhausted
            ? { status: 'exhausted', resetAt: Date.now() + 60_000 }
            : { status: 'available' };
        },
        async review() {
          // Simulate exogenous Checker hitting quota during REVIEWING after Maker succeeded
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

      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: home,
        maker: agyMaker,
        makers: [agyMaker],
        checkerPool: { version: 1, checkers: [codexChecker, agyChecker] },
      });

      await runner.runAll({ planId: exoLint.plan!.plan_id });
      const pausedRun = repo.getTaskRun(run.run_id)!;
      expect(pausedRun.state).toBe('WAITING_CAPACITY');
      expect(pausedRun.pending_review_hash).toBeTruthy();
      // Same-provider agyChecker MUST NOT have been invoked on an exogenous plan!
      expect(agyCheckerCalls).toBe(0);
    } finally {
      handle.close();
    }
  });

  it('emits checkpoint.recorded atomically on WAITING_CAPACITY only with an explicit cross-provider ProcessingPolicy (F3.2)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-checkpoint-outbox-'));
    tempDirs.push(dir);
    const home = path.join(dir, 'home');
    await fs.mkdir(home, { recursive: true });
    const { repoPath, baseSha } = await initTempRepo(dir);

    const exoLint = lintPlanSpec(makePlan(repoPath, baseSha, 'plan-exo-strict', 'exogenous'));
    const exoPlanWithWorkItem = {
      ...exoLint.plan!,
      work_item_id: '01HZZZZZZZZZZZZZZZZZZZZZZZ',
    } as typeof exoLint.plan;
    expect(exoLint.valid).toBe(true);

    const handle = openOrchestratorDb({ dbPath: path.join(home, 'state.sqlite') });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const imported = repo.importPlan(
        exoPlanWithWorkItem!,
        exoLint.spec_hash!,
        exoLint.task_risks,
      );
      const run = imported.runs[0]!;

      let agyCheckerCalls = 0;
      let codexExhausted = false;
      const agyMaker = makeFakeMaker('agy');
      const agyChecker = makeFakeChecker('agy', {
        onReview: () => {
          agyCheckerCalls += 1;
        },
      });
      const codexChecker: CheckerExecutor = {
        ...makeFakeChecker('codex'),
        async inspectQuota() {
          return codexExhausted
            ? { status: 'exhausted', resetAt: Date.now() + 60_000 }
            : { status: 'available' };
        },
        async review() {
          // Simulate exogenous Checker hitting quota during REVIEWING after Maker succeeded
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

      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: home,
        maker: agyMaker,
        makers: [agyMaker],
        checkerPool: { version: 1, checkers: [codexChecker, agyChecker] },
        processingPolicy: {
          allowed_providers: ['codex', 'agy'],
          local_only: false,
          external_transmission_allowed: true,
        },
      });

      await runner.runAll({ planId: exoLint.plan!.plan_id });
      const pausedRun = repo.getTaskRun(run.run_id)!;
      expect(pausedRun.state).toBe('WAITING_CAPACITY');
      expect(pausedRun.pending_review_hash).toBeTruthy();
      // Same-provider agyChecker MUST NOT have been invoked on an exogenous plan!
      expect(agyCheckerCalls).toBe(0);
      const outboxRows = handle.db
        .prepare("SELECT envelope_json FROM outbox WHERE event_type = 'checkpoint.recorded'")
        .all() as Array<{ envelope_json: string }>;
      expect(outboxRows.length).toBeGreaterThan(0);
      const envelope = JSON.parse(outboxRows[0]!.envelope_json) as {
        payload: { work_item_id: string };
      };
      expect(envelope.payload.work_item_id).toBe('01HZZZZZZZZZZZZZZZZZZZZZZZ');
    } finally {
      handle.close();
    }
  });

  it('emits no checkpoint.recorded without an explicit ProcessingPolicy, even with a WorkItem (F3.2 fail-closed)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-checkpoint-outbox-'));
    tempDirs.push(dir);
    const home = path.join(dir, 'home');
    await fs.mkdir(home, { recursive: true });
    const { repoPath, baseSha } = await initTempRepo(dir);

    const exoLint = lintPlanSpec(makePlan(repoPath, baseSha, 'plan-exo-strict', 'exogenous'));
    const exoPlanWithWorkItem = {
      ...exoLint.plan!,
      work_item_id: '01HZZZZZZZZZZZZZZZZZZZZZZZ',
    } as typeof exoLint.plan;
    expect(exoLint.valid).toBe(true);

    const handle = openOrchestratorDb({ dbPath: path.join(home, 'state.sqlite') });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const imported = repo.importPlan(
        exoPlanWithWorkItem!,
        exoLint.spec_hash!,
        exoLint.task_risks,
      );
      const run = imported.runs[0]!;

      let agyCheckerCalls = 0;
      let codexExhausted = false;
      const agyMaker = makeFakeMaker('agy');
      const agyChecker = makeFakeChecker('agy', {
        onReview: () => {
          agyCheckerCalls += 1;
        },
      });
      const codexChecker: CheckerExecutor = {
        ...makeFakeChecker('codex'),
        async inspectQuota() {
          return codexExhausted
            ? { status: 'exhausted', resetAt: Date.now() + 60_000 }
            : { status: 'available' };
        },
        async review() {
          // Simulate exogenous Checker hitting quota during REVIEWING after Maker succeeded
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

      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: home,
        maker: agyMaker,
        makers: [agyMaker],
        checkerPool: { version: 1, checkers: [codexChecker, agyChecker] },
      });

      await runner.runAll({ planId: exoLint.plan!.plan_id });
      const pausedRun = repo.getTaskRun(run.run_id)!;
      expect(pausedRun.state).toBe('WAITING_CAPACITY');
      expect(pausedRun.pending_review_hash).toBeTruthy();
      // Same-provider agyChecker MUST NOT have been invoked on an exogenous plan!
      expect(agyCheckerCalls).toBe(0);
      const outboxRows = handle.db
        .prepare("SELECT envelope_json FROM outbox WHERE event_type = 'checkpoint.recorded'")
        .all() as Array<{ envelope_json: string }>;
      expect(outboxRows).toHaveLength(0);
    } finally {
      handle.close();
    }
  });

  it('blocks in BLOCKED_ON_HUMAN after 3 identical Maker failures when the alternate Maker only has a cooling-down exogenous Checker (no WAITING_CAPACITY loop)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-no-failover-loop-'));
    tempDirs.push(dir);
    const home = path.join(dir, 'home');
    await fs.mkdir(home, { recursive: true });
    const { repoPath, baseSha } = await initTempRepo(dir);

    const lint = lintPlanSpec(makePlan(repoPath, baseSha, 'plan-failover-loop', 'exogenous'));
    expect(lint.valid).toBe(true);

    const handle = openOrchestratorDb({ dbPath: path.join(home, 'state.sqlite') });
    try {
      const repo = new OrchestratorRepository(handle.db);
      repo.setProviderPolicy({
        allowedProviders: ['google', 'anthropic'],
        excludedProviders: ['openai'],
        preferredOrder: ['google', 'anthropic'],
      });
      const imported = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks);
      const run = imported.runs[0]!;

      let agyCalls = 0;
      const failingAgyMaker: MakerExecutor = {
        ...makeFakeMaker('agy'),
        modelIdentity: {
          adapter: 'agy',
          model_provider: 'google',
          model_id: 'gemini-4-neon-medium',
          quota_pool_id: 'google:agy:gemini',
          identity_verified: true,
        },
        async execute() {
          agyCalls += 1;
          return {
            outcome: 'INFRA_FAILURE',
            provider: 'agy',
            model: 'gemini-4-neon-medium',
            billingMode: 'subscription',
            exitCode: 0,
            signal: null,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            durationMs: 10,
            stdoutPath: null,
            stderrPath: null,
            summary: 'agy JSON response field was empty',
          };
        },
      };
      const claudeMaker = makeFakeMaker('claude-code');
      const agyChecker: CheckerExecutor = {
        ...makeFakeChecker('agy'),
        modelIdentity: {
          adapter: 'agy',
          model_provider: 'google',
          model_id: 'gemini-4-neon-medium',
          quota_pool_id: 'google:agy:gemini',
          identity_verified: true,
        },
      };
      const claudeChecker = makeFakeChecker('claude-code');

      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: home,
        maker: failingAgyMaker,
        makers: [failingAgyMaker, claudeMaker],
        checkerPool: { version: 1, checkers: [claudeChecker, agyChecker] },
        transientBackoffMs: [1, 1, 5_000],
        sleep: async () => undefined,
      });

      await runner.runAll({ planId: lint.plan!.plan_id });
      const finalRun = repo.getTaskRun(run.run_id)!;
      expect(agyCalls).toBe(3);
      expect(finalRun.state).toBe('BLOCKED_ON_HUMAN');
      expect(finalRun.blocked_reason).toContain('Repeated identical INFRA_FAILURE');
      expect(repo.listEvents(run.run_id).map((e) => e.event_type)).toContain(
        'attempt.repeated_cli_error_blocked',
      );
      expect(repo.listEvents(run.run_id).map((e) => e.event_type)).not.toContain(
        'attempt.maker_cli_error_failover',
      );
    } finally {
      handle.close();
    }
  });

  it('clears quota-pool:* COOLDOWN state in provider_health after Maker and Checker succeed', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-pool-health-reset-'));
    tempDirs.push(dir);
    const home = path.join(dir, 'home');
    await fs.mkdir(home, { recursive: true });
    const { repoPath, baseSha } = await initTempRepo(dir);

    const lint = lintPlanSpec(makePlan(repoPath, baseSha, 'plan-pool-reset', 'exogenous'));
    expect(lint.valid).toBe(true);

    const handle = openOrchestratorDb({ dbPath: path.join(home, 'state.sqlite') });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const imported = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks);
      const run = imported.runs[0]!;

      const agyMaker = makeFakeMaker('agy');
      const claudeChecker = makeFakeChecker('claude-code');
      const pastIso = '2020-01-01T00:00:00.000Z';
      for (const providerKey of [
        `quota-pool:${agyMaker.modelIdentity.quota_pool_id}`,
        `quota-pool:${claudeChecker.modelIdentity.quota_pool_id}`,
      ]) {
        handle.db
          .prepare(
            `INSERT INTO provider_health (provider, status, consecutive_failures, last_error_kind, last_error_at, resume_at, updated_at)
             VALUES (?, 'COOLDOWN', 4, 'INFRA_FAILURE', ?, ?, ?)`,
          )
          .run(providerKey, pastIso, pastIso, pastIso);
      }

      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: home,
        maker: agyMaker,
        makers: [agyMaker],
        checkerPool: { version: 1, checkers: [claudeChecker] },
      });

      await runner.runAll({ planId: lint.plan!.plan_id });
      expect(repo.getTaskRun(run.run_id)?.state).toBe('APPROVED');

      for (const providerKey of [
        'agy',
        `quota-pool:${agyMaker.modelIdentity.quota_pool_id}`,
        'claude-code',
        `quota-pool:${claudeChecker.modelIdentity.quota_pool_id}`,
      ]) {
        expect(repo.getProviderHealth(providerKey)).toMatchObject({
          status: 'HEALTHY',
          consecutive_failures: 0,
          last_error_kind: null,
          resume_at: null,
        });
      }
    } finally {
      handle.close();
    }
  });

  it('populates redacted last_gate_feedback on HOLD_FOR_HUMAN (Level 3 CONCERNS) and delivers Checker concerns to Maker on resume (v2.2.13)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-concerns-feedback-'));
    tempDirs.push(dir);
    const home = path.join(dir, 'home');
    await fs.mkdir(home, { recursive: true });
    const { repoPath, baseSha } = await initTempRepo(dir);

    const basePlan = makePlan(repoPath, baseSha, 'plan-concerns-resume', 'exogenous');
    const level3Plan: PlanSpec = {
      ...basePlan,
      authorized_effects: ['modify_protected_test'],
      tasks: basePlan.tasks.map((t) => ({
        ...t,
        authorized_effects: ['modify_protected_test'],
      })),
    };
    const lint = lintPlanSpec(level3Plan);
    expect(lint.valid).toBe(true);
    expect(lint.task_risks[0]?.effective_risk_level).toBe(3);

    const handle = openOrchestratorDb({ dbPath: path.join(home, 'state.sqlite') });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const imported = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks);
      const run = imported.runs[0]!;

      const observedFeedbacks: Array<string | null> = [];
      const baseMaker = makeFakeMaker('agy');
      const makerWithCapture: MakerExecutor = {
        ...baseMaker,
        async execute(ctx) {
          observedFeedbacks.push(ctx.previousGateFeedback);
          const content =
            observedFeedbacks.length === 1
              ? 'export const value = 2;\n'
              : 'export const value = 3;\n';
          await fs.writeFile(path.join(ctx.worktreePath, 'src', 'app.ts'), content, 'utf8');
          return {
            outcome: 'COMPLETED',
            provider: 'agy',
            model: baseMaker.modelIdentity.model_id,
            billingMode: 'subscription',
            exitCode: 0,
            signal: null,
            inputTokens: 10,
            outputTokens: 10,
            costUsd: 0,
            durationMs: 10,
            stdoutPath: null,
            stderrPath: null,
            summary: `maker attempt ${observedFeedbacks.length}`,
          };
        },
      };

      const secretLeakedInConcern = 'ghp_1234567890abcdef1234567890abcdef1234';
      let reviewCount = 0;
      const baseChecker = makeFakeChecker('claude-code');
      const checker: CheckerExecutor = {
        ...baseChecker,
        async review() {
          reviewCount += 1;
          if (reviewCount === 1) {
            return {
              outcome: 'COMPLETED',
              provider: 'claude-code',
              model: baseChecker.modelIdentity.model_id,
              billingMode: 'subscription',
              exitCode: 0,
              signal: null,
              inputTokens: 10,
              outputTokens: 10,
              costUsd: 0,
              durationMs: 10,
              stdoutPath: null,
              stderrPath: null,
              summary: 'Level 3 concerns found',
              result: {
                verdict: 'CONCERNS',
                scope_compliant: true,
                summary: 'Use explicit IsoUtcDatetimeSchema for since field',
                evidence: [],
                concerns: [
                  `since field must use IsoUtcDatetimeSchema (never leak ${secretLeakedInConcern})`,
                  'explicitly redact structured fields before returning',
                ],
              },
            };
          }
          return {
            outcome: 'COMPLETED',
            provider: 'claude-code',
            model: baseChecker.modelIdentity.model_id,
            billingMode: 'subscription',
            exitCode: 0,
            signal: null,
            inputTokens: 10,
            outputTokens: 10,
            costUsd: 0,
            durationMs: 10,
            stdoutPath: null,
            stderrPath: null,
            summary: 'Concerns addressed',
            result: {
              verdict: 'APPROVED',
              scope_compliant: true,
              summary: 'All concerns addressed cleanly',
              evidence: [],
              concerns: [],
            },
          };
        },
      };

      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: home,
        maker: makerWithCapture,
        makers: [makerWithCapture],
        checkerPool: { version: 1, checkers: [checker] },
      });

      // 1st run: Level 3 CONCERNS -> pauses in BLOCKED_ON_HUMAN with redacted last_gate_feedback
      await runner.runAll({ planId: lint.plan!.plan_id });
      const pausedRun = repo.getTaskRun(run.run_id)!;
      expect(pausedRun.state).toBe('BLOCKED_ON_HUMAN');
      expect(pausedRun.last_gate_feedback).toContain(
        'Checker (claude-code) CONCERNS on Level 3 task',
      );
      expect(pausedRun.last_gate_feedback).toContain('since field must use IsoUtcDatetimeSchema');
      expect(pausedRun.last_gate_feedback).toContain(
        'explicitly redact structured fields before returning',
      );
      expect(pausedRun.last_gate_feedback).not.toContain(secretLeakedInConcern);

      // Simulate Telegram/MCP resume (clears blocked_reason, preserves last_gate_feedback)
      repo.transitionTaskRun({
        runId: run.run_id,
        toState: 'RETRY_QUEUED',
        eventType: 'run.resume_requested',
        eventPayload: { requested_by: 'telegram' },
        updates: { blocked_reason: null, last_deny_cause: null },
      });

      // 2nd run: Maker receives the exact redacted Checker CONCERNS and Checker approves
      await runner.runAll({ planId: lint.plan!.plan_id });
      expect(observedFeedbacks[0]).toBeNull();
      expect(observedFeedbacks[1]).toContain('since field must use IsoUtcDatetimeSchema');
      expect(observedFeedbacks[1]).toContain(
        'explicitly redact structured fields before returning',
      );
      expect(observedFeedbacks[1]).not.toContain(secretLeakedInConcern);
      expect(repo.getTaskRun(run.run_id)?.state).toBe('APPROVED');
    } finally {
      handle.close();
    }
  });
});
