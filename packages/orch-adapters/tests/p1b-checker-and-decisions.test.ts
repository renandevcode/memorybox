import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlanSpec, WorkerQuestion } from '@memorybox/contracts';
import { evaluateReviewDecision, lintPlanSpec } from '@memorybox/orch-core';
import { OrchestratorRepository, openOrchestratorDb } from '@memorybox/orch-persistence';
import {
  OrchestratorRunner,
  ProcessSupervisor,
  SandboxUnavailableError,
  resolveRefSha,
  runGit,
  type CounterexampleExecutor,
} from '@memorybox/orch-runtime';
import {
  AgyCheckerAdapter,
  DEFAULT_AGY_CHECKER_MODEL,
  parseAgyQuota,
  CodexCheckerAdapter,
  FakeAdapter,
  FakeCheckerAdapter,
  buildCodexCheckerArgv,
  buildCodexCheckerPrompt,
  extractWorkerQuestionFromText,
  parseCheckerResultFromText,
} from '../src/index.js';

async function initTempRepo(rootDir: string): Promise<{
  readonly repoPath: string;
  readonly baseSha: string;
}> {
  const repoPath = path.join(rootDir, 'repo');
  await fs.mkdir(path.join(repoPath, 'src'), { recursive: true });
  await fs.writeFile(path.join(repoPath, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
  await runGit(repoPath, ['init', '-b', 'main']);
  await runGit(repoPath, ['config', 'user.email', 'test@memorybox.local']);
  await runGit(repoPath, ['config', 'user.name', 'Test']);
  await runGit(repoPath, ['add', '-A']);
  await runGit(repoPath, ['commit', '-m', 'seed']);
  const baseSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
  return { repoPath, baseSha };
}

function makePlan(repoPath: string, baseSha: string, overrides?: Partial<PlanSpec>): PlanSpec {
  return {
    schema_version: 1,
    plan_id: 'plan-p1b-e2e',
    version: 1,
    repo_path: repoPath,
    base_ref: 'main',
    base_sha: baseSha,
    constraints: [
      {
        id: 'c-vitest',
        authority: 'policy',
        text: 'Always use Vitest and never use Jest.',
      },
    ],
    authorized_effects: [],
    tasks: [
      {
        id: 't1',
        title: 'Update app value',
        objective: 'Set exported value to 42',
        non_goals: ['Do not add external dependencies'],
        depends_on: [],
        touches_paths: ['src/**'],
        forbidden_paths: ['forbidden/**'],
        acceptance: [
          { cmd: 'grep', args: { path: 'src/app.ts', pattern: 'value = 42' }, required: true },
        ],
        authorized_effects: [],
        max_repair_attempts: 3,
        max_wall_minutes: 5,
        max_idle_minutes: 2,
        max_model_calls: 8,
      },
    ],
    ...overrides,
  };
}

describe('P1B Exogenous Checker (CodexCheckerAdapter / FakeCheckerAdapter), NEEDS_DECISION & Scheduler', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it.each(['quota', 'rejection', 'sandbox', 'deny-before-maker', 'deny-after-maker'] as const)(
    'uses only eligible Checkers and preserves the candidate through capacity changes (%s)',
    async (scenario) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-capacity-'));
      tempDirs.push(root);
      const { repoPath, baseSha } = await initTempRepo(root);
      const orchestratorHome = path.join(root, 'orch');
      const handle = openOrchestratorDb({ dbPath: path.join(orchestratorHome, 'state.sqlite') });
      try {
        const repo = new OrchestratorRepository(handle.db);
        const lint = lintPlanSpec(makePlan(repoPath, baseSha));
        const run = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks).runs[0]!;
        const maker = new FakeAdapter({
          provider: 'claude-code',
          handler: () => ({
            edits: [{ path: 'src/app.ts', content: 'export const value = 42;\n' }],
          }),
        });
        const makerCalls = vi.spyOn(maker, 'execute');
        const result = {
          verdict: 'APPROVED' as const,
          scope_compliant: true,
          summary: 'Looks correct',
          evidence: [],
          concerns: [],
        };
        const codex = new FakeCheckerAdapter({
          provider: 'codex',
          handler: () => {
            if (scenario === 'rejection')
              return {
                result: {
                  ...result,
                  verdict: 'REJECTED_WITH_EVIDENCE',
                  evidence: [{ file: 'src/app.ts', line: 1, violation: 'Test defect' }],
                },
              };
            if (scenario === 'sandbox') return { outcome: 'SANDBOX_VIOLATION' };
            return { outcome: 'QUOTA_EXHAUSTED' };
          },
        });
        const agy = new FakeCheckerAdapter({
          provider: 'agy',
          modelIdentity: new AgyCheckerAdapter().modelIdentity,
          handler: (_, call) =>
            scenario === 'deny-after-maker' && call === 1 ? { outcome: 'RATE_LIMIT' } : { result },
        });
        const sameProvider = new FakeCheckerAdapter({
          provider: 'claude-code',
          handler: () => ({ result }),
        });
        const alert = vi.fn();
        const makeRunner = () =>
          new OrchestratorRunner({
            repo,
            orchestratorHome,
            maker,
            onOperationalAlert: alert,
            checkerPool: { version: 1, checkers: [sameProvider, codex, agy] },
          });

        if (scenario === 'deny-before-maker') {
          for (const checker of [codex, agy]) {
            repo.recordProviderFailure({
              provider: `quota-pool:${checker.modelIdentity.quota_pool_id}`,
              errorKind: 'QUOTA_EXHAUSTED',
              cooldownMs: 60_000,
            });
          }
        }
        await makeRunner().runAll({ maxIterations: 1 });
        expect(sameProvider.recordedContexts).toHaveLength(0);

        if (scenario === 'sandbox' || scenario === 'rejection') {
          expect(repo.getTaskRun(run.run_id)?.state).toBe(
            scenario === 'sandbox' ? 'BLOCKED_ON_HUMAN' : 'RETRY_QUEUED',
          );
          expect(agy.recordedContexts).toHaveLength(0);
          expect(alert).toHaveBeenCalledTimes(scenario === 'sandbox' ? 1 : 0);
          return;
        }
        if (scenario.startsWith('deny-')) {
          expect(repo.getTaskRun(run.run_id)?.state).toBe('WAITING_CAPACITY');
          expect(repo.listDecisions()).toHaveLength(0);
          if (scenario === 'deny-before-maker') expect(makerCalls).toHaveBeenCalledTimes(0);
          repo.recordProviderSuccess(`quota-pool:${agy.modelIdentity.quota_pool_id}`);
          // Recreate the runner as on daemon boot. The waiting state and cooldown are durable.
          await makeRunner().runAll({ maxIterations: 1 });
        }
        expect(repo.getTaskRun(run.run_id)?.state).toBe('APPROVED');
        expect(makerCalls).toHaveBeenCalledTimes(1);
        const receipt = handle.db
          .prepare("SELECT * FROM attempt_receipts WHERE adapter = 'agy' AND outcome = 'APPROVED'")
          .get();
        expect(receipt).toMatchObject({
          model_provider: 'google',
          model_id: DEFAULT_AGY_CHECKER_MODEL,
          quota_pool_id: 'google:agy:gemini',
          role: 'checker',
          gate_first_pass: 1,
          repair_count: 0,
          tokens_in: 80,
          tokens_out: 40,
          wall_ms: expect.any(Number),
          capacity_wait_ms: expect.any(Number),
        });
        if (scenario === 'quota') expect(receipt).toMatchObject({ failover_count: 1 });
      } finally {
        handle.close();
      }
    },
  );

  it('reads Gemini quota windows and ignores exhaustion of unrelated agy models', () => {
    const reset = '2026-12-23T00:00:00Z';
    const quota = (remaining: number) =>
      JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                buckets: [
                  { id: 'gemini-weekly', remaining_fraction: 0.8, reset_time: reset },
                  { id: 'gemini-5h', remaining_fraction: remaining, reset_time: reset },
                  { id: '3p-weekly', remaining_fraction: 0, reset_time: reset },
                ],
              },
            ],
          },
        },
      });
    expect(parseAgyQuota(quota(0.5))).toEqual({ status: 'available' });
    expect(parseAgyQuota(quota(0))).toEqual({ status: 'exhausted', resetAt: Date.parse(reset) });
    expect(parseAgyQuota('{}')).toEqual({ status: 'unknown' });
  });

  it.each(['missing-proof', 'missing-envelope', 'denied', 'valid'] as const)(
    'validates agy exit-zero reviews in multiple layers (%s)',
    async (scenario) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-agy-result-'));
      tempDirs.push(root);
      const { repoPath, baseSha } = await initTempRepo(root);
      const plan = makePlan(repoPath, baseSha);
      const supervisor = new ProcessSupervisor();
      vi.spyOn(supervisor, 'run').mockImplementation(async (spec) => {
        const patch = spec.argv[spec.argv.indexOf('/tmp/memorybox-review.patch') - 1]!;
        const patchText = await fs.readFile(patch, 'utf8');
        const proof = patchText.match(/Diff read token: ([a-f0-9]+)$/m)?.[1];
        expect(proof).toBeDefined();
        expect(spec.argv).toContain('--ro-bind');
        expect(spec.argv).toContain('--tmpfs');
        expect(spec.argv).toContain('MEMORYBOX_ROLE');
        expect(spec.argv).toContain('--no-server');
        expect(spec.argv).toContain('--json-schema');
        expect(spec.argv).toContain('--print-timeout');
        expect(spec.argv[spec.argv.indexOf('--model') + 1]).toBe(DEFAULT_AGY_CHECKER_MODEL);
        expect(spec.argv[spec.argv.indexOf('--mode') + 1]).toBe('plan');
        expect(spec.argv.join(' ')).not.toContain(proof);
        const response = JSON.stringify({
          diff_read_token: scenario === 'missing-proof' ? 'wrong' : proof,
          model_id: DEFAULT_AGY_CHECKER_MODEL,
          verdict: 'APPROVED',
          scope_compliant: true,
          summary: 'Looks correct',
          evidence: [],
          concerns: [],
        });
        return {
          exitReason: 'EXITED',
          exitCode: 0,
          signal: null,
          pid: null,
          pgid: null,
          procStartTime: null,
          durationMs: 10,
          suspendDetected: false,
          stdoutRedacted: '',
          stderrRedacted: '',
          stdoutPath: null,
          stderrPath: null,
          stdout:
            scenario === 'missing-envelope'
              ? response
              : JSON.stringify({
                  status: 'SUCCESS',
                  conversation_id: 'c',
                  num_turns: 1,
                  duration_seconds: 0.01,
                  usage: { input_tokens: 10, output_tokens: 1 },
                  response,
                }),
          stderr: scenario === 'denied' ? 'permission denied' : '',
        };
      });
      const credentialDir = path.join(root, '.gemini', 'antigravity-cli');
      await fs.mkdir(credentialDir, { recursive: true });
      await fs.writeFile(path.join(credentialDir, 'antigravity-oauth-token'), 'fixture only', {
        mode: 0o600,
      });
      const reply = await new AgyCheckerAdapter({
        homeDir: root,
        probeBwrap: () => ({ available: true, reason: null }),
      }).review({
        plan,
        task: plan.tasks[0]!,
        runId: 'r',
        attemptId: 'a',
        baseSha,
        worktreePath: repoPath,
        artifactDir: path.join(root, 'art'),
        emptyRoDir: path.join(root, 'empty'),
        changes: [{ path: 'src/app.ts', status: 'modified' }],
        diffRedacted: '+export const value = 42;',
        gateRuns: [],
        wallTimeoutMs: 30_000,
        idleTimeoutMs: 30_000,
        supervisor,
        onSpawned: () => undefined,
      });
      expect(reply.outcome).toBe(scenario === 'valid' ? 'COMPLETED' : 'INCOMPLETE_REVIEW');
      if (scenario === 'denied') expect(reply.operationalAlert).toBe(true);
    },
  );

  it('CodexCheckerAdapter enforces fail-closed bwrap RO sandbox, validated flags, zero Maker prose, and parses CheckerResult', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-codex-sbx-'));
    tempDirs.push(dir);
    const worktreePath = path.join(dir, 'wt');
    const emptyRoDir = path.join(dir, 'empty');
    await fs.mkdir(worktreePath, { recursive: true });

    const plan = makePlan(dir, 'a'.repeat(40));
    const ctx = {
      plan,
      task: plan.tasks[0]!,
      runId: 'run_1',
      attemptId: 'att_1',
      worktreePath,
      artifactDir: path.join(dir, 'art'),
      emptyRoDir,
      baseSha: plan.base_sha,
      changes: [{ path: 'src/app.ts', status: 'modified' as const }],
      diffRedacted: '--- a/src/app.ts\n+++ b/src/app.ts\n+export const value = 42;\n',
      gateRuns: [
        {
          gateId: 'grep',
          required: true,
          status: 'passed' as const,
          exitCode: 0,
          durationMs: 5,
          failureFingerprint: null,
          outputRedacted: 'grep OK',
        },
      ],
      wallTimeoutMs: 60_000,
      idleTimeoutMs: 30_000,
      supervisor: new ProcessSupervisor(),
      onSpawned: () => undefined,
    };

    // Fail-closed when bwrap unavailable
    const failClosed = new CodexCheckerAdapter({
      probeBwrap: () => ({ available: false, reason: 'no userns' }),
    });
    expect(() => failClosed.buildSandboxedCommand(ctx, worktreePath)).toThrow(
      SandboxUnavailableError,
    );

    // Validated flags & read-only worktree mount (--ro-bind)
    const adapter = new CodexCheckerAdapter({
      probeBwrap: () => ({ available: true, reason: null }),
    });
    const spec = adapter.buildSandboxedCommand(ctx, worktreePath);
    expect(spec.executable).toBe('bwrap');
    expect(spec.argv.join(' ')).toContain(`--ro-bind ${worktreePath} /tmp/memorybox-review`);

    const codexArgv = buildCodexCheckerArgv(worktreePath, 'PROMPT');
    expect(codexArgv).toEqual([
      'exec',
      '--ignore-user-config',
      '--ignore-rules',
      '--ephemeral',
      '-s',
      'read-only',
      '--skip-git-repo-check',
      '--json',
      '-c',
      'approval_policy="never"',
      '-c',
      'model_provider="openai"',
      '-c',
      'cli_auth_credentials_store="file"',
      '-C',
      worktreePath,
      'PROMPT',
    ]);

    const prompt = buildCodexCheckerPrompt(ctx);
    expect(prompt).toContain('Update app value');
    expect(prompt).toContain('Real Git Diff');
    expect(prompt).toContain('Deterministic Gate Runs');

    // Parse valid & invalid CheckerResult
    const ok = parseCheckerResultFromText(
      '```json\n{"verdict":"APPROVED","scope_compliant":true,"summary":"Clean diff"}\n```',
    );
    expect(ok.ok).toBe(true);

    const bad = parseCheckerResultFromText(
      '{"verdict":"REJECTED_WITH_EVIDENCE","scope_compliant":true,"summary":"Missing evidence","evidence":[]}',
    );
    expect(bad.ok).toBe(false);

    expect(
      parseCheckerResultFromText(
        '{"verdict":"REJECTED_WITH_EVIDENCE","scope_compliant":true,"summary":"Invalid input","evidence":[{"file":"src/app.ts","line":1,"violation":"Missing validation"}],"unavailable_reason":""}',
      ).ok,
    ).toBe(true);
    expect(
      parseCheckerResultFromText(
        '{"verdict":"UNAVAILABLE","scope_compliant":true,"summary":"Unavailable","unavailable_reason":""}',
      ).ok,
    ).toBe(false);

    // Parse Maker NEEDS_DECISION structured output
    const q = extractWorkerQuestionFromText(
      '```json\n{"status":"NEEDS_DECISION","question":{"question_id":"q1","execution_id":"ignored","category":"implementation","question":"Vitest or Jest?","options":[{"id":"vitest","label":"Vitest"},{"id":"jest","label":"Jest"}],"affected_paths":["src/app.ts"],"evidence_refs":[]}}\n```',
      'exec_actual',
    );
    expect(q?.question_id).toBe('q1');
    expect(q?.execution_id).toBe('exec_actual');
  });

  it('enforces SEC-006 (blocks when checker.provider === maker.provider) and covers all 4 Checker verdicts + counterexample execution', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-p1b-verdicts-'));
    tempDirs.push(root);
    const { repoPath, baseSha } = await initTempRepo(root);
    const orchHome = path.join(root, 'orch-home');
    const handle = openOrchestratorDb({ dbPath: path.join(orchHome, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);

      // 1. SEC-006 violation: Maker & Checker share provider "claude-code" -> BLOCKED_ON_HUMAN before REVIEWING
      const planSec = makePlan(repoPath, baseSha, { plan_id: 'plan-sec006' });
      const lintSec = lintPlanSpec(planSec);
      const runSec = repo.importPlan(lintSec.plan!, lintSec.spec_hash!, lintSec.task_risks)
        .runs[0]!;
      let checkerCalledOnViolation = false;
      await new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: new FakeAdapter({
          provider: 'claude-code',
          handler: () => ({
            edits: [{ path: 'src/app.ts', content: 'export const value = 42;\n' }],
            summary: 'SECRET_MAKER_SELF_JUSTIFICATION',
          }),
        }),
        checker: new FakeCheckerAdapter({
          provider: 'claude-code',
          handler: () => {
            checkerCalledOnViolation = true;
            return {
              result: {
                verdict: 'APPROVED',
                scope_compliant: true,
                summary: 'Should never run',
                evidence: [],
                concerns: [],
              },
            };
          },
        }),
      }).runAll({ planId: 'plan-sec006' });
      expect(checkerCalledOnViolation).toBe(false);
      expect(repo.getTaskRun(runSec.run_id)?.state).toBe('BLOCKED_ON_HUMAN');
      expect(repo.getTaskRun(runSec.run_id)?.blocked_reason).toContain('SEC-006');
      expect(await resolveRefSha(repoPath, runSec.target_ref)).toBeNull();

      // 2. REJECTED_WITH_EVIDENCE (with counterexample confirmed) -> RETRY_QUEUED (repair_attempts_used=1) -> APPROVED
      const planRej = makePlan(repoPath, baseSha, { plan_id: 'plan-rej-then-ok' });
      const lintRej = lintPlanSpec(planRej);
      const runRej = repo.importPlan(lintRej.plan!, lintRej.spec_hash!, lintRej.task_risks)
        .runs[0]!;

      let counterexampleCalls = 0;
      const fakeCeExecutor: CounterexampleExecutor = {
        execute: async (ceInput) => {
          counterexampleCalls += 1;
          return {
            command: ceInput.commandOrTest,
            status: 'confirmed',
            exitCode: 1,
            outputRedacted: 'Counterexample failed as predicted',
          };
        },
      };

      const checkerForRej = new FakeCheckerAdapter({
        provider: 'codex',
        handler: (_ctx, callIndex) => {
          if (callIndex === 1) {
            return {
              result: {
                verdict: 'REJECTED_WITH_EVIDENCE',
                scope_compliant: true,
                summary: 'Missing strict export type',
                evidence: [
                  {
                    file: 'src/app.ts',
                    line: 1,
                    command_or_test: 'node --test tests/repro.test.mjs',
                    violation: 'Export lacks explicit number annotation',
                  },
                ],
                concerns: [],
              },
            };
          }
          return {
            result: {
              verdict: 'APPROVED',
              scope_compliant: true,
              summary: 'Fixed cleanly',
              evidence: [],
              concerns: [],
            },
          };
        },
      });

      await new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        counterexampleExecutor: fakeCeExecutor,
        maker: new FakeAdapter({
          provider: 'claude-code',
          handler: (ctx) => ({
            edits: [
              {
                path: 'src/app.ts',
                content:
                  ctx.attemptNumber === 1
                    ? 'export const value = 42;\n'
                    : '// checker-fix\nexport const value = 42;\n',
              },
            ],
            summary: 'DO_NOT_LEAK_MAKER_PROSE_TO_CHECKER',
          }),
        }),
        checker: checkerForRej,
      }).runAll({ planId: 'plan-rej-then-ok' });

      const finalRej = repo.getTaskRun(runRej.run_id)!;
      expect(finalRej.state).toBe('APPROVED');
      expect(finalRej.repair_attempts_used).toBe(1);
      expect(counterexampleCalls).toBe(1);
      expect(repo.listReviews(runRej.run_id)).toHaveLength(2);
      // Verify Maker self-justification prose was NEVER passed into Checker context
      for (const recCtx of checkerForRej.recordedContexts) {
        expect(JSON.stringify(recCtx)).not.toContain('DO_NOT_LEAK_MAKER_PROSE_TO_CHECKER');
      }

      // 3. CONCERNS on risk 1 -> integrates & records concerns; CONCERNS on critical risk (level 3) -> holds in BLOCKED_ON_HUMAN (0 repair)
      const planConcLow = makePlan(repoPath, baseSha, { plan_id: 'plan-concerns-low' });
      const lintCL = lintPlanSpec(planConcLow);
      const runCL = repo.importPlan(lintCL.plan!, lintCL.spec_hash!, lintCL.task_risks).runs[0]!;
      await new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: new FakeAdapter({
          provider: 'claude-code',
          handler: () => ({
            edits: [{ path: 'src/app.ts', content: 'export const value = 42;\n' }],
          }),
        }),
        checker: new FakeCheckerAdapter({
          provider: 'codex',
          handler: () => ({
            result: {
              verdict: 'CONCERNS',
              scope_compliant: true,
              summary: 'Minor concern for digest',
              evidence: [],
              concerns: ['Consider adding JSDoc'],
            },
          }),
        }),
      }).runAll({ planId: 'plan-concerns-low' });
      expect(repo.getTaskRun(runCL.run_id)?.state).toBe('APPROVED');
      expect(repo.listReviews(runCL.run_id)[0]?.concerns_json).toContain('Consider adding JSDoc');

      const planConcCrit = makePlan(repoPath, baseSha, {
        plan_id: 'plan-concerns-crit',
        tasks: [
          {
            ...makePlan(repoPath, baseSha).tasks[0]!,
            risk_override: 3,
          },
        ],
      });
      const lintCC = lintPlanSpec(planConcCrit);
      const runCC = repo.importPlan(lintCC.plan!, lintCC.spec_hash!, lintCC.task_risks).runs[0]!;
      await new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: new FakeAdapter({
          provider: 'claude-code',
          handler: () => ({
            edits: [{ path: 'src/app.ts', content: 'export const value = 42;\n' }],
          }),
        }),
        checker: new FakeCheckerAdapter({
          provider: 'codex',
          handler: () => ({
            result: {
              verdict: 'CONCERNS',
              scope_compliant: true,
              summary: 'Needs human eye on critical task',
              evidence: [],
              concerns: ['Critical risk nuance'],
            },
          }),
        }),
      }).runAll({ planId: 'plan-concerns-crit' });
      expect(repo.getTaskRun(runCC.run_id)?.state).toBe('BLOCKED_ON_HUMAN');
      expect(repo.getTaskRun(runCC.run_id)?.repair_attempts_used).toBe(0);
      expect(await resolveRefSha(repoPath, runCC.target_ref)).toBeNull();

      // 4. UNAVAILABLE -> holds in BLOCKED_ON_HUMAN without consuming repair_budget
      const planUnavail = makePlan(repoPath, baseSha, { plan_id: 'plan-unavail' });
      const lintU = lintPlanSpec(planUnavail);
      const runU = repo.importPlan(lintU.plan!, lintU.spec_hash!, lintU.task_risks).runs[0]!;
      await new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: new FakeAdapter({
          provider: 'claude-code',
          handler: () => ({
            edits: [{ path: 'src/app.ts', content: 'export const value = 42;\n' }],
          }),
        }),
        checker: new FakeCheckerAdapter({
          provider: 'codex',
          handler: () => ({
            result: {
              verdict: 'UNAVAILABLE',
              scope_compliant: true,
              summary: 'Codex backend unreachable',
              evidence: [],
              concerns: [],
              unavailable_reason: 'HTTP 503',
            },
          }),
        }),
      }).runAll({ planId: 'plan-unavail' });
      expect(repo.getTaskRun(runU.run_id)?.state).toBe('BLOCKED_ON_HUMAN');
      expect(repo.getTaskRun(runU.run_id)?.repair_attempts_used).toBe(0);

      // 5. Explicit unit guarantee: Checker attempting APPROVED with red gate is rejected
      const redGateApproval = evaluateReviewDecision({
        gatesPassed: false,
        scopeCompliant: true,
        taskEffectiveRiskLevel: 1,
        checkerResult: {
          verdict: 'APPROVED',
          scope_compliant: true,
          summary: 'Trying to sneak past red gate',
          evidence: [],
          concerns: [],
        },
      });
      expect(redGateApproval.action).toBe('REJECT_INVALID_APPROVAL');
    } finally {
      handle.close();
    }
  }, 15_000);

  it('persists model identity and excludes an earlier author across repair attempts', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-author-history-'));
    tempDirs.push(root);
    const { repoPath, baseSha } = await initTempRepo(root);
    const orchestratorHome = path.join(root, 'orch-home');
    const handle = openOrchestratorDb({ orchestratorHome });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const lint = lintPlanSpec(makePlan(repoPath, baseSha));
      const [run] = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks).runs;
      const firstIdentity = {
        adapter: 'agy' as const,
        model_provider: 'openai',
        model_id: 'gpt-fixture',
        quota_pool_id: 'openai:fixture',
        identity_verified: true,
      };
      await new OrchestratorRunner({
        repo,
        orchestratorHome,
        maker: new FakeAdapter({
          provider: 'agy',
          modelIdentity: firstIdentity,
          handler: () => ({
            edits: [{ path: 'src/app.ts', content: 'export const value = 17;\n' }],
          }),
        }),
      }).runAll({ maxIterations: 1 });
      expect(repo.getTaskRun(run!.run_id)?.state).toBe('RETRY_QUEUED');
      expect(repo.listExecutions(run!.run_id)[0]).toMatchObject({
        ...firstIdentity,
        identity_verified: 1,
        contributed_diff: 1,
      });

      const checker = new FakeCheckerAdapter({
        modelIdentity: { ...firstIdentity, adapter: 'codex' },
        handler: () => {
          throw new Error('Checker shares the first Maker model provider');
        },
      });
      await new OrchestratorRunner({
        repo,
        orchestratorHome,
        maker: new FakeAdapter({
          provider: 'claude-code',
          modelIdentity: {
            adapter: 'claude',
            model_provider: 'anthropic',
            model_id: 'claude-fixture',
            quota_pool_id: 'anthropic:fixture',
            identity_verified: true,
          },
          handler: () => ({
            edits: [{ path: 'src/app.ts', content: 'export const value = 42;\n' }],
          }),
        }),
        checker,
      }).runAll();
      expect(repo.listDiffAuthors(run!.run_id)).toEqual(['anthropic', 'openai']);
      expect(repo.getTaskRun(run!.run_id)).toMatchObject({
        state: 'BLOCKED_ON_HUMAN',
        blocked_reason: expect.stringContaining('SEC-006'),
      });
      expect(checker.recordedContexts).toHaveLength(0);
    } finally {
      handle.close();
    }
  });

  it('handles NEEDS_DECISION -> Deterministic Resolver (0 repair_budget) and non-idle scheduler skipping BLOCKED_ON_HUMAN to independent tasks', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-p1b-dec-sched-'));
    tempDirs.push(root);
    const { repoPath, baseSha } = await initTempRepo(root);
    const orchHome = path.join(root, 'orch-home');
    const handle = openOrchestratorDb({ dbPath: path.join(orchHome, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const baseTask = makePlan(repoPath, baseSha).tasks[0]!;
      const multiPlan = makePlan(repoPath, baseSha, {
        plan_id: 'plan-sched-p1b',
        tasks: [
          {
            ...baseTask,
            id: 't-resolved-stage-a',
            title: 'Auto-resolved Level 1 question',
          },
          {
            ...baseTask,
            id: 't-blocked-level-3',
            title: 'Blocked on Level 3 product question',
          },
          {
            ...baseTask,
            id: 't-depends-on-blocked',
            title: 'Depends on blocked task',
            depends_on: ['t-blocked-level-3'],
          },
          {
            ...baseTask,
            id: 't-independent-ready',
            title: 'Independent ready task',
            depends_on: [],
            acceptance: [
              { cmd: 'file_exists', args: { path: 'src/independent.ts' }, required: true },
            ],
          },
        ],
      });

      const lint = lintPlanSpec(multiPlan);
      expect(lint.valid).toBe(true);
      repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks);

      let seenDecisionFeedback: string | null = null;
      const openedDecisions: string[] = [];

      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: new FakeAdapter({
          provider: 'claude-code',
          handler: (ctx) => {
            if (ctx.task.id === 't-resolved-stage-a') {
              if (ctx.attemptNumber === 1) {
                const q: WorkerQuestion = {
                  question_id: 'q-stage-a',
                  execution_id: 'placeholder',
                  category: 'implementation',
                  question: 'Which test runner should we use?',
                  options: [
                    { id: 'vitest', label: 'Vitest' },
                    { id: 'jest', label: 'Jest' },
                  ],
                  affected_paths: ['src/app.ts'],
                  evidence_refs: [],
                };
                return { workerQuestion: q };
              }
              seenDecisionFeedback = ctx.previousDecisionFeedback;
              return {
                edits: [{ path: 'src/app.ts', content: 'export const value = 42;\n' }],
              };
            }

            if (ctx.task.id === 't-blocked-level-3') {
              const q: WorkerQuestion = {
                question_id: 'q-level-3',
                execution_id: 'placeholder',
                category: 'product',
                question: 'Should checkout charge users upfront or monthly?',
                options: [
                  { id: 'upfront', label: 'Charge upfront' },
                  { id: 'monthly', label: 'Charge monthly' },
                ],
                affected_paths: ['src/app.ts'],
                evidence_refs: [],
              };
              return { workerQuestion: q };
            }

            return {
              edits: [{ path: 'src/independent.ts', content: 'export const ok = true;\n' }],
            };
          },
        }),
        checker: new FakeCheckerAdapter({
          provider: 'codex',
          handler: () => ({
            result: {
              verdict: 'APPROVED',
              scope_compliant: true,
              summary: 'Verified',
              evidence: [],
              concerns: [],
            },
          }),
        }),
        hooks: {
          onDecisionOpened: (dec) => {
            openedDecisions.push(dec.decision_id);
          },
        },
      });

      const summary = await runner.runAll({ planId: 'plan-sched-p1b' });
      const byTask = new Map(summary.finalRuns.map((r) => [r.task_id, r]));

      // 1. Stage A auto-resolved question -> APPROVED with ZERO repair_budget consumed & answer injected into attempt 2!
      expect(byTask.get('t-resolved-stage-a')?.state).toBe('APPROVED');
      expect(byTask.get('t-resolved-stage-a')?.repair_attempts_used).toBe(0);
      expect(seenDecisionFeedback).toContain('Vitest');

      // 2. Level 3 product question -> BLOCKED_ON_HUMAN with ApprovalChallenge opened
      expect(byTask.get('t-blocked-level-3')?.state).toBe('BLOCKED_ON_HUMAN');
      expect(byTask.get('t-blocked-level-3')?.repair_attempts_used).toBe(0);
      expect(openedDecisions).toHaveLength(1);

      // 3. Task depending on blocked task stays QUEUED
      expect(byTask.get('t-depends-on-blocked')?.state).toBe('QUEUED');

      // 4. Independent task ran without idling and reached APPROVED!
      expect(byTask.get('t-independent-ready')?.state).toBe('APPROVED');
    } finally {
      handle.close();
    }
  });
});
