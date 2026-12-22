import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, expect, it, vi } from 'vitest';
import type { PlanSpec } from '@memorybox/contracts';
import { openOrchestratorDb, OrchestratorRepository } from '@memorybox/orch-persistence';
import {
  ContextCompilerClient,
  CouncilService,
  PlanSubmissionService,
  runGit,
  type PlanStatusReport,
  type CouncilModel,
} from '@memorybox/orch-runtime';
import {
  checkBlackboardSpec,
  compilePlanMarkdown,
  createOrchMcpServer,
  createDefaultCouncilModels,
  factsDigest,
  loadBlackboardPlan,
  policyDigest,
} from '../src/index.js';
import { connectPlanner } from './client.js';

const bins = [
  [fileURLToPath(new URL('../dist/bin.js', import.meta.url))],
  [fileURLToPath(new URL('../../orch-cli/dist/bin.js', import.meta.url)), 'mcp'],
];
const roots: string[] = [];

it('wires the standard read-only Council providers and keeps Claude opt-in', () => {
  const defaults = createDefaultCouncilModels({});
  expect(defaults.map((model) => [model.provider, model.modelId])).toEqual([
    ['openai', 'gpt-6.2-sol'],
    ['google', 'gemini-4-neon-medium'],
  ]);
  expect(
    createDefaultCouncilModels({
      ANTHROPIC_API_KEY: 'configured',
      ORCH_COUNCIL_CLAUDE_MODEL: 'claude-sonnet-4-6',
    }).map((model) => model.provider),
  ).toEqual(['openai', 'google', 'anthropic']);
});
function temp() {
  const dir = mkdtempSync(join(tmpdir(), 'p3b-mcp-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const tools = [
  'plan_draft',
  'plan_status',
  'plan_submit',
  'plan_validate',
  'provider_policy_get',
  'provider_policy_set',
  'run_cancel',
  'run_resume',
  'council_convene',
  'council_evaluate_trigger',
  'council_status',
  'council_resolve',
].sort();
const task = {
  id: 't1',
  title: 'Update helper',
  objective: 'Implement helper',
  touches_paths: ['src/helper.ts'],
};

it('speaks MCP over stdio on both entrypoints and rejects executors before opening SQLite', async () => {
  for (const args of bins) {
    const home = temp();
    const blocked = spawnSync(process.execPath, [...args, '--home', home], {
      env: { MEMORYBOX_ROLE: 'executor' },
      encoding: 'utf8',
    });
    expect(blocked.status).toBe(1);
    expect(blocked.stdout).toBe('');
    expect(existsSync(join(home, 'state.sqlite'))).toBe(false);
    const client = new Client({ name: 'test', version: '1' });
    try {
      await client.connect(
        new StdioClientTransport({ command: process.execPath, args: [...args, '--home', home] }),
      );
      expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(tools);
      expect((await client.callTool({ name: 'plan_status', arguments: {} })).isError).toBe(false);
      expect(existsSync(join(home, 'state.sqlite'))).toBe(true);
    } finally {
      await client.close();
    }
  }
  vi.stubEnv('MEMORYBOX_ROLE', 'executor');
  const handle = openOrchestratorDb({ dbPath: ':memory:' });
  try {
    const service = new PlanSubmissionService({ repo: new OrchestratorRepository(handle.db) });
    expect(() => createOrchMcpServer({ service })).toThrow(/executor/i);
  } finally {
    handle.close();
  }
}, 15000);

it('drafts HEAD offline, lints risks, DAG and gates, and refuses self approval and non-Telegram challenges', async () => {
  const dir = temp();
  await runGit(dir, ['init', '-b', 'main']);
  await runGit(dir, [
    '-c',
    'user.name=Tester',
    '-c',
    'user.email=test@example.test',
    'commit',
    '--allow-empty',
    '-m',
    'init',
  ]);
  const sha = (await runGit(dir, ['rev-parse', 'HEAD'])).stdout.trim();
  const handle = openOrchestratorDb({ dbPath: join(dir, 'state.sqlite') });
  const repo = new OrchestratorRepository(handle.db);
  const service = new PlanSubmissionService({
    repo,
    contextClient: new ContextCompilerClient({
      socketPath: join(dir, 'offline.sock'),
      token: 'test',
    }),
  });
  const { client, call } = await connectPlanner(service, repo);
  try {
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(tools);
    const draft = await call<{
      draft: PlanSpec;
      validation: { valid: boolean; spec_hash: string };
      memory_context_used: boolean;
      warnings: string[];
    }>('plan_draft', { repo_path: dir, tasks: [task] });
    expect(draft.validation.valid).toBe(true);
    expect(draft.draft.base_sha).toBe(sha);
    expect(draft.memory_context_used).toBe(false);
    expect(draft.warnings.join(' ')).toContain('offline');
    const plan = draft.draft;
    const t = plan.tasks[0]!;
    for (const tasks of [
      [{ ...t, acceptance: [{ cmd: 'unregistered' }] }],
      [{ ...t, risk_override: 0, touches_paths: ['src/auth/index.ts'] }],
      [
        { ...t, depends_on: ['t2'] },
        { ...t, id: 't2', depends_on: ['t1'] },
      ],
    ]) {
      expect(
        (await call<{ valid: boolean }>('plan_validate', { plan: { ...plan, tasks } })).valid,
      ).toBe(false);
    }
    for (const forged of [
      { approved: true },
      { origin: 'human' },
      { trust: 'verified' },
      { required_channel: 'interactive_verified' },
      { auto_approve: true },
    ]) {
      for (const args of [{ plan, ...forged }, { plan: { ...plan, ...forged } }]) {
        expect((await client.callTool({ name: 'plan_submit', arguments: args })).isError).toBe(
          true,
        );
      }
    }
    expect(repo.listPlanApprovalChallenges()).toHaveLength(0);
    const other = service.requestApproval(plan, {
      requiredChannel: 'interactive_verified',
    }).challenge;
    service.approveChallenge({
      challengeId: other.challenge_id,
      approvedBy: 'owner',
      humanMessageId: 'local',
    });
    expect(
      (
        await client.callTool({
          name: 'plan_submit',
          arguments: { plan, challenge_id: other.challenge_id },
        })
      ).isError,
    ).toBe(true);
    const first = await call<{ challenge: { challenge_id: string }; auto_approved: boolean }>(
      'plan_submit',
      { plan },
    );
    expect(first.auto_approved).toBe(false);
    const challenge_id = first.challenge.challenge_id;
    expect(
      service.approveChallenge({
        challengeId: challenge_id,
        approvedBy: 'agent',
        humanMessageId: 'fake',
      }).applied,
    ).toBe(false);
    for (const args of [{ plan }, { plan, challenge_id }]) {
      expect(await call('plan_submit', args)).toMatchObject({
        status: 'AWAITING_OUT_OF_BAND_APPROVAL',
        reused_existing_challenge: true,
        challenge: { challenge_id, required_channel: 'telegram' },
      });
    }
    expect(
      (await client.callTool({ name: 'plan_approve', arguments: { challenge_id } })).isError,
    ).toBe(true);
    expect(repo.listTaskRuns()).toHaveLength(0);
    expect(repo.listPlans()).toHaveLength(0);
    const status = await call<PlanStatusReport>('plan_status', { challenge_id });
    expect(status.level2_resolver_gate.eligible).toBe(false);
    expect(status.approval_challenges[0]?.status).toBe('OPEN');
    repo.expireOpenPlanApprovals('2099-01-01T00:00:00.000Z');
    expect(await call('plan_submit', { plan, challenge_id })).toMatchObject({
      code: 'APPROVAL_DENIED_OR_EXPIRED',
    });
    const secret = 'ghp_1234567890abcdef1234567890abcdef1234';
    for (const args of [
      { plan: { ...plan, tasks: [{ ...t, title: secret }] } },
      { [secret]: true },
    ]) {
      const response = await client.callTool({ name: 'plan_validate', arguments: args });
      expect(JSON.stringify(response)).not.toContain(secret);
    }
  } finally {
    await client.close();
    handle.close();
  }
});

it('sets provider policy without relaxing exogeneity and compiles blackboard plans deterministically', async () => {
  const root = temp();
  const repoPath = join(root, 'repo');
  await mkdir(repoPath, { recursive: true });
  await runGit(repoPath, ['init', '-b', 'main']);
  await runGit(repoPath, [
    '-c',
    'user.name=Tester',
    '-c',
    'user.email=test@example.test',
    'commit',
    '--allow-empty',
    '-m',
    'init',
  ]);
  const baseSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
  const specId = 'invoice-flow';
  const specDir = join(repoPath, '.memorybox', 'specs', specId);
  await mkdir(specDir, { recursive: true });
  const plan: PlanSpec = {
    schema_version: 1,
    plan_id: 'blackboard-plan',
    version: 1,
    repo_path: repoPath,
    base_ref: 'HEAD',
    base_sha: baseSha,
    constraints: [],
    authorized_effects: [],
    tasks: [
      {
        ...task,
        non_goals: [],
        depends_on: [],
        forbidden_paths: [],
        acceptance: [
          {
            cmd: 'file_exists',
            args: { path: 'src/helper.ts' },
            required: true,
            description: 'AC-01: helper exists',
          },
        ],
        authorized_effects: [],
        max_repair_attempts: 2,
        max_wall_minutes: 10,
        max_idle_minutes: 5,
        max_model_calls: 5,
      },
    ],
  };
  const specText = '# Invoice flow\n\n## Acceptance\n- AC-01: helper exists\n';
  const planText = `# Plan\n\n\`\`\`json\n${JSON.stringify(plan, null, 2)}\n\`\`\`\n`;
  await writeFile(join(specDir, 'SPEC.md'), specText);
  await writeFile(join(specDir, 'PLAN.md'), planText);
  const first = await loadBlackboardPlan(repoPath, specId);
  const second = await loadBlackboardPlan(repoPath, specId);
  expect(JSON.stringify(first.plan)).toBe(JSON.stringify(second.plan));
  expect(Object.isFrozen(first.plan)).toBe(true);
  expect(() => compilePlanMarkdown('```json\n{}\n```\n```json\n{}\n```')).toThrow(/exactly one/i);

  const handle = openOrchestratorDb({ dbPath: join(root, 'state.sqlite') });
  const repo = new OrchestratorRepository(handle.db);
  const service = new PlanSubmissionService({ repo });
  const approval = service.requestApproval(first.plan).approval;
  expect(approval.required_channel).toBe('telegram');
  repo.saveApprovedPlanSnapshot({
    challenge_id: approval.challenge_id,
    plan_id: first.plan.plan_id,
    spec_id: specId,
    plan_digest: first.planDigest,
    spec_digest: first.specDigest,
    base_commit: baseSha,
    facts_digest: factsDigest(first.plan),
    policy_digest: policyDigest(repo),
  });
  try {
    repo.recordPlanApprovalCardSent({
      challengeId: approval.challenge_id,
      chatId: '1',
      messageId: 12,
    });
    const activated = repo.approveAndActivatePlanChallengeCas({
      challengeId: approval.challenge_id,
      approvedBy: 'telegram:1',
      humanMessageId: '12',
    });
    expect(activated.applied).toBe(true);
    const queuedRun = repo.listTaskRuns(first.plan.plan_id)[0];
    if (!queuedRun) throw new Error('Expected imported run');
    repo.transitionTaskRun({
      runId: queuedRun.run_id,
      toState: 'BLOCKED_ON_HUMAN',
      eventType: 'test.blocked',
      eventPayload: {},
    });
    const result = await checkBlackboardSpec(repo, repoPath, specId);
    expect(result.valid).toBe(true);
    expect(result.criteria).toEqual(['AC-01']);
    expect(
      repo.listAcceptanceEvidence(first.plan.plan_id).map((entry) => entry.evidence_type),
    ).toEqual(['human', 'review', 'test']);
    expect(await readFile(join(specDir, 'STATUS.md'), 'utf8')).toContain('generated; do not edit');
    await writeFile(join(specDir, 'PLAN.md'), `${planText}\n`);
    expect((await checkBlackboardSpec(repo, repoPath, specId)).drift).toContain(
      'PLAN.md changed after approval.',
    );

    const consensus = {
      recommendation: 'Use the additive migration.',
      alternatives: ['Rebuild the table'],
      risks: [],
      cheapest_experiment: 'Run the migration test.',
      what_would_change_my_mind: 'A failed rollback test.',
    };
    const councilModels: CouncilModel[] = ['openai', 'google'].map((provider) => ({
      provider,
      modelId: `${provider}-test`,
      quotaPoolId: `${provider}-test-pool`,
      available: async () => true,
      review: async () => consensus,
    }));
    const { client, call } = await connectPlanner(
      service,
      repo,
      new CouncilService(repo, councilModels),
    );
    try {
      expect(
        await call('provider_policy_set', {
          allowed_providers: ['openai'],
          excluded_providers: [],
          preferred_order: ['openai'],
        }),
      ).toMatchObject({ allowed_providers: ['openai'] });
      expect(
        (
          await client.callTool({
            name: 'provider_policy_set',
            arguments: {
              allowed_providers: ['anthropic'],
              excluded_providers: [],
              preferred_order: [],
            },
          })
        ).isError,
      ).toBe(true);
      expect(await call('provider_policy_get', {})).toMatchObject({
        allowed_providers: ['openai'],
      });
      expect(await call('run_resume', { run_id: queuedRun.run_id })).toMatchObject({
        resumed: [queuedRun.run_id],
      });
      expect(repo.getTaskRun(queuedRun.run_id)?.state).toBe('RETRY_QUEUED');
      expect(await call('run_cancel', { run_id: queuedRun.run_id })).toMatchObject({
        cancelled: [queuedRun.run_id],
      });
      expect(repo.getTaskRun(queuedRun.run_id)?.state).toBe('CANCELLED');
      expect((await client.listTools()).tools.some((tool) => tool.name.includes('approve'))).toBe(
        false,
      );
      expect(
        await call('council_evaluate_trigger', { paths: ['packages/contracts/schema.ts'] }),
      ).toMatchObject({ suggest: true });
      expect(await call('council_status', { session_id: 'missing' })).toMatchObject({
        session: null,
        reviews: [],
      });
      const councilRun = await call<{ session_id: string; state: string }>('council_convene', {
        explicit_user_request: true,
        brief: {
          problem: 'Choose migration strategy',
          expected_results: ['safe'],
          constraints: [],
          invariants: ['compatibility'],
          evidence: ['test'],
        },
      });
      expect(councilRun.state).toBe('SYNTHESIZED');
      expect(repo.getCouncilSession(councilRun.session_id)?.state).toBe('SYNTHESIZED');
      expect(
        await call('council_resolve', {
          explicit_user_choice: true,
          session_id: councilRun.session_id,
          choice: 'Use the additive migration.',
          justification: 'The rollback test covers the principal risk.',
          memorybox_rule: {
            title: 'Prefer additive schema changes',
            body_md: 'Use additive migrations and preserve rollback paths.',
            related_paths: ['packages/storage/migrations'],
          },
        }),
      ).toMatchObject({ session_id: councilRun.session_id, choice: 'Use the additive migration.' });
      expect(repo.getCouncilSession(councilRun.session_id)?.state).toBe('RESOLVED');
      expect(repo.getCouncilResolution(councilRun.session_id)?.choice).toBe(
        'Use the additive migration.',
      );
      const proposalOutbox = repo.db
        .prepare(
          "SELECT envelope_json FROM outbox WHERE event_type='rule.proposed' ORDER BY outbox_id DESC LIMIT 1",
        )
        .get() as { envelope_json: string };
      expect(JSON.parse(proposalOutbox.envelope_json)).toMatchObject({
        event_type: 'rule.proposed',
        provenance: { origin: 'agent', integrity: 'unverified', review: 'unreviewed' },
        payload: { title: 'Prefer additive schema changes', target_state: 'proposed' },
      });
    } finally {
      await client.close();
    }
  } finally {
    handle.close();
  }
});
