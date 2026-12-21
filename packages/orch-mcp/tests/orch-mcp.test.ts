import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, expect, it, vi } from 'vitest';
import type { PlanSpec } from '@memorybox/contracts';
import { openOrchestratorDb, OrchestratorRepository } from '@memorybox/orch-persistence';
import {
  ContextCompilerClient,
  PlanSubmissionService,
  runGit,
  type PlanStatusReport,
} from '@memorybox/orch-runtime';
import { createOrchMcpServer } from '../src/index.js';
import { connectPlanner } from './client.js';

const bins = [
  [fileURLToPath(new URL('../dist/bin.js', import.meta.url))],
  [fileURLToPath(new URL('../../orch-cli/dist/bin.js', import.meta.url)), 'mcp'],
];
const roots: string[] = [];
function temp() {
  const dir = mkdtempSync(join(tmpdir(), 'p3b-mcp-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const tools = ['plan_draft', 'plan_status', 'plan_submit', 'plan_validate'];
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
  const { client, call } = await connectPlanner(service);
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
    const other = service.requestApproval(plan).challenge;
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
