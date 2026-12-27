import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CheckerResult, PlanSpec } from '@memorybox/contracts';
import { lintPlanSpec } from '@memorybox/orch-core';
import { OrchestratorRepository, openOrchestratorDb } from '@memorybox/orch-persistence';
import {
  OrchestratorRunner,
  runGit,
  type CheckerExecutor,
  type MakerExecutor,
} from '../src/index.js';

// F3.4 (consulta consultiva): HOLD de Nível 3 com CONCERNS técnico registra UMA consulta exógena
// read-only com custo medido. A consulta NUNCA destrava: o run segue BLOCKED_ON_HUMAN.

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

function level3Plan(repoPath: string, baseSha: string): PlanSpec {
  return {
    schema_version: 1,
    plan_id: 'plan-advisory-l3',
    version: 1,
    repo_path: repoPath,
    base_ref: 'main',
    base_sha: baseSha,
    constraints: [],
    authorized_effects: ['modify_protected_test'],
    tasks: [
      {
        id: 't1',
        title: 'Update app value',
        objective: 'Change value',
        non_goals: [],
        depends_on: [],
        touches_paths: ['src/app.ts'],
        forbidden_paths: [],
        acceptance: [{ cmd: 'file_exists', args: { path: 'src/app.ts' }, required: true }],
        authorized_effects: ['modify_protected_test'],
        max_repair_attempts: 1,
        max_wall_minutes: 5,
        max_idle_minutes: 2,
        max_model_calls: 4,
      },
    ],
  } as unknown as PlanSpec;
}

function maker(): MakerExecutor {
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
        path.join(ctx.worktreePath, 'src', 'app.ts'),
        'export const value = 2;\n',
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

function checker(
  provider: 'codex' | 'claude-code',
  review: () => ReturnType<CheckerExecutor['review']> extends Promise<infer R> ? R : never,
): CheckerExecutor {
  const modelProvider = provider === 'codex' ? 'openai' : 'anthropic';
  const modelId = provider === 'codex' ? 'gpt-6.2-sol' : 'claude-sonnet-4-6';
  return {
    name: `${provider}-checker`,
    provider,
    billingMode: 'subscription',
    modelIdentity: {
      adapter: provider === 'codex' ? 'codex' : 'claude',
      model_provider: modelProvider,
      model_id: modelId,
      quota_pool_id: `${modelProvider}:checker-pool`,
      identity_verified: true,
    },
    async inspectQuota() {
      return { status: 'available' };
    },
    review: async () => review(),
  } as unknown as CheckerExecutor;
}

function completed(provider: 'codex' | 'claude-code', result: CheckerResult, costUsd: number) {
  return {
    outcome: 'COMPLETED' as const,
    provider,
    model: provider === 'codex' ? 'gpt-6.2-sol' : 'claude-sonnet-4-6',
    billingMode: 'subscription',
    exitCode: 0,
    signal: null,
    inputTokens: 10,
    outputTokens: 10,
    costUsd,
    durationMs: 10,
    stdoutPath: null,
    stderrPath: null,
    summary: result.summary,
    result,
  };
}

async function runScenario(category: 'technical_implementation' | undefined): Promise<{
  state: string;
  consultCalls: number;
  hold: { advisory_consult: Record<string, unknown>; auto_unlock: Record<string, unknown> };
}> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-advisory-l3-'));
  tempDirs.push(dir);
  const home = path.join(dir, 'home');
  await fs.mkdir(home, { recursive: true });
  const { repoPath, baseSha } = await initTempRepo(dir);
  const lint = lintPlanSpec(level3Plan(repoPath, baseSha));
  expect(lint.valid).toBe(true);
  expect(lint.task_risks[0]?.effective_risk_level).toBe(3);

  const handle = openOrchestratorDb({ dbPath: path.join(home, 'state.sqlite') });
  try {
    const repo = new OrchestratorRepository(handle.db);
    const imported = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks);
    const run = imported.runs[0]!;

    const concerns: CheckerResult = {
      verdict: 'CONCERNS',
      scope_compliant: true,
      summary: 'Dúvida de implementação sobre o valor',
      evidence: [],
      concerns: ['Escolher entre 2 e 3 para o valor'],
      ...(category !== undefined ? { ambiguity_category: category } : {}),
    } as CheckerResult;

    let consultCalls = 0;
    const primary = checker('codex', () => completed('codex', concerns, 0));
    const consult = checker('claude-code', () => {
      consultCalls += 1;
      return completed(
        'claude-code',
        {
          verdict: 'APPROVED',
          scope_compliant: true,
          summary: 'Consulta: 2 é coerente',
          evidence: [],
          concerns: [],
        } as CheckerResult,
        0.01,
      );
    });

    const runner = new OrchestratorRunner({
      repo,
      orchestratorHome: home,
      maker: maker(),
      makers: [maker()],
      checkerPool: { version: 1, checkers: [primary, consult] },
    });
    await runner.runAll({ planId: lint.plan!.plan_id });

    const holdRow = handle.db
      .prepare(
        "SELECT payload_json FROM events WHERE event_type = 'checker.concerns_critical_hold' ORDER BY stream_seq DESC LIMIT 1",
      )
      .get() as { payload_json: string } | undefined;
    const payload = holdRow ? (JSON.parse(holdRow.payload_json) as Record<string, unknown>) : {};
    return {
      state: repo.getTaskRun(run.run_id)!.state,
      consultCalls,
      hold: {
        advisory_consult: (payload['advisory_consult'] ?? {}) as Record<string, unknown>,
        auto_unlock: (payload['auto_unlock'] ?? {}) as Record<string, unknown>,
      },
    };
  } finally {
    handle.close();
  }
}

describe('F3.4 advisory exogenous consult on Level 3 HOLD', () => {
  it('runs exactly one read-only consult with measured cost and never unlocks the run', async () => {
    const result = await runScenario('technical_implementation');
    expect(result.state).toBe('BLOCKED_ON_HUMAN');
    expect(result.consultCalls).toBe(1);
    expect(result.hold.advisory_consult).toMatchObject({
      status: 'DONE',
      provider: 'claude-code',
      verdict: 'APPROVED',
      withinCap: true,
    });
    expect(result.hold.advisory_consult['costUsd']).toBe(0.01);
    expect(result.hold.auto_unlock).toMatchObject({ action: 'CONSULT_TECHNICAL_ONCE' });
  });

  it('fails closed without a category: no consult call, HOLD recorded as NOT_TECHNICAL', async () => {
    const result = await runScenario(undefined);
    expect(result.state).toBe('BLOCKED_ON_HUMAN');
    expect(result.consultCalls).toBe(0);
    expect(result.hold.advisory_consult).toMatchObject({ status: 'SKIPPED' });
    expect(result.hold.auto_unlock).toMatchObject({
      action: 'HOLD_FOR_HUMAN',
      reason: 'NOT_TECHNICAL',
    });
  });
});
