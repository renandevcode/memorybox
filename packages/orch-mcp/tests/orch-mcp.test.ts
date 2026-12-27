import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PlanSpec } from '@memorybox/contracts';
import { openOrchestratorDb, OrchestratorRepository } from '@memorybox/orch-persistence';
import {
  ContextCompilerClient,
  CouncilService,
  PlanSubmissionService,
  ensureDisposableWorktree,
  isProcessAlive,
  readProcessIdentity,
  resolveWorktreesRoot,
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
let savedMemoryboxRole: string | undefined;
beforeEach(() => {
  savedMemoryboxRole = process.env.MEMORYBOX_ROLE;
  delete process.env.MEMORYBOX_ROLE;
});
afterEach(() => {
  vi.unstubAllEnvs();
  if (savedMemoryboxRole === undefined) {
    delete process.env.MEMORYBOX_ROLE;
  } else {
    process.env.MEMORYBOX_ROLE = savedMemoryboxRole;
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const tools = [
  'orch_digest',
  'orch_doctor',
  'plan_draft',
  'plan_status',
  'plan_submit',
  'plan_validate',
  'provider_policy_get',
  'run_cancel',
  'run_resume',
  'run_watch_status',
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
    const nonExecutorEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && k !== 'MEMORYBOX_ROLE') {
        nonExecutorEnv[k] = v;
      }
    }
    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [...args, '--home', home],
          env: nonExecutorEnv,
        }),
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
      // SEC-002: provider_policy_set não existe mais no MCP; a política é definida só pela config/CLI.
      repo.setProviderPolicy({
        allowedProviders: ['openai'],
        excludedProviders: [],
        preferredOrder: ['openai'],
      });
      expect(
        (await client.listTools()).tools.some((tool) => tool.name === 'provider_policy_set'),
      ).toBe(false);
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
      // SEC-002: o MCP NÃO grava a resolução; exige confirmação humana fora de banda.
      expect(
        await call('council_resolve', {
          explicit_user_choice: true,
          session_id: councilRun.session_id,
          choice: 'Use the additive migration.',
          justification: 'The rollback test covers the principal risk.',
        }),
      ).toMatchObject({
        resolved: false,
        status: 'awaiting_out_of_band_confirmation',
        approved_plan_mutated: false,
      });
      expect(repo.getCouncilSession(councilRun.session_id)?.state).toBe('SYNTHESIZED');
      // Simula a confirmação humana fora de banda (caminho do CLI `orch council resolve`).
      new CouncilService(repo, []).resolve({
        sessionId: councilRun.session_id,
        choice: 'Use the additive migration.',
        justification: 'The rollback test covers the principal risk.',
        memoryBoxRule: {
          title: 'Prefer additive schema changes',
          bodyMd: 'Use additive migrations and preserve rollback paths.',
          relatedPaths: ['packages/storage/migrations'],
        },
      });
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

it('detects repository stack in plan_draft/plan_validate (Python, Go, Node without typecheck, and unknown fail-closed)', async () => {
  const initRepoWithFiles = async (files: Record<string, string>) => {
    const repoPath = temp();
    for (const [rel, content] of Object.entries(files)) {
      const full = join(repoPath, rel);
      await mkdir(join(full, '..'), { recursive: true });
      await writeFile(full, content, 'utf8');
    }
    await runGit(repoPath, ['init', '-b', 'main']);
    await runGit(repoPath, [
      '-c',
      'user.name=Tester',
      '-c',
      'user.email=test@example.test',
      'add',
      '-A',
    ]);
    await runGit(repoPath, [
      '-c',
      'user.name=Tester',
      '-c',
      'user.email=test@example.test',
      'commit',
      '-m',
      'seed',
    ]);
    return repoPath;
  };

  const handle = openOrchestratorDb({ dbPath: join(temp(), 'state.sqlite') });
  const repo = new OrchestratorRepository(handle.db);
  const service = new PlanSubmissionService({ repo });
  const { client, call } = await connectPlanner(service, repo);

  try {
    // 1. Pure Python repo (foco.py + tests/test_foco.py, no package.json)
    const pyRepo = await initRepoWithFiles({
      'foco.py': 'def add(a, b):\n    return a + b\n',
      'tests/test_foco.py': 'from foco import add\n\ndef test_add():\n    assert add(1, 2) == 3\n',
    });
    const pyDraft = await call<{
      draft: PlanSpec;
      validation: { valid: boolean };
      available_gates: string[];
    }>('plan_draft', {
      repo_path: pyRepo,
      tasks: [
        { id: 't1', title: 'Update foco', objective: 'Update foco.py', touches_paths: ['foco.py'] },
      ],
    });
    expect(pyDraft.validation.valid).toBe(true);
    expect(pyDraft.available_gates).toContain('test');
    expect(pyDraft.available_gates).not.toContain('typecheck');
    expect(pyDraft.draft.tasks[0]?.acceptance.map((c) => c.cmd)).toEqual(['test']);
    // Explicitly requesting typecheck on a pure Python repo must fail validation
    const pyInvalid = await call<{ valid: boolean }>('plan_validate', {
      plan: {
        ...pyDraft.draft,
        tasks: [{ ...pyDraft.draft.tasks[0]!, acceptance: [{ cmd: 'typecheck', required: true }] }],
      },
    });
    expect(pyInvalid.valid).toBe(false);

    // 2. Go repo (go.mod)
    const goRepo = await initRepoWithFiles({
      'go.mod': 'module example.com/demo\n\ngo 1.22\n',
      'main.go': 'package main\nfunc main() {}\n',
    });
    const goDraft = await call<{
      draft: PlanSpec;
      validation: { valid: boolean };
      available_gates: string[];
    }>('plan_draft', {
      repo_path: goRepo,
      tasks: [
        { id: 't1', title: 'Update main', objective: 'Update main.go', touches_paths: ['main.go'] },
      ],
    });
    expect(goDraft.validation.valid).toBe(true);
    expect(goDraft.available_gates).toEqual(expect.arrayContaining(['test', 'build', 'lint']));
    expect(goDraft.available_gates).not.toContain('typecheck');
    expect(goDraft.draft.tasks[0]?.acceptance.map((c) => c.cmd)).toEqual(['test']);

    // 3. Node repo with package.json that has test but NO typecheck script
    const nodeNoTcRepo = await initRepoWithFiles({
      'package.json': JSON.stringify({ name: 'plain-node', scripts: { test: 'node --test' } }),
      'index.js': 'export const ok = true;\n',
    });
    const nodeDraft = await call<{
      draft: PlanSpec;
      validation: { valid: boolean };
      available_gates: string[];
    }>('plan_draft', {
      repo_path: nodeNoTcRepo,
      tasks: [
        {
          id: 't1',
          title: 'Update index',
          objective: 'Edit index.js',
          touches_paths: ['index.js'],
        },
      ],
    });
    expect(nodeDraft.validation.valid).toBe(true);
    expect(nodeDraft.available_gates).toContain('test');
    expect(nodeDraft.available_gates).not.toContain('typecheck');
    expect(nodeDraft.draft.tasks[0]?.acceptance.map((c) => c.cmd)).toEqual(['test']);

    // 4. Unknown non-empty stack: fail-closed when no valid check exists
    const unknownRepo = await initRepoWithFiles({
      'README.md': '# Docs only\n',
    });
    const unknownDraft = await call<{
      draft: PlanSpec;
      validation: { valid: boolean; errors: Array<{ code: string; path: string }> };
      available_gates: string[];
    }>('plan_draft', {
      repo_path: unknownRepo,
      tasks: [
        {
          id: 't1',
          title: 'Edit readme',
          objective: 'Update README',
          touches_paths: ['README.md'],
        },
      ],
    });
    expect(unknownDraft.validation.valid).toBe(false);
    expect(unknownDraft.available_gates).toEqual(['file_exists', 'grep']);
    expect(
      unknownDraft.validation.errors.some(
        (e) => e.code === 'NO_REQUIRED_ACCEPTANCE_CHECK' || e.path.includes('acceptance'),
      ),
    ).toBe(true);
  } finally {
    await client.close();
    handle.close();
  }
});

it('enforces Fase 2.2-A preflight in plan_draft and plan_submit (unborn HEAD, dirty repo, red baseline, and doctor failure)', async () => {
  const handle = openOrchestratorDb({ dbPath: join(temp(), 'state.sqlite') });
  const repo = new OrchestratorRepository(handle.db);
  let doctorOk = true;
  const service = new PlanSubmissionService({
    repo,
    preflightChecker: () => ({
      ok: doctorOk,
      checked_at: new Date().toISOString(),
      user: 'tester',
      effective_path: '/usr/bin',
      checks: doctorOk
        ? [{ id: 'bwrap', status: 'pass', message: 'ok' }]
        : [{ id: 'codex', status: 'fail', message: 'codex missing', remediation: 'install codex' }],
      summary: doctorOk ? 'orch doctor OK' : 'orch doctor FALHOU (1 erro(s): codex)',
    }),
  });
  const { client, call } = await connectPlanner(service, repo);

  try {
    // 1. Unborn HEAD -> plan_draft offers safe initial commit proposal instead of crashing
    const unbornRepo = temp();
    await runGit(unbornRepo, ['init', '-b', 'main']);
    await writeFile(join(unbornRepo, 'foco.py'), 'def add(a, b):\n    return a + b\n', 'utf8');
    await mkdir(join(unbornRepo, 'tests'), { recursive: true });
    await writeFile(
      join(unbornRepo, 'tests', 'test_foco.py'),
      'import unittest\nfrom foco import add\n\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(1, 2), 3)\n',
      'utf8',
    );
    const unbornDraft = await call<{
      validation: { valid: boolean; errors: Array<{ code: string }> };
      preflight?: { hasHead: boolean; initialCommitProposal?: { safeToCommit: boolean } };
    }>('plan_draft', {
      repo_path: unbornRepo,
      tasks: [
        { id: 't1', title: 'Edit foco', objective: 'Update foco.py', touches_paths: ['foco.py'] },
      ],
    });
    expect(unbornDraft.validation.valid).toBe(false);
    expect(unbornDraft.validation.errors.some((e) => e.code === 'REPO_MISSING_HEAD')).toBe(true);
    expect(unbornDraft.preflight?.hasHead).toBe(false);
    expect(unbornDraft.preflight?.initialCommitProposal?.safeToCommit).toBe(true);

    // Passing create_initial_commit: true creates safe initial commit and drafts cleanly
    const committedDraft = await call<{
      draft: PlanSpec;
      validation: { valid: boolean };
      resolved_base_sha: string;
    }>('plan_draft', {
      repo_path: unbornRepo,
      create_initial_commit: true,
      tasks: [
        { id: 't1', title: 'Edit foco', objective: 'Update foco.py', touches_paths: ['foco.py'] },
      ],
    });
    expect(committedDraft.validation.valid).toBe(true);
    expect(committedDraft.resolved_base_sha).toMatch(/^[0-9a-f]{40}$/);

    // 2. Dirty repo -> plan_submit blocks with PREFLIGHT_UNCOMMITTED_CHANGES unless acknowledged
    await writeFile(join(unbornRepo, 'foco.py'), 'def add(a, b):\n    return a + b + 1\n', 'utf8');
    const dirtySubmit = await call<{ status: string; code: string }>('plan_submit', {
      plan: committedDraft.draft,
    });
    expect(dirtySubmit).toMatchObject({
      status: 'REJECTED',
      code: 'PREFLIGHT_UNCOMMITTED_CHANGES',
    });

    // Clean repo back up, then test failing doctor preflight
    await runGit(unbornRepo, ['checkout', '--', 'foco.py']);
    doctorOk = false;
    const doctorBlocked = await call<{ status: string; code: string }>('plan_submit', {
      plan: committedDraft.draft,
    });
    expect(doctorBlocked).toMatchObject({ status: 'REJECTED', code: 'PREFLIGHT_FAILED' });

    // Restore doctor -> red baseline commit must block with PREFLIGHT_BASELINE_FAILED
    doctorOk = true;
    await writeFile(
      join(unbornRepo, 'tests', 'test_foco.py'),
      'import unittest\n\nclass T(unittest.TestCase):\n    def test_broken(self):\n        self.assertEqual(1, 2)\n',
      'utf8',
    );
    await runGit(unbornRepo, ['add', '-A']);
    await runGit(unbornRepo, [
      '-c',
      'user.name=Tester',
      '-c',
      'user.email=test@example.test',
      'commit',
      '-m',
      'break baseline',
    ]);
    const redDraft = await call<{ draft: PlanSpec; validation: { valid: boolean } }>('plan_draft', {
      repo_path: unbornRepo,
      tasks: [
        { id: 't1', title: 'Edit foco', objective: 'Update foco.py', touches_paths: ['foco.py'] },
      ],
    });
    expect(redDraft.validation.valid).toBe(true);
    const redSubmit = await call<{ status: string; code: string }>('plan_submit', {
      plan: redDraft.draft,
    });
    expect(redSubmit).toMatchObject({
      status: 'REJECTED',
      code: 'PREFLIGHT_BASELINE_FAILED',
    });
  } finally {
    await client.close();
    handle.close();
  }
}, 20_000);

it('drafts, validates, approves, and projects sequential cards (#1..#N) with up to 3 anticipated questions', async () => {
  const repoPath = temp();
  await writeFile(join(repoPath, 'foco.py'), 'def ok():\n    return True\n', 'utf8');
  await mkdir(join(repoPath, 'tests'), { recursive: true });
  await writeFile(
    join(repoPath, 'tests', 'test_foco.py'),
    'import unittest\nfrom foco import ok\n\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertTrue(ok())\n',
    'utf8',
  );
  await runGit(repoPath, ['init', '-b', 'main']);
  await runGit(repoPath, ['add', '-A']);
  await runGit(repoPath, [
    '-c',
    'user.name=Tester',
    '-c',
    'user.email=test@example.test',
    'commit',
    '-m',
    'seed',
  ]);

  const handle = openOrchestratorDb({ dbPath: join(temp(), 'state.sqlite') });
  const repo = new OrchestratorRepository(handle.db);
  const service = new PlanSubmissionService({ repo });
  const { client, call } = await connectPlanner(service, repo);

  try {
    // 1. Rejects card without verifiable done_when
    const noDoneWhen = await call<{
      validation: { valid: boolean; errors: Array<{ code: string }> };
    }>('plan_draft', {
      repo_path: repoPath,
      cards: [
        { title: 'Sem gate', goal: 'Editar foco', touches_paths: ['foco.py'], done_when: [] },
      ],
    });
    expect(noDoneWhen.validation.valid).toBe(false);
    expect(
      noDoneWhen.validation.errors.some((e) => e.code === 'CARD_MISSING_VERIFIABLE_DONE_WHEN'),
    ).toBe(true);

    // 2. Rejects cycle in depends_on
    const cyclic = await call<{
      validation: { valid: boolean; errors: Array<{ code: string }> };
    }>('plan_draft', {
      repo_path: repoPath,
      cards: [
        {
          card_number: 1,
          title: 'Card 1',
          goal: 'A',
          depends_on: ['#2'],
          touches_paths: ['foco.py'],
          done_when: [{ cmd: 'test', required: true }],
        },
        {
          card_number: 2,
          title: 'Card 2',
          goal: 'B',
          depends_on: ['#1'],
          touches_paths: ['tests/test_foco.py'],
          done_when: [{ cmd: 'test', required: true }],
        },
      ],
    });
    expect(cyclic.validation.valid).toBe(false);
    expect(cyclic.validation.errors.some((e) => e.code === 'CARD_DEPENDENCY_CYCLE')).toBe(true);

    // 3. Rejects > 3 anticipated questions
    const tooManyQ = await call<{
      validation: { valid: boolean; errors: Array<{ code: string }> };
    }>('plan_draft', {
      repo_path: repoPath,
      anticipated_questions: [
        { question: 'Q1', suggested_default: 'D1' },
        { question: 'Q2', suggested_default: 'D2' },
        { question: 'Q3', suggested_default: 'D3' },
        { question: 'Q4', suggested_default: 'D4' },
      ],
      cards: [
        {
          title: 'Card 1',
          goal: 'A',
          touches_paths: ['foco.py'],
          done_when: [{ cmd: 'test', required: true }],
        },
      ],
    });
    expect(tooManyQ.validation.valid).toBe(false);
    expect(tooManyQ.validation.errors[0]?.code).toBe('TOO_MANY_ANTICIPATED_QUESTIONS');

    // 4. Valid sequential cards + 2 anticipated questions -> submit -> approve -> plan_status board
    const validDraft = await call<{ draft: PlanSpec; validation: { valid: boolean } }>(
      'plan_draft',
      {
        repo_path: repoPath,
        plan_id: 'plan-mcp-cards',
        anticipated_questions: [
          { question: 'Usar formato curto de saída?', suggested_default: 'Sim' },
          { question: 'Manter CLI compatível?', suggested_default: 'Sim', answer: 'Sim, estrito' },
        ],
        cards: [
          {
            card_number: 1,
            title: 'Adicionar soma',
            goal: 'Criar soma em foco.py',
            touches_paths: ['foco.py'],
            out_of_scope: 'Não alterar testes ainda',
            budget: { max_minutes: 10, max_attempts: 2 },
            done_when: [{ cmd: 'test', required: true }],
          },
          {
            card_number: 2,
            title: 'Cobrir soma com testes',
            goal: 'Adicionar testes em tests/test_foco.py',
            depends_on: ['#1'],
            touches_paths: ['tests/test_foco.py'],
            done_when: [{ cmd: 'test', required: true }],
          },
        ],
      },
    );
    expect(validDraft.validation.valid).toBe(true);

    const submitted = await call<{
      status: string;
      challenge: { challenge_id: string };
    }>('plan_submit', { plan: validDraft.draft });
    expect(submitted.status).toBe('AWAITING_OUT_OF_BAND_APPROVAL');

    repo.recordPlanApprovalCardSent({
      challengeId: submitted.challenge.challenge_id,
      chatId: '1',
      messageId: 99,
    });
    const approved = repo.approveAndActivatePlanChallengeCas({
      challengeId: submitted.challenge.challenge_id,
      approvedBy: 'user',
      humanMessageId: '99',
    });
    expect(approved.applied).toBe(true);

    const status = await call<{
      cards: Array<{ card_number: number; title: string; status: string }>;
      anticipated_questions: Array<{ question_index: number; chosen_answer: string }>;
      board_markdown: string;
    }>('plan_status', { plan_id: 'plan-mcp-cards' });
    expect(status.cards).toHaveLength(2);
    expect(status.cards[0]).toMatchObject({
      card_number: 1,
      title: 'Adicionar soma',
      status: 'todo',
    });
    expect(status.anticipated_questions).toHaveLength(2);
    expect(status.anticipated_questions[1]?.chosen_answer).toBe('Sim, estrito');
    expect(status.board_markdown).toContain('- [ ] #1 Adicionar soma');
    expect(status.board_markdown).toContain('- [ ] #2 Cobrir soma com testes');

    // 5. MCP run_watch_status returns the exact same deterministic PT-BR watch panel as orch watch
    const watchFull = await call<{
      has_plan: boolean;
      plan_id: string;
      progress: { bar: string };
      action_line: string;
      summary: string;
      text: string;
      short_line: string;
    }>('run_watch_status', { plan_id: 'plan-mcp-cards' });
    expect(watchFull.has_plan).toBe(true);
    expect(watchFull.plan_id).toBe('plan-mcp-cards');
    expect(watchFull.progress.bar).toBe('[░░] 0/2 cards (0%)');
    expect(watchFull.action_line).toBe('Você não precisa fazer nada.');
    expect(watchFull.summary).toBe(watchFull.text);

    const watchShort = await call<{ summary: string; short_line: string }>('run_watch_status', {
      plan_id: 'plan-mcp-cards',
      short: true,
    });
    expect(watchShort.summary).toBe(watchShort.short_line);
  } finally {
    await client.close();
    handle.close();
  }
}, 20_000);

it('returns structured Council output (recommendation, strongest objection, proposed card diff) without mutating approved plans', async () => {
  const handle = openOrchestratorDb({ dbPath: join(temp(), 'state.sqlite') });
  const repo = new OrchestratorRepository(handle.db);
  const service = new PlanSubmissionService({ repo });

  const planSpec: PlanSpec = {
    schema_version: 1,
    plan_id: 'plan-approved-immutable',
    version: 1,
    repo_path: '/tmp/immutable-repo',
    base_ref: 'main',
    base_sha: 'a'.repeat(40),
    constraints: [],
    authorized_effects: [],
    tasks: [
      {
        id: 'c1',
        title: 'Card original',
        objective: 'Manter plano intacto',
        non_goals: [],
        depends_on: [],
        touches_paths: ['src/app.ts'],
        forbidden_paths: [],
        acceptance: [{ cmd: 'typecheck', required: true }],
        authorized_effects: [],
        max_repair_attempts: 2,
        max_wall_minutes: 10,
        max_idle_minutes: 5,
        max_model_calls: 6,
      },
    ],
  };
  const lint = service.validate(planSpec);
  repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks);
  const beforeSpecHash = repo.getPlan('plan-approved-immutable')?.spec_hash;

  const council = new CouncilService(
    repo,
    [
      {
        provider: 'openai',
        modelId: 'gpt-5.3-codex',
        quotaPoolId: 'openai:codex',
        available: async () => true,
        review: async () => ({
          recommendation: 'Dividir card #1 em migração e código',
          alternatives: ['Manter em 1 card'],
          risks: [
            {
              severity: 'high',
              statement: 'Misturar schema e runtime dificulta rollback',
              evidence: 'packages/orch-persistence/src/migrations.ts',
            },
          ],
          cheapest_experiment: 'Rodar teste de upgrade v6->v14',
          what_would_change_my_mind: 'Se não houver mudança de tabela',
          proposed_card_diff: [
            {
              action: 'add',
              card_ref: '#2',
              summary: 'Separar migration de lógica de runtime',
            },
          ],
        }),
      },
    ],
    () => false,
  );

  const { client, call } = await connectPlanner(service, repo, council);

  try {
    const convened = await call<{
      session_id: string;
      state: string;
      recommendation: string;
      strongest_objection: { severity: string; statement: string };
      proposed_card_diff: Array<{ action: string; card_ref: string; summary: string }>;
      requires_explicit_confirmation: boolean;
      applies_to_approved_plan_automatically: boolean;
    }>('council_convene', {
      explicit_user_request: true,
      brief: {
        problem: 'Separar migration do card #1?',
        expected_results: ['Rollback limpo'],
        constraints: [],
        invariants: ['ADR-001'],
        evidence: ['packages/orch-persistence/src/migrations.ts'],
      },
    });
    expect(convened.state).toBe('SYNTHESIZED');
    expect(convened.recommendation).toBe('Dividir card #1 em migração e código');
    expect(convened.strongest_objection).toMatchObject({
      severity: 'high',
      statement: 'Misturar schema e runtime dificulta rollback',
    });
    expect(convened.proposed_card_diff).toEqual([
      {
        action: 'add',
        card_ref: '#2',
        summary: 'Separar migration de lógica de runtime',
      },
    ]);
    expect(convened.requires_explicit_confirmation).toBe(true);
    expect(convened.applies_to_approved_plan_automatically).toBe(false);

    const resolved = await call<{
      approved_plan_mutated: boolean;
      requires_explicit_plan_confirmation: boolean;
    }>('council_resolve', {
      explicit_user_choice: true,
      session_id: convened.session_id,
      choice: 'Dividir em 2 cards',
      justification: 'Facilita rollback',
    });
    expect(resolved.approved_plan_mutated).toBe(false);
    expect(resolved.requires_explicit_plan_confirmation).toBe(true);

    // Approved plan in SQLite MUST remain untouched!
    expect(repo.getPlan('plan-approved-immutable')?.spec_hash).toBe(beforeSpecHash);
    expect(repo.listPlanCards('plan-approved-immutable')).toHaveLength(1);
  } finally {
    await client.close();
    handle.close();
  }
});

it('rejects plan_submit with PREFLIGHT_NO_ELIGIBLE_WORKERS before creating a Telegram challenge when policy.json + provider_policy leave no exogenous Maker/Checker pair', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-mcp-workers-preflight-'));
  roots.push(dir);
  const home = join(dir, 'orch-home');
  const repoPath = join(dir, 'repo');
  await mkdir(home, { recursive: true });
  await mkdir(repoPath, { recursive: true });

  await writeFile(
    join(repoPath, 'package.json'),
    JSON.stringify({ name: 'demo', scripts: { test: 'node -e "process.exit(0)"' } }),
    'utf8',
  );
  await runGit(repoPath, ['init', '-b', 'main']);
  await runGit(repoPath, ['-c', 'user.name=T', '-c', 'user.email=t@e.org', 'add', 'package.json']);
  await runGit(repoPath, ['-c', 'user.name=T', '-c', 'user.email=t@e.org', 'commit', '-m', 'init']);

  // Policy only configures codex (openai) as Maker
  await writeFile(
    join(home, 'policy.json'),
    JSON.stringify({
      version: 2,
      makers: [{ adapter: 'codex' }],
      checkers: [{ adapter: 'agy' }, { adapter: 'codex' }],
    }),
    'utf8',
  );

  const handle = openOrchestratorDb({ dbPath: join(home, 'state.sqlite') });
  const repo = new OrchestratorRepository(handle.db);
  // Active provider_policy excludes openai -> zero eligible Makers!
  repo.setProviderPolicy({
    allowedProviders: ['google', 'anthropic'],
    excludedProviders: ['openai'],
    preferredOrder: ['google', 'anthropic'],
  });

  const service = new PlanSubmissionService({
    repo,
    orchestratorHome: home,
    runBaselineGate: false,
  });
  const { client, call } = await connectPlanner(service, repo);
  try {
    const drafted = await call<{ draft: Record<string, unknown> }>('plan_draft', {
      plan_id: 'plan-no-workers',
      repo_path: repoPath,
      tasks: [
        {
          id: 't1',
          title: 'Simple edit',
          objective: 'Edit file',
          touches_paths: ['package.json'],
          acceptance: [{ cmd: 'test', required: true }],
        },
      ],
    });

    const rejected = await call<{
      status: string;
      code: string;
      message: string;
      preflight?: { workers?: { ok: boolean; eligiblePairs: unknown[] } };
    }>('plan_submit', { plan: drafted.draft });
    expect(rejected).toMatchObject({
      status: 'REJECTED',
      code: 'PREFLIGHT_NO_ELIGIBLE_WORKERS',
    });
    expect(rejected.preflight?.workers?.ok).toBe(false);
    expect(rejected.preflight?.workers?.eligiblePairs).toEqual([]);
    // Must NOT create any Telegram approval challenge when preflight fails
    expect(repo.listPlanApprovalChallenges({ planId: 'plan-no-workers' })).toHaveLength(0);

    // Same-provider policy (agy Maker + agy Checker only) still fails closed (SEC-006)
    await writeFile(
      join(home, 'policy.json'),
      JSON.stringify({
        version: 2,
        makers: [{ adapter: 'agy' }],
        checkers: [{ adapter: 'agy' }],
      }),
      'utf8',
    );
    const sameProviderRejected = await call<{ status: string; code: string }>('plan_submit', {
      plan: drafted.draft,
    });
    expect(sameProviderRejected).toMatchObject({
      status: 'REJECTED',
      code: 'PREFLIGHT_NO_ELIGIBLE_WORKERS',
    });

    // Adding agy Maker + claude exogenous Checker passes preflight under google+anthropic policy
    await writeFile(
      join(home, 'policy.json'),
      JSON.stringify({
        version: 2,
        makers: [{ adapter: 'agy' }, { adapter: 'codex' }, { adapter: 'claude' }],
        checkers: [{ adapter: 'claude' }, { adapter: 'agy' }, { adapter: 'codex' }],
      }),
      'utf8',
    );
    const submitted = await call<{
      status: string;
      challenge: { challenge_id: string };
    }>('plan_submit', { plan: drafted.draft });
    expect(submitted.status).toBe('AWAITING_OUT_OF_BAND_APPROVAL');
    expect(submitted.challenge.challenge_id).toBeTruthy();

    // Restricting provider_policy to 1 provider (google only):
    // - default exogenous plan fails preflight with PREFLIGHT_NO_ELIGIBLE_WORKERS
    // - explicit opt-in checker_mode: 'same_provider_clean_session' passes preflight
    repo.setProviderPolicy({
      allowedProviders: ['google'],
      excludedProviders: ['openai', 'anthropic'],
      preferredOrder: ['google'],
    });
    const singleProviderExogenousRejected = await call<{ status: string; code: string }>(
      'plan_submit',
      { plan: drafted.draft },
    );
    expect(singleProviderExogenousRejected).toMatchObject({
      status: 'REJECTED',
      code: 'PREFLIGHT_NO_ELIGIBLE_WORKERS',
    });

    const singleProviderDraft = await call<{ draft: Record<string, unknown> }>('plan_draft', {
      plan_id: 'plan-single-provider-opt-in',
      repo_path: repoPath,
      checker_mode: 'same_provider_clean_session',
      tasks: [
        {
          id: 't1',
          title: 'Simple edit',
          objective: 'Edit file',
          touches_paths: ['package.json'],
          acceptance: [{ cmd: 'test', required: true }],
        },
      ],
    });
    const singleProviderSubmitted = await call<{
      status: string;
      challenge: { challenge_id: string };
    }>('plan_submit', { plan: singleProviderDraft.draft });
    expect(singleProviderSubmitted.status).toBe('AWAITING_OUT_OF_BAND_APPROVAL');
    expect(singleProviderSubmitted.challenge.challenge_id).toBeTruthy();
  } finally {
    await client.close();
    handle.close();
  }
});

it('run_cancel via MCP terminates active child processes, reconciles run state, and prunes disposable worktree like CLI orch cancel', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orch-mcp-cancel-active-'));
  roots.push(root);
  const repoPath = join(root, 'repo');
  const orchHome = join(root, '.orchestrator');
  await mkdir(repoPath, { recursive: true });
  await mkdir(orchHome, { recursive: true });
  await writeFile(join(repoPath, 'seed.txt'), 'seed\n', 'utf8');
  await runGit(repoPath, ['init', '-b', 'main']);
  await runGit(repoPath, ['config', 'user.name', 'Test']);
  await runGit(repoPath, ['config', 'user.email', 'test@memorybox.local']);
  await runGit(repoPath, ['add', '-A']);
  await runGit(repoPath, ['commit', '-m', 'seed']);
  const baseSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();

  const handle = openOrchestratorDb({ dbPath: join(orchHome, 'state.sqlite') });
  const repo = new OrchestratorRepository(handle.db);
  const service = new PlanSubmissionService({ repo, orchestratorHome: orchHome });
  const { client, call } = await connectPlanner(service, repo, undefined, orchHome);

  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    detached: true,
    stdio: 'ignore',
  });
  try {
    const pid = sleeper.pid!;
    const procIdentity = readProcessIdentity(pid);
    const plan: PlanSpec = {
      schema_version: 1,
      plan_id: 'plan-mcp-cancel-active',
      version: 1,
      repo_path: repoPath,
      base_ref: 'main',
      base_sha: baseSha,
      constraints: [],
      authorized_effects: [],
      tasks: [
        {
          id: 't1',
          title: 'Active task',
          objective: 'Cancel while active',
          non_goals: [],
          depends_on: [],
          touches_paths: ['seed.txt'],
          forbidden_paths: [],
          acceptance: [{ cmd: 'file_exists', args: { path: 'seed.txt' }, required: true }],
          authorized_effects: [],
          max_repair_attempts: 1,
          max_wall_minutes: 5,
          max_idle_minutes: 2,
          max_model_calls: 3,
        },
      ],
    };
    const run = repo.importPlan(plan, `sha256:${'a'.repeat(64)}`, []).runs[0]!;
    const wt = join(resolveWorktreesRoot(orchHome), run.run_id);
    await ensureDisposableWorktree({ repoPath, worktreePath: wt, baseSha });

    const { lease } = repo.acquireLease({ runId: run.run_id, holderId: 'mcp-test' });
    repo.transitionTaskRun({
      runId: run.run_id,
      toState: 'PREPARING',
      expectedFencingToken: lease.fencing_token,
      eventType: 'run.started',
      updates: { worktree_path: wt },
    });
    repo.transitionTaskRun({
      runId: run.run_id,
      toState: 'EXECUTING',
      expectedFencingToken: lease.fencing_token,
      eventType: 'attempt.started',
    });
    const att = repo.createAttempt({
      runId: run.run_id,
      role: 'maker',
      expectedFencingToken: lease.fencing_token,
    });
    repo.recordExecutionSpawned({
      attemptId: att.attempt_id,
      runId: run.run_id,
      provider: 'agy',
      billingMode: 'subscription',
      pid,
      pgid: procIdentity?.pgid ?? pid,
      procStartTime: procIdentity?.procStartTime ?? null,
    });

    const cancelRes = await call<{
      cancelled: string[];
      terminated_executions: number;
      cleaned_worktrees: number;
    }>('run_cancel', { run_id: run.run_id });

    expect(cancelRes).toEqual({
      cancelled: [run.run_id],
      terminated_executions: 1,
      cleaned_worktrees: 1,
    });
    expect(repo.getTaskRun(run.run_id)?.state).toBe('CANCELLED');
    expect(isProcessAlive(pid)).toBe(false);
    expect(existsSync(wt)).toBe(false);
    const wtList = (await runGit(repoPath, ['worktree', 'list', '--porcelain'])).stdout;
    expect(wtList.match(/^worktree /gm)?.length).toBe(1);
  } finally {
    try {
      if (sleeper.pid !== undefined) process.kill(-sleeper.pid, 'SIGKILL');
    } catch {
      // Already terminated
    }
    await client.close();
    handle.close();
  }
});

it('exposes read-only orch_doctor tool with repo_path preflight, CLI text formatting, and secret redaction', async () => {
  const root = temp();
  const orchHome = join(root, '.orchestrator');
  await mkdir(orchHome, { recursive: true });
  const handle = openOrchestratorDb({ dbPath: join(orchHome, 'state.sqlite') });
  const repo = new OrchestratorRepository(handle.db);
  const service = new PlanSubmissionService({ repo, orchestratorHome: orchHome });

  const secretGithub = 'ghp_1234567890abcdef1234567890abcdef1234';
  const secretOpenAi = 'sk-proj-abcdefghijklmnopqrstuvwxyz1234567890';
  const receivedCalls: Array<{ orchestratorHome?: string; socketPath?: string }> = [];
  let includeSecretInReport = false;

  const { client, call } = await connectPlanner(
    service,
    repo,
    undefined,
    orchHome,
    async (options) => {
      receivedCalls.push({
        orchestratorHome: options.orchestratorHome,
        socketPath: options.socketPath,
      });
      return {
        ok: true,
        checked_at: '2026-12-26T18:00:00.000Z',
        user: 'tester',
        effective_path: includeSecretInReport
          ? `/usr/bin:Authorization: Bearer ${secretOpenAi}`
          : '/usr/bin',
        checks: [
          {
            id: 'bwrap',
            status: 'pass',
            message: includeSecretInReport
              ? `bwrap ok token=${secretGithub}`
              : 'bwrap disponível e funcional',
            ...(includeSecretInReport
              ? { remediation: `export OPENAI_API_KEY=${secretOpenAi}` }
              : {}),
          },
        ],
        summary: includeSecretInReport
          ? `orch doctor OK (${secretGithub})`
          : 'orch doctor OK (1/1 sondas verdes)',
      };
    },
  );

  try {
    // 1. Read-only contract metadata in tools/list
    const listed = await client.listTools();
    const doctorTool = listed.tools.find((t) => t.name === 'orch_doctor');
    expect(doctorTool).toBeDefined();
    expect(doctorTool?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });

    // 2. Basic execution forwards orchestratorHome and socket_path, includes formatted CLI text
    const basic = await call<{
      ok: boolean;
      summary: string;
      checks: Array<{ id: string; status: string; message: string }>;
      text?: string;
    }>('orch_doctor', { socket_path: '/tmp/custom-memorybox.sock' });
    expect(basic.ok).toBe(true);
    expect(basic.checks).toHaveLength(1);
    expect(basic.text).toContain('orch doctor OK (1/1 sondas verdes)');
    expect(basic.text).toContain('[OK] bwrap: bwrap disponível e funcional');
    expect(receivedCalls[0]).toEqual({
      orchestratorHome: orchHome,
      socketPath: '/tmp/custom-memorybox.sock',
    });

    // 3. include_text: false omits formatted text
    const noText = await call<{ ok: boolean; text?: string }>('orch_doctor', {
      include_text: false,
    });
    expect(noText.ok).toBe(true);
    expect(noText.text).toBeUndefined();

    // 4. repo_path: clean Git repo -> repo_head pass + repo_clean pass
    const cleanRepo = join(root, 'clean-repo');
    await mkdir(cleanRepo, { recursive: true });
    await writeFile(join(cleanRepo, 'README.md'), '# Clean\n', 'utf8');
    await runGit(cleanRepo, ['init', '-b', 'main']);
    await runGit(cleanRepo, ['add', '-A']);
    await runGit(cleanRepo, [
      '-c',
      'user.name=Tester',
      '-c',
      'user.email=test@example.test',
      'commit',
      '-m',
      'init',
    ]);
    const headBefore = (await runGit(cleanRepo, ['rev-parse', 'HEAD'])).stdout.trim();

    const cleanReport = await call<{
      ok: boolean;
      checks: Array<{ id: string; status: string; message: string }>;
      text?: string;
    }>('orch_doctor', { repo_path: cleanRepo });
    expect(cleanReport.ok).toBe(true);
    expect(cleanReport.checks.find((c) => c.id === 'repo_head')?.status).toBe('pass');
    expect(cleanReport.checks.find((c) => c.id === 'repo_clean')?.status).toBe('pass');
    expect(cleanReport.text).toContain('[OK] repo_head:');
    expect(cleanReport.text).toContain('[OK] repo_clean:');

    // 5. repo_path: dirty Git repo -> repo_clean warn (still ok: true)
    await writeFile(join(cleanRepo, 'README.md'), '# Dirty\n', 'utf8');
    const dirtyReport = await call<{
      ok: boolean;
      checks: Array<{ id: string; status: string; message: string }>;
      text?: string;
    }>('orch_doctor', { repo_path: cleanRepo });
    expect(dirtyReport.ok).toBe(true);
    expect(dirtyReport.checks.find((c) => c.id === 'repo_clean')?.status).toBe('warn');
    expect(dirtyReport.text).toContain('[AVISO] repo_clean:');

    // 6. repo_path: unborn Git repo (no HEAD) -> repo_head fail (ok: false, no commit created)
    const unbornRepo = join(root, 'unborn-repo');
    await mkdir(unbornRepo, { recursive: true });
    await writeFile(join(unbornRepo, 'file.txt'), 'hello\n', 'utf8');
    await runGit(unbornRepo, ['init', '-b', 'main']);
    const unbornResponse = await client.callTool({
      name: 'orch_doctor',
      arguments: { repo_path: unbornRepo },
    });
    expect(unbornResponse.isError).toBe(false);
    const unbornContent = unbornResponse.content;
    if (!Array.isArray(unbornContent) || unbornContent[0]?.type !== 'text') {
      throw new Error('Expected text content from orch_doctor');
    }
    const unbornReport = JSON.parse(unbornContent[0].text) as {
      ok: boolean;
      checks: Array<{ id: string; status: string }>;
      text?: string;
    };
    expect(unbornReport.ok).toBe(false);
    expect(unbornReport.checks.find((c) => c.id === 'repo_head')?.status).toBe('fail');
    expect(unbornReport.text).toContain('[FALHA] repo_head:');
    expect(
      (await runGit(unbornRepo, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true }))
        .exitCode,
    ).not.toBe(0);

    // 7. repo_path: non-git directory -> repo_git fail
    const nonGitDir = join(root, 'not-a-repo');
    await mkdir(nonGitDir, { recursive: true });
    const nonGitReport = await call<{
      ok: boolean;
      checks: Array<{ id: string; status: string }>;
    }>('orch_doctor', { repo_path: nonGitDir });
    expect(nonGitReport.ok).toBe(false);
    expect(nonGitReport.checks.find((c) => c.id === 'repo_git')?.status).toBe('fail');

    // 8. Secret redaction: raw secrets never appear in structured payload or CLI text
    includeSecretInReport = true;
    const redactedResponse = await client.callTool({
      name: 'orch_doctor',
      arguments: {},
    });
    const rawSerialized = JSON.stringify(redactedResponse);
    expect(rawSerialized).not.toContain(secretGithub);
    expect(rawSerialized).not.toContain(secretOpenAi);

    // 9. Strict Zod schema rejects unknown fields and redacts secrets in validation errors
    const invalidResponse = await client.callTool({
      name: 'orch_doctor',
      arguments: { [secretGithub]: true },
    });
    expect(invalidResponse.isError).toBe(true);
    expect(JSON.stringify(invalidResponse)).not.toContain(secretGithub);

    // 10. Read-only contract: no SQLite rows or Git commits mutated
    expect((await runGit(cleanRepo, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(headBefore);
    expect(repo.listPlans()).toHaveLength(0);
    expect(repo.listTaskRuns()).toHaveLength(0);
    expect(repo.listPlanApprovalChallenges()).toHaveLength(0);
  } finally {
    await client.close();
    handle.close();
  }
});

it('exposes read-only orch_digest with optional plan_id and since filters, strict ISO validation, redaction, and repo-unavailable handling', async () => {
  const root = temp();
  const handle = openOrchestratorDb({ dbPath: join(root, 'state.sqlite') });
  const repo = new OrchestratorRepository(handle.db);
  const service = new PlanSubmissionService({ repo });

  const makePlan = (planId: string, taskId: string): PlanSpec => ({
    schema_version: 1,
    plan_id: planId,
    version: 1,
    repo_path: '/tmp/digest-demo-repo',
    base_ref: 'main',
    base_sha: 'a'.repeat(40),
    constraints: [],
    authorized_effects: [],
    tasks: [
      {
        id: taskId,
        title: `Task ${taskId}`,
        objective: `Execute ${taskId}`,
        non_goals: [],
        depends_on: [],
        touches_paths: ['src/index.ts'],
        forbidden_paths: [],
        acceptance: [{ cmd: 'typecheck', required: true }],
        authorized_effects: [],
        max_repair_attempts: 2,
        max_wall_minutes: 10,
        max_idle_minutes: 5,
        max_model_calls: 6,
      },
    ],
  });

  const secretGithub = 'ghp_1234567890abcdef1234567890abcdef1234';
  const secretOpenAi = 'sk-proj-abcdefghijklmnopqrstuvwxyz1234567890';

  const lintA = service.validate(makePlan('plan-digest-a', 'task-a'));
  const runA = repo.importPlan(lintA.plan!, lintA.spec_hash!, lintA.task_risks).runs[0]!;
  repo.transitionTaskRun({
    runId: runA.run_id,
    toState: 'BLOCKED_ON_HUMAN',
    eventType: 'test.blocked_secret',
    eventPayload: {},
    updates: { blocked_reason: `Auth failure with token=${secretGithub} and ${secretOpenAi}` },
  });
  // Backdate plan A run so `since` filter can isolate plan B cleanly
  repo.db
    .prepare('UPDATE task_runs SET created_at = ?, updated_at = ? WHERE run_id = ?')
    .run('2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', runA.run_id);

  const lintB = service.validate(makePlan('plan-digest-b', 'task-b'));
  const runB = repo.importPlan(lintB.plan!, lintB.spec_hash!, lintB.task_risks).runs[0]!;
  repo.db
    .prepare('UPDATE task_runs SET created_at = ?, updated_at = ? WHERE run_id = ?')
    .run('2026-06-15T12:00:00.000Z', '2026-06-15T12:00:00.000Z', runB.run_id);

  const outboxBefore = (
    repo.db.prepare('SELECT COUNT(*) AS count FROM outbox').get() as { count: number }
  ).count;

  const { client, call } = await connectPlanner(service, repo);
  try {
    // 1. Read-only contract metadata in tools/list
    const listed = await client.listTools();
    const digestTool = listed.tools.find((t) => t.name === 'orch_digest');
    expect(digestTool).toBeDefined();
    expect(digestTool?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });

    // 2. Unfiltered digest returns both plans + formatted CLI text with secrets redacted
    const allRawResponse = await client.callTool({ name: 'orch_digest', arguments: {} });
    expect(allRawResponse.isError).toBe(false);
    const allSerialized = JSON.stringify(allRawResponse);
    expect(allSerialized).not.toContain(secretGithub);
    expect(allSerialized).not.toContain(secretOpenAi);

    const allDigest = await call<{
      plan_id: string | null;
      since_iso: string | null;
      summary: { total_runs: number; blocked_on_human: number; queued: number };
      attention_tasks: Array<{ plan_id: string; task_id: string; blocked_reason: string | null }>;
      text?: string;
    }>('orch_digest', {});
    expect(allDigest.plan_id).toBeNull();
    expect(allDigest.since_iso).toBeNull();
    expect(allDigest.summary.total_runs).toBe(2);
    expect(allDigest.summary.blocked_on_human).toBe(1);
    expect(allDigest.summary.queued).toBe(1);
    expect(allDigest.attention_tasks[0]?.blocked_reason).not.toContain(secretGithub);
    expect(allDigest.attention_tasks[0]?.blocked_reason).not.toContain(secretOpenAi);
    expect(allDigest.text).toContain('=== Morning Digest (all plans) ===');
    expect(allDigest.text).not.toContain(secretGithub);
    expect(allDigest.text).not.toContain(secretOpenAi);

    // 3. include_text: false omits formatted text
    const noText = await call<{ summary: { total_runs: number }; text?: string }>('orch_digest', {
      include_text: false,
    });
    expect(noText.summary.total_runs).toBe(2);
    expect(noText.text).toBeUndefined();

    // 4. Filter by plan_id isolates only that plan
    const planADigest = await call<{
      plan_id: string | null;
      summary: { total_runs: number; blocked_on_human: number };
      text?: string;
    }>('orch_digest', { plan_id: 'plan-digest-a' });
    expect(planADigest.plan_id).toBe('plan-digest-a');
    expect(planADigest.summary.total_runs).toBe(1);
    expect(planADigest.summary.blocked_on_human).toBe(1);
    expect(planADigest.text).toContain('plan=plan-digest-a');

    // 5. Filter by since (ISO UTC) isolates only newer runs
    const sinceDigest = await call<{
      since_iso: string | null;
      summary: { total_runs: number; queued: number; blocked_on_human: number };
    }>('orch_digest', { since: '2026-06-01T00:00:00.000Z' });
    expect(sinceDigest.since_iso).toBe('2026-06-01T00:00:00.000Z');
    expect(sinceDigest.summary.total_runs).toBe(1);
    expect(sinceDigest.summary.queued).toBe(1);
    expect(sinceDigest.summary.blocked_on_human).toBe(0);

    // 6. Invalid non-ISO since and unknown fields rejected by strict Zod schema (redacting secrets)
    const badSince = await client.callTool({
      name: 'orch_digest',
      arguments: { since: 'not-a-timestamp' },
    });
    expect(badSince.isError).toBe(true);

    const unknownField = await client.callTool({
      name: 'orch_digest',
      arguments: { [secretGithub]: true },
    });
    expect(unknownField.isError).toBe(true);
    expect(JSON.stringify(unknownField)).not.toContain(secretGithub);

    // 7. Read-only contract: zero SQLite mutations / zero outbox events added
    const outboxAfter = (
      repo.db.prepare('SELECT COUNT(*) AS count FROM outbox').get() as { count: number }
    ).count;
    expect(outboxAfter).toBe(outboxBefore);
    expect(repo.listPlans()).toHaveLength(2);
    expect(repo.listTaskRuns()).toHaveLength(2);
  } finally {
    await client.close();
  }

  // 8. Repo unavailable -> clear error without side effects
  const noRepoSession = await connectPlanner(service);
  try {
    const unavailable = await noRepoSession.client.callTool({
      name: 'orch_digest',
      arguments: {},
    });
    expect(unavailable.isError).toBe(true);
    expect(JSON.stringify(unavailable)).toContain('indisponível');
  } finally {
    await noRepoSession.client.close();
    handle.close();
  }
});
