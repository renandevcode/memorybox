import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { lintPlanSpec } from '@memorybox/orch-core';
import { OrchestratorRepository, openOrchestratorDb } from '@memorybox/orch-persistence';
import { daemonStatus, runGit } from '@memorybox/orch-runtime';
import { runOrchCli } from '../src/cli.js';

const cli = fileURLToPath(new URL('../dist/bin.js', import.meta.url));

it('uses a live-PID daemon lock, recovers a run after SIGKILL, and stops cleanly', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-daemon-test-'));
  const home = path.join(root, 'orch');
  const repoPath = path.join(root, 'repo');
  const preload = path.join(root, 'telegram.mjs');
  await fs.mkdir(home);
  await fs.mkdir(repoPath);
  await fs.writeFile(
    preload,
    `
    globalThis.fetch = async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
      return Response.json({ ok: true, result: [] });
    };
  `,
  );
  const foreground = () =>
    spawn(
      process.execPath,
      ['--import', preload, cli, 'daemon', 'run-foreground', '--home', home],
      {
        env: {
          ...process.env,
          ORCH_EVENTS_TOKEN: 'test-events',
          MEMORYBOX_SOCKET_PATH: path.join(root, 'offline.sock'),
          TELEGRAM_BOT_TOKEN: 'test-bot',
          TELEGRAM_ALLOWED_USER_ID: '123',
          TELEGRAM_ALLOWED_CHAT_ID: '123',
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
  async function waitUntilReady(child: ReturnType<typeof foreground>) {
    // Track exits as well as the lock to distinguish startup failures from a hung test child.
    const output: string[] = [];
    child.stderr.on('data', (chunk: Buffer) => output.push(chunk.toString()));
    const deadline = Date.now() + 7_000;
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
      const state = daemonStatus(home);
      if (state.state === 'running' && state.pid === child.pid) return;
      await delay(40);
    }
    throw new Error(
      `Daemon fixture did not start (pid=${child.pid}, exit=${child.exitCode}, signal=${child.signalCode}, cli=${cli}): ${output.join('')}`,
    );
  }
  const children: ReturnType<typeof foreground>[] = [];
  const handle = openOrchestratorDb({ dbPath: path.join(home, 'state.sqlite') });
  try {
    await runGit(repoPath, ['init', '-b', 'main']);
    await runGit(repoPath, [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      'commit',
      '--allow-empty',
      '-m',
      'seed',
    ]);
    const baseSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
    const first = foreground();
    children.push(first);
    await waitUntilReady(first);
    expect(daemonStatus(home)).toMatchObject({ state: 'running', pid: first.pid });

    const parallel = foreground();
    children.push(parallel);
    const parallelExit = once(parallel, 'exit');
    const [exitCode] = await parallelExit;
    expect(exitCode).toBe(1);

    const lint = lintPlanSpec({
      schema_version: 1,
      plan_id: 'daemon-recovery',
      version: 1,
      repo_path: repoPath,
      base_ref: 'main',
      base_sha: baseSha,
      constraints: [],
      authorized_effects: [],
      tasks: [
        {
          id: 'edit',
          title: 'Edit file',
          objective: 'Edit app source',
          non_goals: [],
          depends_on: [],
          touches_paths: ['src/**'],
          forbidden_paths: [],
          acceptance: [{ cmd: 'file_exists', args: { path: 'src/app.ts' }, required: true }],
          authorized_effects: [],
          max_repair_attempts: 1,
          max_wall_minutes: 5,
          max_idle_minutes: 2,
          max_model_calls: 3,
        },
      ],
    });
    expect(lint.valid).toBe(true);
    const repo = new OrchestratorRepository(handle.db);
    const run = handle.db.transaction(() => {
      const imported = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks).runs[0]!;
      const { lease } = repo.acquireLease({
        runId: imported.run_id,
        holderId: 'interrupted-daemon',
      });
      repo.updateTaskRunBudgetCounters({
        runId: imported.run_id,
        expectedFencingToken: lease.fencing_token,
        modelCallsDelta: 3,
      });
      return imported;
    })();
    const firstExit = once(first, 'exit');
    first.kill('SIGKILL');
    expect((await firstExit)[1]).toBe('SIGKILL');
    expect(daemonStatus(home)).toEqual({ state: 'stopped' });

    const restarted = foreground();
    children.push(restarted);
    await waitUntilReady(restarted);
    await expect.poll(() => repo.getTaskRun(run.run_id)?.state).toBe('BLOCKED_ON_HUMAN');
    expect(repo.listEvents(run.run_id).map((event) => event.event_type)).toContain(
      'run.recovering',
    );
    expect(
      await runOrchCli([
        'resume',
        '--plan',
        'daemon-recovery',
        '--home',
        home,
        '--db',
        path.join(home, 'state.sqlite'),
      ]),
    ).toBe(0);
    expect(repo.listEvents(run.run_id).map((event) => event.event_type)).toContain(
      'run.resume_requested',
    );
    const restartedExit = once(restarted, 'exit');
    expect(await runOrchCli(['daemon', 'stop', '--home', home])).toBe(0);
    expect((await restartedExit)[0]).toBe(0);
    expect(daemonStatus(home)).toEqual({ state: 'stopped' });
  } finally {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const closed = once(child, 'exit');
        child.kill('SIGKILL');
        await Promise.race([closed, delay(250)]);
      }),
    );
    handle.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 15_000);
