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
  type CheckerInvocationContext,
  type MakerExecutor,
} from '../src/index.js';

// F3.4 (consulta consultiva endurecida): HOLD de Nível 3 com CONCERNS técnico registra no máximo
// UMA consulta exógena read-only. Pré-check antes, custo medido depois, execução registrada,
// artefatos redigidos (SEC-008). A consulta NUNCA destrava: o run segue BLOCKED_ON_HUMAN.

const SECRET = 'ghp_1234567890abcdef1234567890abcdef1234';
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

function makeChecker(
  provider: 'codex' | 'claude-code',
  review: (ctx: CheckerInvocationContext) => Promise<unknown> | unknown,
  extra: Record<string, unknown> = {},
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
    review: async (ctx: CheckerInvocationContext) => (await review(ctx)) as never,
    ...extra,
  } as unknown as CheckerExecutor;
}

function completed(
  provider: 'codex' | 'claude-code',
  result: CheckerResult,
  costUsd: number,
  tokens = 10,
  extra: Record<string, unknown> = {},
) {
  return {
    outcome: 'COMPLETED' as const,
    provider,
    model: provider === 'codex' ? 'gpt-6.2-sol' : 'claude-sonnet-4-6',
    billingMode: 'subscription',
    exitCode: 0,
    signal: null,
    inputTokens: tokens,
    outputTokens: tokens,
    costUsd,
    durationMs: 10,
    stdoutPath: null,
    stderrPath: null,
    summary: result.summary,
    result,
    ...extra,
  };
}

interface Scenario {
  readonly category?: 'technical_implementation';
  readonly firstCostUsd?: number;
  readonly consultWritesSecret?: boolean;
}

async function runScenario(scenario: Scenario): Promise<{
  state: string;
  consultCalls: number;
  consultCtx?: CheckerInvocationContext;
  consultArtifactDir?: string;
  consultStdoutPath?: string;
  hold: { advisory_consult: Record<string, unknown>; auto_unlock: Record<string, unknown> };
  executions: Array<{ provider: string; status: string }>;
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

    const concerns = {
      verdict: 'CONCERNS',
      scope_compliant: true,
      summary: 'Dúvida de implementação sobre o valor',
      evidence: [],
      concerns: ['Escolher entre 2 e 3 para o valor'],
      ...(scenario.category !== undefined ? { ambiguity_category: scenario.category } : {}),
    } as CheckerResult;

    let consultCalls = 0;
    let consultCtx: CheckerInvocationContext | undefined;
    let consultStdoutPath: string | undefined;
    const primary = makeChecker('codex', () =>
      completed('codex', concerns, scenario.firstCostUsd ?? 0),
    );
    const consult = makeChecker(
      'claude-code',
      async (ctx) => {
        consultCalls += 1;
        consultCtx = ctx;
        // Simula o supervisor reportando o processo spawnado (como o adaptador real faz).
        await ctx.onSpawned({ pid: 4242, pgid: 4242, procStartTime: '2026-01-01T00:00:00.000Z' });
        let stdoutPath: string | null = null;
        if (scenario.consultWritesSecret === true) {
          consultStdoutPath = path.join(ctx.artifactDir, 'stdout.log');
          await fs.writeFile(consultStdoutPath, `token=${SECRET}\n`, 'utf8');
          stdoutPath = consultStdoutPath;
        }
        return completed(
          'claude-code',
          {
            verdict: 'APPROVED',
            scope_compliant: true,
            summary: `Consulta usou ${SECRET}`,
            evidence: [],
            concerns: [],
          } as CheckerResult,
          0.01,
          10,
          { stdoutPath },
        );
      },
      { supportsReadOnlyConsult: true },
    );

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
    const executions = handle.db
      .prepare('SELECT provider, status FROM executions WHERE run_id = ? ORDER BY rowid')
      .all(run.run_id) as Array<{ provider: string; status: string }>;
    return {
      state: repo.getTaskRun(run.run_id)!.state,
      consultCalls,
      ...(consultCtx !== undefined
        ? { consultCtx, consultArtifactDir: consultCtx.artifactDir }
        : {}),
      ...(consultStdoutPath !== undefined ? { consultStdoutPath } : {}),
      hold: {
        advisory_consult: (payload['advisory_consult'] ?? {}) as Record<string, unknown>,
        auto_unlock: (payload['auto_unlock'] ?? {}) as Record<string, unknown>,
      },
      executions,
    };
  } finally {
    handle.close();
  }
}

describe('F3.4 advisory exogenous consult on Level 3 HOLD (hardened)', () => {
  it('runs exactly one read-only consult (effort low, no tools) with measured cost and never unlocks', async () => {
    const result = await runScenario({ category: 'technical_implementation' });
    expect(result.state).toBe('BLOCKED_ON_HUMAN');
    expect(result.consultCalls).toBe(1);
    expect(result.consultCtx?.consultMode).toEqual({ effort: 'low' });
    expect(result.hold.advisory_consult).toMatchObject({
      status: 'DONE',
      provider: 'claude-code',
      verdict: 'APPROVED',
      withinCap: true,
    });
    expect(result.hold.advisory_consult['costUsd']).toBe(0.01);
    expect(result.hold.auto_unlock).toMatchObject({ action: 'CONSULT_TECHNICAL_ONCE' });
  });

  it('registers the consult process in the executions registry (start + finish, status EXITED)', async () => {
    const result = await runScenario({ category: 'technical_implementation' });
    expect(result.executions).toContainEqual({ provider: 'claude-code', status: 'EXITED' });
    expect(result.hold.advisory_consult['executionId']).toBeTruthy();
  });

  it('redacts consult artifacts on disk through @memorybox/redaction (SEC-008)', async () => {
    const result = await runScenario({
      category: 'technical_implementation',
      consultWritesSecret: true,
    });
    expect(result.consultStdoutPath).toBeDefined();
    const onDisk = await fs.readFile(result.consultStdoutPath!, 'utf8');
    expect(onDisk).not.toContain(SECRET);
    const record = await fs.readFile(
      path.join(result.consultArtifactDir!, 'advisory-consult.json'),
      'utf8',
    );
    expect(record).not.toContain(SECRET);
  });

  it('pre-check aborts before calling when the conservative estimate already passes the cap', async () => {
    const result = await runScenario({
      category: 'technical_implementation',
      firstCostUsd: 0.2,
    });
    expect(result.consultCalls).toBe(0);
    expect(result.hold.advisory_consult).toMatchObject({
      status: 'SKIPPED',
      reason: 'PRECHECK_COST_ABOVE_CAP',
    });
    expect(result.state).toBe('BLOCKED_ON_HUMAN');
  });

  it('fails closed without a category: no consult call, HOLD recorded as NOT_TECHNICAL', async () => {
    const result = await runScenario({});
    expect(result.state).toBe('BLOCKED_ON_HUMAN');
    expect(result.consultCalls).toBe(0);
    expect(result.hold.advisory_consult).toMatchObject({ status: 'SKIPPED' });
    expect(result.hold.auto_unlock).toMatchObject({
      action: 'HOLD_FOR_HUMAN',
      reason: 'NOT_TECHNICAL',
    });
  });
});
