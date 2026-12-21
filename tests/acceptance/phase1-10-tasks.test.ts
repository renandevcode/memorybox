import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  EventReceipt,
  OutboxEventEnvelope,
  PlanSpec,
  PlanTask,
} from '../../packages/contracts/src/index.js';
import {
  FakeAdapter,
  FakeCheckerAdapter,
  FakeShadowArchitect,
} from '../../packages/orch-adapters/src/index.js';
import {
  OrchestratorRepository,
  openOrchestratorDb,
} from '../../packages/orch-persistence/src/index.js';
import {
  OrchestratorRunner,
  OutboxDrainer,
  PlanSubmissionService,
  formatMorningDigestCli,
  generateMorningDigest,
  resolveRefSha,
  runGit,
} from '../../packages/orch-runtime/src/index.js';
import {
  TelegramHitlBot,
  type AnswerCallbackQueryParams,
  type EditMessageReplyMarkupParams,
  type EditMessageTextParams,
  type GetUpdatesParams,
  type SendMessageParams,
  type TelegramBotApiClient,
  type TelegramMessage,
  type TelegramUpdate,
} from '../../packages/orch-telegram/src/index.js';

class FakeTelegramClient implements TelegramBotApiClient {
  private nextMessageId = 500;
  private readonly updatesQueue: TelegramUpdate[] = [];
  readonly sentMessages: Array<{
    readonly message_id: number;
    readonly params: SendMessageParams;
  }> = [];
  readonly editedMessages: EditMessageTextParams[] = [];

  enqueue(...updates: TelegramUpdate[]): void {
    this.updatesQueue.push(...updates);
  }

  async getUpdates(params: GetUpdatesParams): Promise<readonly TelegramUpdate[]> {
    const offset = params.offset ?? 0;
    return this.updatesQueue.filter((u) => u.update_id >= offset);
  }

  async sendMessage(params: SendMessageParams): Promise<TelegramMessage> {
    const id = this.nextMessageId;
    this.nextMessageId += 1;
    this.sentMessages.push({ message_id: id, params });
    return {
      message_id: id,
      date: Math.floor(Date.now() / 1000),
      chat: { id: params.chat_id, type: 'private' },
      text: params.text,
    };
  }

  async editMessageText(params: EditMessageTextParams): Promise<void> {
    this.editedMessages.push(params);
  }

  async editMessageReplyMarkup(_params: EditMessageReplyMarkupParams): Promise<void> {
    // no-op in fake client
  }

  async answerCallbackQuery(_params: AnswerCallbackQueryParams): Promise<void> {
    // no-op in fake client
  }
}

interface FakeUdsRequest {
  readonly id: string;
  readonly token: string;
  readonly method: string;
  readonly params: OutboxEventEnvelope;
}

async function startFakeUdsDaemon(socketPath: string): Promise<{
  readonly receivedEventIds: string[];
  readonly seenSet: Set<string>;
  readonly close: () => Promise<void>;
}> {
  const receivedEventIds: string[] = [];
  const seenSet = new Set<string>();
  let sequence = 0;

  const server = net.createServer((socket) => {
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const idx = buffer.indexOf('\n');
      if (idx === -1) return;
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      const req = JSON.parse(line) as FakeUdsRequest;
      const eventId = req.params.event_id;
      receivedEventIds.push(eventId);
      const isDup = seenSet.has(eventId);
      if (!isDup) {
        seenSet.add(eventId);
        sequence += 1;
      }
      const receipt: EventReceipt = {
        schema_version: 1,
        event_id: eventId,
        status: isDup ? 'duplicate' : 'accepted',
        persisted_sequence: sequence,
        projected_sequence: sequence,
      };
      socket.end(`${JSON.stringify({ id: req.id, ok: true, result: receipt })}\n`);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });

  return {
    receivedEventIds,
    seenSet,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

async function initTempGitRepo(root: string): Promise<{
  readonly repoPath: string;
  readonly baseSha: string;
}> {
  const repoPath = path.join(root, 'repo');
  await fs.mkdir(path.join(repoPath, 'packages', 'alpha', 'src'), { recursive: true });
  await fs.mkdir(path.join(repoPath, 'packages', 'beta', 'src'), { recursive: true });
  await fs.writeFile(
    path.join(repoPath, 'packages', 'alpha', 'src', 'seed.ts'),
    'export const seed = 1;\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(repoPath, 'packages', 'beta', 'src', 'seed.ts'),
    'export const betaSeed = 1;\n',
    'utf8',
  );
  await runGit(repoPath, ['init', '-b', 'main']);
  await runGit(repoPath, ['config', 'user.email', 'phase1@memorybox.local']);
  await runGit(repoPath, ['config', 'user.name', 'Phase 1 Acceptance']);
  await runGit(repoPath, ['add', '-A']);
  await runGit(repoPath, ['commit', '-m', 'seed phase 1 repo']);
  const baseSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
  return { repoPath, baseSha };
}

function make10TaskPlan(repoPath: string, baseSha: string): PlanSpec {
  const tasks: PlanTask[] = [];

  // t1..t4: direct approvals (first-pass provisional = true)
  for (let i = 1; i <= 4; i += 1) {
    tasks.push({
      id: `t${i}`,
      title: `Direct feature ${i}`,
      objective: `Create packages/alpha/src/f${i}.ts exporting f${i} = ${i}`,
      non_goals: [],
      depends_on: [],
      touches_paths: [`packages/alpha/src/f${i}.ts`],
      forbidden_paths: ['package.json'],
      acceptance: [
        {
          cmd: 'grep',
          args: { path: `packages/alpha/src/f${i}.ts`, pattern: `export const f${i} = ${i}` },
          required: true,
        },
      ],
      authorized_effects: [],
      max_repair_attempts: 2,
      max_wall_minutes: 5,
      max_idle_minutes: 2,
      max_model_calls: 4,
    });
  }

  // t5: CONCERNS verdict at Level 1 -> integrates and logs concern in Digest
  tasks.push({
    id: 't5',
    title: 'Feature 5 with non-critical checker concern',
    objective: 'Create packages/alpha/src/f5.ts',
    non_goals: [],
    depends_on: [],
    touches_paths: ['packages/alpha/src/f5.ts'],
    forbidden_paths: ['package.json'],
    acceptance: [
      {
        cmd: 'grep',
        args: { path: 'packages/alpha/src/f5.ts', pattern: 'export const f5 = 5' },
        required: true,
      },
    ],
    authorized_effects: [],
    max_repair_attempts: 2,
    max_wall_minutes: 5,
    max_idle_minutes: 2,
    max_model_calls: 4,
  });

  // t6: NEEDS_DECISION resolved deterministically (Stage A) via PlanSpec.constraints[]
  tasks.push({
    id: 't6',
    title: 'Feature 6 with deterministic Stage A decision',
    objective: 'Pick serializer respecting plan constraints',
    non_goals: [],
    depends_on: [],
    touches_paths: ['packages/alpha/src/f6.ts'],
    forbidden_paths: ['package.json'],
    acceptance: [
      {
        cmd: 'grep',
        args: { path: 'packages/alpha/src/f6.ts', pattern: 'serializer = "ndjson"' },
        required: true,
      },
    ],
    authorized_effects: [],
    max_repair_attempts: 2,
    max_wall_minutes: 5,
    max_idle_minutes: 2,
    max_model_calls: 5,
  });

  // t7: Cross-module (Level 2) NEEDS_DECISION unresolved -> BLOCKED_ON_HUMAN + Shadow Architect + Telegram CAS
  tasks.push({
    id: 't7',
    title: 'Feature 7 cross-module Level 2 decision with shadow mode',
    objective: 'Coordinate packages/alpha and packages/beta framing',
    non_goals: [],
    depends_on: [],
    touches_paths: ['packages/alpha/src/f7.ts', 'packages/beta/src/f7.ts'],
    forbidden_paths: ['package.json'],
    acceptance: [
      {
        cmd: 'grep',
        args: { path: 'packages/alpha/src/f7.ts', pattern: 'channel = "uds"' },
        required: true,
      },
    ],
    authorized_effects: [],
    max_repair_attempts: 2,
    max_wall_minutes: 5,
    max_idle_minutes: 2,
    max_model_calls: 5,
  });

  // t8: Checker REJECTED_WITH_EVIDENCE on attempt 1 -> Maker repairs -> APPROVED (repair_count = 1)
  tasks.push({
    id: 't8',
    title: 'Feature 8 repaired after checker rejection',
    objective: 'Implement packages/alpha/src/f8.ts with proper guard',
    non_goals: [],
    depends_on: [],
    touches_paths: ['packages/alpha/src/f8.ts'],
    forbidden_paths: ['package.json'],
    acceptance: [
      {
        cmd: 'grep',
        args: { path: 'packages/alpha/src/f8.ts', pattern: 'export const f8 = 8' },
        required: true,
      },
    ],
    authorized_effects: [],
    max_repair_attempts: 2,
    max_wall_minutes: 5,
    max_idle_minutes: 2,
    max_model_calls: 6,
  });

  // t9: Depends on t8 (builds on t8's integrated_commit!)
  tasks.push({
    id: 't9',
    title: 'Feature 9 chained on t8',
    objective: 'Add packages/alpha/src/f9.ts using f8',
    non_goals: [],
    depends_on: ['t8'],
    touches_paths: ['packages/alpha/src/f9.ts'],
    forbidden_paths: ['package.json'],
    acceptance: [
      {
        cmd: 'file_exists',
        args: { path: 'packages/alpha/src/f8.ts' },
        required: true,
      },
      {
        cmd: 'grep',
        args: { path: 'packages/alpha/src/f9.ts', pattern: 'export const f9 = 9' },
        required: true,
      },
    ],
    authorized_effects: [],
    max_repair_attempts: 2,
    max_wall_minutes: 5,
    max_idle_minutes: 2,
    max_model_calls: 4,
  });

  // t10: Final independent direct approval
  tasks.push({
    id: 't10',
    title: 'Feature 10 final direct approval',
    objective: 'Create packages/beta/src/f10.ts',
    non_goals: [],
    depends_on: [],
    touches_paths: ['packages/beta/src/f10.ts'],
    forbidden_paths: ['package.json'],
    acceptance: [
      {
        cmd: 'grep',
        args: { path: 'packages/beta/src/f10.ts', pattern: 'export const f10 = 10' },
        required: true,
      },
    ],
    authorized_effects: [],
    max_repair_attempts: 2,
    max_wall_minutes: 5,
    max_idle_minutes: 2,
    max_model_calls: 4,
  });

  return {
    schema_version: 1,
    plan_id: 'plan-phase1-exit-10',
    version: 1,
    repo_path: repoPath,
    base_ref: 'main',
    base_sha: baseSha,
    constraints: [
      {
        id: 'c-ndjson',
        authority: 'policy',
        text: 'Always use NDJSON framing and never use XML framing.',
      },
    ],
    authorized_effects: [],
    tasks,
  };
}

describe('Phase 1 Exit Acceptance Suite — 10 Sequential Tasks End-to-End', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('executes 10 sequential tasks with Checker, Stage A + Level 2 Shadow + Telegram CAS, offline->online UDS outbox drain, 10 verified outcomes, and Morning Digest', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-p1-exit-10-'));
    tempDirs.push(root);
    const { repoPath, baseSha } = await initTempGitRepo(root);
    const orchHome = path.join(root, 'orch-home');
    const socketPath = path.join(root, 'daemon.sock');
    const handle = openOrchestratorDb({ dbPath: path.join(orchHome, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const plan = make10TaskPlan(repoPath, baseSha);

      // 1. Validate & submit plan through PlanSubmissionService with ApprovalChallenge (SEC-002)
      const submission = new PlanSubmissionService({ repo });
      const approvalReq = submission.requestApproval(plan, {
        requiredChannel: 'interactive_verified',
      });
      const approvedChallenge = submission.approveChallenge({
        challengeId: approvalReq.challenge.challenge_id,
        approvedBy: 'owner:renan',
        humanMessageId: 'plan-ok-1',
      });
      expect(approvedChallenge.applied).toBe(true);
      const submitted = submission.submit(plan, {
        challengeId: approvalReq.challenge.challenge_id,
      });
      expect(submitted.plan.status).toBe('APPROVED');
      expect(submitted.runs).toHaveLength(10);

      // 2. Wire FakeAdapter + FakeCheckerAdapter + FakeShadowArchitect + OutboxDrainer (UDS offline first!)
      const t8CheckerCalls = { count: 0 };

      const maker = new FakeAdapter({
        provider: 'claude-code',
        handler: (ctx) => {
          const id = ctx.task.id;
          if (id === 't1' || id === 't2' || id === 't3' || id === 't4') {
            const num = id.slice(1);
            return {
              inputTokens: 100,
              outputTokens: 50,
              costUsd: 0.002,
              edits: [
                {
                  path: `packages/alpha/src/f${num}.ts`,
                  content: `export const f${num} = ${num};\n`,
                },
              ],
            };
          }
          if (id === 't5') {
            return {
              inputTokens: 120,
              outputTokens: 60,
              costUsd: 0.003,
              edits: [{ path: 'packages/alpha/src/f5.ts', content: 'export const f5 = 5;\n' }],
            };
          }
          if (id === 't6') {
            if (ctx.previousDecisionFeedback === null) {
              return {
                inputTokens: 80,
                outputTokens: 40,
                costUsd: 0.001,
                workerQuestion: {
                  question_id: 'q-t6-framing',
                  execution_id: 'ignored',
                  category: 'implementation',
                  question: 'Which wire framing should f6 use?',
                  options: [
                    { id: 'ndjson', label: 'NDJSON' },
                    { id: 'xml', label: 'XML' },
                  ],
                  affected_paths: ['packages/alpha/src/f6.ts'],
                  evidence_refs: [],
                },
              };
            }
            expect(ctx.previousDecisionFeedback).toContain('ndjson');
            return {
              inputTokens: 100,
              outputTokens: 50,
              costUsd: 0.002,
              edits: [
                {
                  path: 'packages/alpha/src/f6.ts',
                  content: 'export const serializer = "ndjson";\n',
                },
              ],
            };
          }
          if (id === 't7') {
            if (ctx.previousDecisionFeedback === null) {
              return {
                inputTokens: 90,
                outputTokens: 45,
                costUsd: 0.002,
                workerQuestion: {
                  question_id: 'q-t7-cross-module',
                  execution_id: 'ignored',
                  category: 'architecture',
                  question: 'Which local transport should alpha and beta share?',
                  options: [
                    { id: 'uds', label: 'Unix Domain Socket' },
                    { id: 'tcp', label: 'Localhost TCP' },
                  ],
                  affected_paths: ['packages/alpha/src/f7.ts', 'packages/beta/src/f7.ts'],
                  evidence_refs: ['packages/alpha/src/seed.ts'],
                },
              };
            }
            expect(ctx.previousDecisionFeedback).toContain('uds');
            return {
              inputTokens: 110,
              outputTokens: 55,
              costUsd: 0.002,
              edits: [
                { path: 'packages/alpha/src/f7.ts', content: 'export const channel = "uds";\n' },
                { path: 'packages/beta/src/f7.ts', content: 'export const betaChannel = "uds";\n' },
              ],
            };
          }
          if (id === 't8') {
            if (ctx.previousGateFeedback === null) {
              return {
                inputTokens: 100,
                outputTokens: 50,
                costUsd: 0.002,
                edits: [
                  { path: 'packages/alpha/src/f8.ts', content: '// draft\nexport const f8 = 8;\n' },
                ],
              };
            }
            return {
              inputTokens: 110,
              outputTokens: 55,
              costUsd: 0.002,
              edits: [
                {
                  path: 'packages/alpha/src/f8.ts',
                  content: '// guarded\nexport const f8 = 8;\n',
                },
              ],
            };
          }
          if (id === 't9') {
            return {
              inputTokens: 100,
              outputTokens: 50,
              costUsd: 0.002,
              edits: [{ path: 'packages/alpha/src/f9.ts', content: 'export const f9 = 9;\n' }],
            };
          }
          return {
            inputTokens: 100,
            outputTokens: 50,
            costUsd: 0.002,
            edits: [{ path: 'packages/beta/src/f10.ts', content: 'export const f10 = 10;\n' }],
          };
        },
      });

      const checker = new FakeCheckerAdapter({
        provider: 'codex',
        handler: (ctx) => {
          if (ctx.task.id === 't5') {
            return {
              inputTokens: 60,
              outputTokens: 30,
              costUsd: 0.001,
              result: {
                verdict: 'CONCERNS',
                scope_compliant: true,
                summary: 'Acceptable with minor observability note',
                evidence: [],
                concerns: ['Consider adding metric counter for f5'],
              },
            };
          }
          if (ctx.task.id === 't8') {
            t8CheckerCalls.count += 1;
            if (t8CheckerCalls.count === 1) {
              return {
                inputTokens: 60,
                outputTokens: 30,
                costUsd: 0.001,
                result: {
                  verdict: 'REJECTED_WITH_EVIDENCE',
                  scope_compliant: true,
                  summary: 'Missing explicit guard comment on f8',
                  evidence: [
                    {
                      file: 'packages/alpha/src/f8.ts',
                      line: 1,
                      violation: 'Expected guarded implementation header',
                    },
                  ],
                  concerns: [],
                },
              };
            }
          }
          return {
            inputTokens: 50,
            outputTokens: 25,
            costUsd: 0.001,
            result: {
              verdict: 'APPROVED',
              scope_compliant: true,
              summary: `Exogenous checker approved ${ctx.task.id}`,
              evidence: [],
              concerns: [],
            },
          };
        },
      });

      const shadowArchitect = new FakeShadowArchitect({
        provider: 'codex',
        model: 'gpt-5-shadow',
        handler: () => ({
          recommendedOptionId: 'uds',
          recommendedRiskLevel: 2,
          abstained: false,
          rationale: 'Aligned with ADR-001 UDS boundary in packages/alpha/src/seed.ts:1',
          citations: ['fact:ADR001_UDS', 'packages/alpha/src/seed.ts:1'],
          latencyMs: 18,
        }),
      });

      const drainer = new OutboxDrainer({
        repo,
        socketPath,
        token: 'tok_orch_phase1',
        capabilities: ['events:append'],
        baseBackoffMs: 50,
        maxBackoffMs: 500,
      });

      const runner = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker,
        checker,
        shadowArchitect,
        outboxDrainer: drainer,
      });

      // 3. Round 1 (UDS daemon OFFLINE): 9 tasks complete APPROVED; t7 pauses BLOCKED_ON_HUMAN + Shadow runs;
      //    non-idle scheduler runs t8 -> t9 -> t10 without blocking; OutboxDrainer marks FAILED_RETRYABLE safely!
      const round1 = await runner.runAll({ planId: plan.plan_id });
      const r1Map = new Map(round1.finalRuns.map((r) => [r.task_id, r]));

      for (const id of ['t1', 't2', 't3', 't4', 't5', 't6', 't8', 't9', 't10']) {
        expect(r1Map.get(id)?.state, `${id} should be APPROVED in Round 1`).toBe('APPROVED');
      }
      expect(r1Map.get('t7')?.state).toBe('BLOCKED_ON_HUMAN');
      expect(r1Map.get('t6')?.repair_attempts_used).toBe(0); // Deterministic Stage A cost 0 repair budget!
      expect(r1Map.get('t8')?.repair_attempts_used).toBe(1); // Repaired once after checker rejection

      // Shadow Architect was invoked exactly once (for Level 2 t7) with valid citations
      expect(shadowArchitect.invocations).toHaveLength(1);
      const t7Decision = repo.listDecisions({ status: 'OPEN' })[0]!;
      const shadowBeforeHuman = repo.listShadowResolutions({
        decisionId: t7Decision.decision_id,
      })[0]!;
      expect(shadowBeforeHuman.citations_valid).toBe(1);
      expect(shadowBeforeHuman.recommended_option_id).toBe('uds');
      expect(shadowBeforeHuman.agreed_with_human).toBeNull();

      // Outbox survived daemon offline without blocking orchestrator
      expect(repo.listOutbox('FAILED_RETRYABLE').length).toBeGreaterThan(0);
      expect(repo.listOutbox('SENT')).toHaveLength(0);

      // 4. Human answers t7 via Telegram CAS + clicks "Vale sempre?"
      const tgApi = new FakeTelegramClient();
      const bot = new TelegramHitlBot({
        repo,
        api: tgApi,
        allowedUserId: 999,
        allowedPrivateChatId: 999,
      });
      const cardReport = await bot.sendPendingDecisionCards();
      expect(cardReport.sentDecisionIds).toEqual([t7Decision.decision_id]);

      const sentCardMsgId = tgApi.sentMessages[0]!.message_id;
      tgApi.enqueue(
        {
          update_id: 101,
          callback_query: {
            id: 'cq-t7-uds',
            from: { id: 999 },
            message: { message_id: sentCardMsgId, date: 1, chat: { id: 999, type: 'private' } },
            data: `d:${t7Decision.decision_id}:uds`,
          },
        },
        {
          update_id: 102,
          callback_query: {
            id: 'cq-t7-rule',
            from: { id: 999 },
            message: { message_id: sentCardMsgId, date: 2, chat: { id: 999, type: 'private' } },
            data: `r:${t7Decision.decision_id}`,
          },
        },
      );
      await bot.pollOnce();

      // Verify automatic shadow agreement backfill against authoritative human choice
      const shadowAfterHuman = repo.listShadowResolutions({
        decisionId: t7Decision.decision_id,
      })[0]!;
      expect(shadowAfterHuman.human_chosen_option_id).toBe('uds');
      expect(shadowAfterHuman.agreed_with_human).toBe(1);

      // 5. Start fake Memory Box UDS daemon ONLINE + Run Round 2 (completes t7 + drains ALL outbox events!)
      const udsDaemon = await startFakeUdsDaemon(socketPath);
      try {
        const round2 = await runner.runAll({ planId: plan.plan_id });
        const r2Map = new Map(round2.finalRuns.map((r) => [r.task_id, r]));

        // All 10 tasks APPROVED and integrated in refs/orchestrator/plans/... (NEVER main!)
        for (let i = 1; i <= 10; i += 1) {
          const run = r2Map.get(`t${i}`)!;
          expect(run.state).toBe('APPROVED');
          expect(run.integrated_commit).toMatch(/^[0-9a-f]{40}$/);
          const refSha = await resolveRefSha(repoPath, run.target_ref);
          expect(refSha).toBe(run.integrated_commit);
        }
        const mainSha = await resolveRefSha(repoPath, 'refs/heads/main');
        expect(mainSha).toBe(baseSha);

        // Drain any remaining backoff rows with a future timestamp so 100% of outbox reaches SENT
        const futureIso = new Date(Date.now() + 60_000).toISOString();
        const finalDrain = await drainer.drainOnce({ nowIso: futureIso });
        expect(finalDrain.offline).toBe(false);

        const allOutbox = repo.listOutbox();
        expect(allOutbox.length).toBeGreaterThanOrEqual(20);
        expect(repo.listOutbox('SENT')).toHaveLength(allOutbox.length);
        expect(repo.listOutbox('PENDING')).toHaveLength(0);
        expect(repo.listOutbox('FAILED_RETRYABLE')).toHaveLength(0);
        expect(repo.listOutbox('FAILED_PERMANENT')).toHaveLength(0);

        // 6. Verify 10 VerifiedOutcomes persisted (9/10 first-pass provisional; t8 had 1 repair)
        const outcomes = repo.listVerifiedOutcomes({ planId: plan.plan_id });
        expect(outcomes).toHaveLength(10);
        const firstPassCount = outcomes.filter((o) => o.first_pass_provisional === 1).length;
        expect(firstPassCount).toBe(9);
        const t8Outcome = outcomes.find((o) => o.task_id === 't8')!;
        expect(t8Outcome.repair_count).toBe(1);
        expect(t8Outcome.first_pass_provisional).toBe(0);

        // 7. Generate Morning Digest (CLI + Telegram closed template)
        const digest = generateMorningDigest(repo, { planId: plan.plan_id });
        expect(digest.summary.total_runs).toBe(10);
        expect(digest.summary.approved).toBe(10);
        expect(digest.summary.first_pass_provisional_count).toBe(9);
        expect(digest.summary.first_pass_provisional_rate).toBeCloseTo(0.9, 5);
        expect(digest.decisions.deterministic_resolved).toBe(1);
        expect(digest.decisions.human_answered).toBe(1);
        expect(digest.shadow_audit.agreement_rate).toBe(1);
        expect(digest.outbox.SENT).toBe(allOutbox.length);
        expect(digest.approved_tasks.find((t) => t.task_id === 't5')?.concerns).toEqual([
          'Consider adding metric counter for f5',
        ]);

        const cliDigest = formatMorningDigestCli(digest);
        expect(cliDigest).toContain('approved=10');
        expect(cliDigest).toContain('90.0% (9/10)');
        expect(cliDigest).toContain('CONCERNS: Consider adding metric counter for f5');

        const sentTgDigest = await bot.sendMorningDigest(digest);
        expect(sentTgDigest.text).toContain('10/10 aprovadas');
        expect(sentTgDigest.text).toContain('First-pass provisório: 90% (9/10)');
        expect(sentTgDigest.text).not.toContain('```');
      } finally {
        await udsDaemon.close();
      }
    } finally {
      handle.close();
    }
  }, 30_000);
});
