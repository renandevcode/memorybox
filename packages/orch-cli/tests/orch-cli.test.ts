import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import type { PlanSpec } from '@memorybox/contracts';
import { FakeAdapter, FakeCheckerAdapter } from '@memorybox/orch-adapters';
import { runGit } from '@memorybox/orch-runtime';
import { runOrchCli } from '../src/index.js';

function createBufferIo() {
  let out = '';
  let err = '';
  return {
    io: {
      stdout: (chunk: string) => {
        out += chunk;
      },
      stderr: (chunk: string) => {
        err += chunk;
      },
    },
    getOut: () => out,
    getErr: () => err,
  };
}

async function initTempRepo(
  root: string,
): Promise<{ readonly repoPath: string; readonly baseSha: string }> {
  const repoPath = path.join(root, 'repo');
  await fs.mkdir(path.join(repoPath, 'src'), { recursive: true });
  await fs.writeFile(path.join(repoPath, 'src', 'index.ts'), 'export const ok = false;\n', 'utf8');
  await runGit(repoPath, ['init', '-b', 'main']);
  await runGit(repoPath, ['config', 'user.email', 'test@memorybox.local']);
  await runGit(repoPath, ['config', 'user.name', 'Test']);
  await runGit(repoPath, ['add', '-A']);
  await runGit(repoPath, ['commit', '-m', 'seed']);
  const baseSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
  return { repoPath, baseSha };
}

describe('@memorybox/orch-cli', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('supports lint (JSON & YAML), import, status, run, resume and cancel end-to-end', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-cli-e2e-'));
    tempDirs.push(dir);
    const { repoPath, baseSha } = await initTempRepo(dir);
    const dbPath = path.join(dir, 'orch', 'state.sqlite');

    const plan: PlanSpec = {
      schema_version: 1,
      plan_id: 'plan-cli-1',
      version: 1,
      repo_path: repoPath,
      base_ref: 'main',
      base_sha: baseSha,
      constraints: [],
      authorized_effects: [],
      tasks: [
        {
          id: 't1',
          title: 'Flip ok to true',
          objective: 'Update src/index.ts to export ok = true',
          non_goals: [],
          depends_on: [],
          touches_paths: ['src/**'],
          forbidden_paths: [],
          acceptance: [
            { cmd: 'grep', args: { path: 'src/index.ts', pattern: 'ok = true' }, required: true },
          ],
          authorized_effects: [],
          max_repair_attempts: 2,
          max_wall_minutes: 5,
          max_idle_minutes: 2,
          max_model_calls: 3,
        },
        {
          id: 't2',
          title: 'Second task to cancel',
          objective: 'Placeholder',
          non_goals: [],
          depends_on: [],
          touches_paths: ['src/other.ts'],
          forbidden_paths: [],
          acceptance: [{ cmd: 'file_exists', args: { path: 'src/other.ts' }, required: true }],
          authorized_effects: [],
          max_repair_attempts: 2,
          max_wall_minutes: 5,
          max_idle_minutes: 2,
          max_model_calls: 3,
        },
      ],
    };

    const yamlPlanPath = path.join(dir, 'plan.yaml');
    await fs.writeFile(yamlPlanPath, YAML.stringify(plan), 'utf8');

    // 1. orch lint on YAML plan
    const lintBuf = createBufferIo();
    expect(await runOrchCli(['lint', yamlPlanPath, '--json'], { io: lintBuf.io })).toBe(0);
    const lintJson = JSON.parse(lintBuf.getOut()) as {
      readonly valid: boolean;
      readonly spec_hash: string;
    };
    expect(lintJson.valid).toBe(true);
    expect(lintJson.spec_hash).toMatch(/^sha256:/);

    // 2. orch import from YAML plan
    const importBuf = createBufferIo();
    expect(
      await runOrchCli(['import', yamlPlanPath, '--db', dbPath, '--json'], { io: importBuf.io }),
    ).toBe(0);
    const importJson = JSON.parse(importBuf.getOut()) as {
      readonly runs: Array<{ readonly run_id: string; readonly task_id: string }>;
    };
    expect(importJson.runs).toHaveLength(2);
    const runT2 = importJson.runs.find((r) => r.task_id === 't2')!;

    // 3. orch cancel on t2 before running
    const cancelBuf = createBufferIo();
    expect(
      await runOrchCli(['cancel', runT2.run_id, '--db', dbPath, '--json'], { io: cancelBuf.io }),
    ).toBe(0);
    const cancelJson = JSON.parse(cancelBuf.getOut()) as { readonly cancelled: string[] };
    expect(cancelJson.cancelled).toEqual([runT2.run_id]);

    // 4. orch run executes t1 with FakeAdapter + FakeCheckerAdapter (default P1B REVIEWING flow)
    const maker = new FakeAdapter({
      handler: () => ({
        edits: [{ path: 'src/index.ts', content: 'export const ok = true;\n' }],
      }),
    });
    const checker = new FakeCheckerAdapter({
      provider: 'codex',
      handler: () => ({
        result: {
          verdict: 'APPROVED',
          scope_compliant: true,
          summary: 'CLI checker approved',
          evidence: [],
          concerns: [],
        },
      }),
    });
    const runBuf = createBufferIo();
    expect(
      await runOrchCli(['run', '--plan', 'plan-cli-1', '--db', dbPath, '--json'], {
        io: runBuf.io,
        makerOverride: maker,
        checkerOverride: checker,
      }),
    ).toBe(0);

    // 5. orch status confirms t1 APPROVED and t2 CANCELLED
    const statusBuf = createBufferIo();
    expect(
      await runOrchCli(['status', '--plan', 'plan-cli-1', '--db', dbPath, '--json'], {
        io: statusBuf.io,
      }),
    ).toBe(0);
    const statusJson = JSON.parse(statusBuf.getOut()) as {
      readonly runs: Array<{ readonly task_id: string; readonly state: string }>;
    };
    expect(statusJson.runs.find((r) => r.task_id === 't1')?.state).toBe('APPROVED');
    expect(statusJson.runs.find((r) => r.task_id === 't2')?.state).toBe('CANCELLED');

    // 6. orch resume is idempotent when nothing left to run
    const resumeBuf = createBufferIo();
    expect(
      await runOrchCli(['resume', '--plan', 'plan-cli-1', '--db', dbPath, '--json'], {
        io: resumeBuf.io,
        makerOverride: maker,
        checkerOverride: checker,
      }),
    ).toBe(0);
  });
});
