import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  BOOTSTRAP_MAX_TOKENS,
  computeSha256,
  generateUlid,
  type ContextBootstrapOutput,
} from '@memorybox/core';
import { MemoryBoxDaemon, estimateMarkdownTokens } from '@memorybox/daemon';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EXIT_OK,
  formatBootstrapForHook,
  resolveClientTokenPath,
  runHookCommand,
} from '../src/index.js';

const tempDirs: string[] = [];
const activeDaemons: MemoryBoxDaemon[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-cli-p2-hook-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop();
    if (d !== undefined) {
      await d.stop();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('CLI v2 hook continuity (WorkCheckpoint formatting, incremental checkpoint, SEC-001 executor guard)', () => {
  it('renders Active Work Checkpoint inside <= 1500 tokens including decisions, verified items, and lease conflict notice', () => {
    const output: ContextBootstrapOutput = {
      as_of: '2026-12-21T15:00:00.000Z',
      receipt_id: generateUlid(),
      constitution_hash: computeSha256('constitution'),
      stale: false,
      work_checkpoint: {
        work_item_id: generateUlid(),
        title: 'Migrate outbox receptor',
        epoch: 2,
        lease_owner: 'orchestrator',
        checkpoint_id: generateUlid(),
        revision: 4,
        source: 'orchestrator_outbox',
        provider: 'orchestrator',
        base_commit: '44c4d9ca8331',
        objective: 'Drain outbox events and preserve continuity across agents',
        verified: [
          'gate:typecheck=passed',
          'integrated:refs/orchestrator/plans/p2/t1@44c4d9ca8331',
        ],
        changes: ['packages/daemon/src/v2/event-ingestor.ts'],
        pending: ['Run P2 E2E test'],
        decisions: [
          {
            decision_id: 'dec-01',
            chosen_option_id: 'opt-index-sqlite',
            scope: 'work_item',
            reusable: false,
            recorded_at: '2026-12-21T14:55:00.000Z',
          },
        ],
        next_action: 'Open Claude and resume from rev 4',
        conflict_flag: true,
        created_at: '2026-12-21T14:59:00.000Z',
      },
      delta_items: [],
      contested_alerts: [],
      pending_notifications: [
        {
          id: generateUlid(),
          from: 'usr_alice',
          summary: '[NOTIFY] Please check migration 003 before deploy.',
          urgent: false,
          created_at: '2026-12-21T14:50:00.000Z',
          untrusted: true,
          taint: 'tainted',
        },
      ],
      token_estimate: 280,
    };

    const md = formatBootstrapForHook(output, BOOTSTRAP_MAX_TOKENS);
    expect(md).toContain('## Active Work Checkpoint');
    expect(md).toContain('epoch 2, rev 4');
    expect(md).toContain('dec-01=opt-index-sqlite');
    expect(md).toContain('Lease Conflict Notice');
    expect(md).toContain('Open Claude and resume from rev 4');
    expect(estimateMarkdownTokens(md)).toBeLessThanOrEqual(BOOTSTRAP_MAX_TOKENS);
  });

  it('records incremental checkpoint via "mb hook checkpoint" and respects MEMORYBOX_ROLE=executor no-op guard', async () => {
    const dir = await makeTempDir();
    const baseDir = path.join(dir, 'memorybox');
    const runDir = path.join(baseDir, 'run');
    const repoDir = path.join(dir, 'repo');
    await fs.mkdir(runDir, { recursive: true });
    await fs.mkdir(repoDir, { recursive: true });

    const socketPath = path.join(runDir, 'daemon.sock');
    const daemon = new MemoryBoxDaemon({
      vaultDir: path.join(baseDir, 'personal'),
      dbPath: path.join(baseDir, 'index.sqlite'),
      socketPath,
      tokenStorePath: path.join(runDir, 'tokens.json'),
    });
    activeDaemons.push(daemon);
    const started = await daemon.start();
    expect(started.ok).toBe(true);

    const codexToken = await daemon.tokenStore.issueToken({
      client_kind: 'codex',
      user_id: 'dev-1',
      allowed_scopes: ['personal', 'project'],
    });
    expect(codexToken.ok).toBe(true);
    if (!codexToken.ok) return;
    await fs.writeFile(resolveClientTokenPath(runDir, 'codex'), `${codexToken.value.rawToken}\n`, {
      mode: 0o600,
    });

    // 1. SEC-001 guard: executor role exits immediately with zero output / zero checkpoint written
    let execOut = '';
    const execCode = await runHookCommand(
      [
        'checkpoint',
        '--agent',
        'codex',
        '--base-dir',
        baseDir,
        '--repo',
        repoDir,
        '--objective',
        'Must not persist',
      ],
      {
        cwd: repoDir,
        env: { HOME: dir, MEMORYBOX_ROLE: 'executor' },
        stdout: (s) => {
          execOut += s;
        },
        stderr: () => {},
        readStdin: async () => '',
      },
    );
    expect(execCode).toBe(EXIT_OK);
    expect(execOut).toBe('');

    // 2. Interactive codex checkpoint persists cleanly
    let cpOut = '';
    const cpCode = await runHookCommand(
      [
        'checkpoint',
        '--agent',
        'codex',
        '--base-dir',
        baseDir,
        '--repo',
        repoDir,
        '--objective',
        'Started refactor of auth module',
        '--next-action',
        'Hand off to orchestrator for test suite',
      ],
      {
        cwd: repoDir,
        env: { HOME: dir },
        stdout: (s) => {
          cpOut += s;
        },
        stderr: () => {},
        readStdin: async () => JSON.stringify({ cwd: repoDir }),
      },
    );
    expect(cpCode).toBe(EXIT_OK);
    expect(cpOut.trim()).toBe('{}');

    // 3. SessionStart receives the checkpoint
    let startOut = '';
    const startCode = await runHookCommand(
      ['session-start', '--agent', 'codex', '--base-dir', baseDir, '--repo', repoDir],
      {
        cwd: repoDir,
        env: { HOME: dir },
        stdout: (s) => {
          startOut += s;
        },
        stderr: () => {},
        readStdin: async () => JSON.stringify({ cwd: repoDir }),
      },
    );
    expect(startCode).toBe(EXIT_OK);
    const parsed = JSON.parse(startOut) as {
      hookSpecificOutput?: { additionalContext?: string };
    };
    expect(parsed.hookSpecificOutput?.additionalContext).toContain('## Active Work Checkpoint');
    expect(parsed.hookSpecificOutput?.additionalContext).toContain(
      'Started refactor of auth module',
    );
  });
});
