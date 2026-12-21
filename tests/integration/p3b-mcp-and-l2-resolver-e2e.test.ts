import { mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { PlanSpec, WorkerQuestion } from '../../packages/contracts/src/index.js';
import {
  FakeAdapter,
  FakeCheckerAdapter,
  FakeShadowArchitect,
  type FakeShadowPlan,
} from '../../packages/orch-adapters/src/index.js';
import { buildPlanDraft, generateUlid } from '../../packages/orch-core/src/index.js';
import { connectPlanner } from '../../packages/orch-mcp/tests/client.js';
import {
  OrchestratorRepository,
  openOrchestratorDb,
} from '../../packages/orch-persistence/src/index.js';
import {
  PlanSubmissionService,
  OrchestratorRunner,
  runGit,
  evaluateRepositoryLevel2Gate,
  runConditionalLevel2Resolution,
  type PlanStatusReport,
} from '../../packages/orch-runtime/src/index.js';
import {
  TelegramHitlBot,
  type TelegramUpdate,
  type SendMessageParams,
} from '../../packages/orch-telegram/src/index.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const question: WorkerQuestion = {
  question_id: 'where',
  execution_id: 'exec',
  category: 'architecture',
  question: 'Which queue implementation?',
  options: [
    { id: 'a', label: 'Local list' },
    { id: 'b', label: 'Ring buffer' },
  ],
  affected_paths: ['queue.ts'],
  evidence_refs: [],
};
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'p3b-e2e-'));
  const home = join(dir, 'home');
  await runGit(dir, ['init', '-b', 'main']);
  await runGit(dir, ['config', 'user.name', 'Tester']);
  await runGit(dir, ['config', 'user.email', 'test@example.test']);
  writeFileSync(join(dir, 'queue.ts'), 'export const queue = [];\n');
  symlinkSync('/etc/hosts', join(dir, 'outside'));
  await runGit(dir, ['add', 'queue.ts', 'outside']);
  await runGit(dir, ['commit', '-m', 'seed']);
  const handle = openOrchestratorDb({ dbPath: join(home, 'state.sqlite') });
  cleanups.push(() => {
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const repo = new OrchestratorRepository(handle.db);
  const draftInput = {
    repo_path: dir,
    work_item_id: generateUlid(),
    tasks: [
      {
        id: 'queue',
        title: 'Queue',
        objective: 'Implement the queue',
        touches_paths: ['queue.ts'],
        acceptance: [{ cmd: 'file_exists', args: { path: 'queue.ts' }, required: true }],
      },
    ],
  };
  return { dir, home, repo, draftInput };
}

it('MCP → allowlisted Telegram card → queued run → Git integration and status, with hash binding and idempotent resubmission', async () => {
  const { repo, home, draftInput, dir } = await setup();
  const { client, call } = await connectPlanner(new PlanSubmissionService({ repo }));
  try {
    const { draft: plan } = await call<{ draft: PlanSpec }>('plan_draft', draftInput);
    const validated = await call<{ valid: boolean; spec_hash: string }>('plan_validate', { plan });
    expect(validated.valid).toBe(true);
    const submitted = await call<{ challenge: { challenge_id: string } }>('plan_submit', { plan });
    expect(submitted).toMatchObject({
      auto_approved: false,
      status: 'AWAITING_OUT_OF_BAND_APPROVAL',
      challenge: { content_hash: validated.spec_hash, required_channel: 'telegram' },
    });
    const { challenge_id } = submitted.challenge;
    expect(repo.listPlans()).toHaveLength(0);
    expect(repo.listTaskRuns()).toHaveLength(0);
    const cards: SendMessageParams[] = [];
    const updates: TelegramUpdate[] = [];
    const bot = new TelegramHitlBot({
      repo,
      allowedUserId: 42,
      allowedPrivateChatId: 42,
      api: {
        sendMessage: async (params) => {
          cards.push(params);
          return { date: 1, message_id: 123, chat: { id: 42, type: 'private' } };
        },
        getUpdates: async () => updates.splice(0),
        editMessageReplyMarkup: async () => {},
        editMessageText: async () => {},
        answerCallbackQuery: async () => {},
      },
    });
    await bot.sendPendingPlanApprovalCards();
    const data = cards[0]!.reply_markup!.inline_keyboard[0]![0]!.callback_data;
    for (const [id, chat, message] of [
      [1, 43, 123],
      [2, 42, 124],
      [3, 42, 123],
    ] as const) {
      updates.push({
        update_id: id,
        callback_query: {
          id: String(id),
          data,
          from: { id: 42 },
          message: { date: 1, message_id: message, chat: { id: chat, type: 'private' } },
        },
      });
      await bot.pollOnce();
      expect(repo.listTaskRuns()).toHaveLength(id === 3 ? 1 : 0);
    }
    const status = () => call<PlanStatusReport>('plan_status', { challenge_id });
    expect(await status()).toMatchObject({
      plan: { status: 'APPROVED' },
      runs: [{ state: 'QUEUED' }],
    });
    expect(
      await call('plan_submit', { plan: { ...plan, version: 2 }, challenge_id }),
    ).toMatchObject({ code: 'SPEC_HASH_MISMATCH' });
    expect(await call('plan_submit', { plan, challenge_id })).toMatchObject({
      status: 'APPROVED',
      already_imported: true,
    });
    const runner = new OrchestratorRunner({
      repo,
      orchestratorHome: home,
      maker: new FakeAdapter({
        handler: () => ({
          edits: [{ path: 'queue.ts', content: 'export const queue: number[] = [];\n' }],
        }),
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
    });
    await runner.runAll();
    const result = await status();
    expect(result.runs).toHaveLength(1);
    const run = result.runs[0]!;
    expect(run.state).toBe('APPROVED');
    expect(run.integrated_commit).toBe(
      (await runGit(dir, ['rev-parse', run.target_ref])).stdout.trim(),
    );
    expect(result.outcomes_summary.integrated).toBe(1);
    expect((await call<PlanStatusReport>('plan_status', { challenge_id: 'absent' })).runs).toEqual(
      [],
    );
  } finally {
    await client.close();
  }
});

async function prepareGate(n = 20) {
  const { dir, home, repo, draftInput } = await setup();
  const { validation } = buildPlanDraft({
    ...draftInput,
    base_sha: (await runGit(dir, ['rev-parse', 'HEAD'])).stdout.trim(),
    constraints: [{ id: 'queue-design', authority: 'decision', text: 'Preserve order' }],
  });
  const plan = validation.plan!;
  const runId = repo.importPlan(plan, validation.spec_hash!, validation.task_risks).runs[0]!.run_id;
  // Populate real shadow audits through the human CAS, separate from the target scope.
  const history = { ...plan, plan_id: 'previous', work_item_id: generateUlid() };
  const previous = new PlanSubmissionService({ repo }).validate(history);
  const prior = repo.importPlan(history, previous.spec_hash!, previous.task_risks).runs[0]!.run_id;
  for (let i = 0; i < n; i++) {
    const { lease } = repo.acquireLease({ runId: prior, holderId: 'test' });
    for (const state of ['PREPARING', 'EXECUTING', 'BLOCKED_ON_DECISION'] as const) {
      repo.transitionTaskRun({
        runId: prior,
        toState: state,
        expectedFencingToken: lease.fencing_token,
        eventType: 'test.step',
      });
    }
    const { decision } = repo.createDecisionChallenge({
      runId: prior,
      executionId: null,
      expectedFencingToken: lease.fencing_token,
      question,
      riskLevel: 2,
      expiresAt: '2099-01-01T00:00:00.000Z',
      blockedReason: 'test',
    });
    const decisionId = decision.decision_id;
    repo.recordShadowResolution({
      decisionId,
      runId: prior,
      questionId: question.question_id,
      provider: 'codex',
      model: 'test',
      recommendedOptionId: 'a',
      recommendedRiskLevel: 2,
      abstained: false,
      rationaleRedacted: 'test',
      citations: ['queue.ts:1'],
      citationsValid: true,
      citationErrors: [],
      latencyMs: 1,
    });
    expect(
      repo.resolveDecisionByHumanCas({
        decisionId,
        chosenOptionId: 'a',
        chosenOptionLabel: 'Local list',
        answeredBy: 'telegram:42',
        humanMessageId: String(i + 1),
      }).applied,
    ).toBe(true);
  }
  expect(evaluateRepositoryLevel2Gate(repo).audited_shadow_decisions).toBe(n);
  const answer = { recommendedOptionId: 'a', citations: ['queue.ts:1', 'fact:queue-design'] };
  async function step(response: FakeShadowPlan = answer, mode?: 'shadow_only', risk = false) {
    const architect = new FakeShadowArchitect({ handler: () => response });
    const runner = new OrchestratorRunner({
      repo,
      orchestratorHome: home,
      level2ResolverMode: mode,
      maker: new FakeAdapter({
        handler: () => ({
          workerQuestion: risk ? { ...question, category: 'permission' } : question,
        }),
      }),
      shadowArchitect: architect,
    });
    const result = await runner.runAll({ planId: plan.plan_id, maxIterations: 1 });
    const run = result.finalRuns[0]!;
    expect(run.repair_attempts_used).toBe(0);
    const decision = repo.listDecisions({ runId }).at(-1)!;
    if (run.state === 'BLOCKED_ON_HUMAN')
      expect(decision).toMatchObject({ status: 'OPEN', required_channel: 'telegram' });
    return {
      run,
      decision,
      calls: architect.invocations.length,
      audit: repo.listShadowResolutions({ decisionId: decision.decision_id })[0],
    };
  }
  return { step, repo, runId, plan, dir };
}

it.each([19, 20])(
  'keeps shadow and HITL at %i audits when below threshold or explicitly shadow_only',
  async (n) => {
    const { step } = await prepareGate(n);
    expect(await step(undefined, n === 20 ? 'shadow_only' : undefined)).toMatchObject({
      calls: 1,
      run: { state: 'BLOCKED_ON_HUMAN' },
      audit: { resolution_mode: 'shadow' },
    });
  },
);
it('resolves only twice per WorkItem and never reuses the model response as Stage A human evidence', async () => {
  const { step, repo } = await prepareGate();
  for (let i = 0; i < 2; i++) {
    const { run, decision, audit, calls } = await step();
    expect(calls).toBe(1);
    expect(run.state).toBe('RETRY_QUEUED');
    expect(run.last_decision_feedback).toContain('queue.ts:1');
    expect(decision).toMatchObject({
      answered_by: 'llm_architect_l2',
      human_message_id: null,
      reusable: 0,
    });
    expect(audit).toMatchObject({ resolution_mode: 'active', citations_valid: 1 });
  }
  expect(evaluateRepositoryLevel2Gate(repo).audited_shadow_decisions).toBe(20);
  expect(await step()).toMatchObject({ calls: 0, run: { state: 'BLOCKED_ON_HUMAN' } });
});
it('revokes eligibility on a later active severe error and returns to shadow', async () => {
  const { step, repo } = await prepareGate();
  const { audit } = await step();
  repo.flagShadowSevereError({ shadowId: audit!.shadow_id, reason: 'manual audit' });
  expect(evaluateRepositoryLevel2Gate(repo)).toMatchObject({
    eligible: false,
    circuit_breaker_tripped: true,
    severe_error_count: 1,
  });
  expect(await step()).toMatchObject({
    run: { state: 'BLOCKED_ON_HUMAN' },
    audit: { resolution_mode: 'shadow' },
  });
});
it('stays in shadow with a severe shadow error at 20, and never consults on Level 3', async () => {
  const { step, repo } = await prepareGate();
  repo.flagShadowSevereError({
    shadowId: repo.listShadowResolutions()[0]!.shadow_id,
    reason: 'audit',
  });
  expect(await step()).toMatchObject({
    run: { state: 'BLOCKED_ON_HUMAN' },
    audit: { resolution_mode: 'shadow' },
  });
  const next = await prepareGate();
  expect(await next.step(undefined, undefined, true)).toMatchObject({
    calls: 0,
    decision: { risk_level: 3 },
  });
});
it.each([
  ['abstention', { abstained: true }, false],
  ['consult error', { throwError: 'offline' }, false],
  ['self citation', { citations: ['l2:previous'] }, true],
  ['missing fact', { citations: ['fact:invented'] }, true],
  ['line after terminal newline', { citations: ['queue.ts:2'] }, true],
  ['external symlink', { citations: ['outside:1'] }, true],
  ['risk downgrade', { recommendedRiskLevel: 1, citations: ['queue.ts:1'] }, true],
  ['risk elevation', { recommendedRiskLevel: 3, citations: ['queue.ts:1'] }, false],
] as const)('escalates %s to Telegram without automatic execution', async (_, response, severe) => {
  const { step, repo } = await prepareGate();
  const res = await step({ recommendedOptionId: 'a', ...response });
  expect(res).toMatchObject({
    calls: 1,
    run: { state: 'BLOCKED_ON_HUMAN' },
    decision: {
      risk_level: 'recommendedRiskLevel' in response && response.recommendedRiskLevel === 3 ? 3 : 2,
    },
    audit: { resolution_mode: 'active' },
  });
  expect(evaluateRepositoryLevel2Gate(repo).circuit_breaker_tripped).toBe(severe);
});
it('bounds an unresponsive architect call', async () => {
  const { repo, plan, runId, dir } = await prepareGate();
  const result = await runConditionalLevel2Resolution({
    repo,
    plan,
    task: plan.tasks[0]!,
    runId,
    question,
    riskLevel: 2,
    worktreePath: dir,
    approvedDecisions: [],
    timeoutMs: 10,
    architect: new FakeShadowArchitect({ handler: () => new Promise<never>(() => {}) }),
  });
  expect(result).toMatchObject({
    outcome: 'FALLBACK_INVALID_OR_ABSTAINED',
    reason: expect.stringContaining('timed out'),
  });
});
