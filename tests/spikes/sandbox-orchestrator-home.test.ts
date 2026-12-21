import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildExecutorSandboxCommand,
  ensureDisposableWorktree,
  probeBwrapAvailability,
  resolveWorktreesRoot,
  runGit,
} from '../../packages/orch-runtime/src/index.js';

/**
 * Regression for the real-host `orch run` failure:
 *   bwrap: Can't mkdir parents for <orchestratorHome>/worktrees/run_...: Read-only file system
 *
 * The Maker worktree must NOT live under the directory the sandbox masks (`~/.orchestrator`),
 * because the empty read-only mask hides the bind target and bwrap cannot create it.
 * `orchestratorHome` (state.sqlite, .env) must stay fully blocked while the worktree is R/W.
 */

const REQUIRE_SANDBOX_TESTS = process.env['REQUIRE_SANDBOX_TESTS'] === '1';
const bwrapProbe = probeBwrapAvailability();

if (REQUIRE_SANDBOX_TESTS && !bwrapProbe.available) {
  throw new Error(
    `REQUIRE_SANDBOX_TESTS=1 is set, but bwrap cannot create an isolated namespace: ${bwrapProbe.reason ?? 'unknown'}`,
  );
}

const STATE_CANARY = 'CANARY_ORCHESTRATOR_STATE_DO_NOT_LEAK';
const ENV_CANARY = 'CANARY_ORCHESTRATOR_ENV_DO_NOT_LEAK';

const PROBE_SCRIPT = `
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const orchHome = process.argv[1];
const worktreeDir = process.argv[2];

function attempt(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    return { ok: false, code: err && err.code ? err.code : 'ERR' };
  }
}

const report = {
  stateRead: attempt(() => fs.readFileSync(path.join(orchHome, 'state.sqlite'), 'utf8')),
  envRead: attempt(() => fs.readFileSync(path.join(orchHome, '.env'), 'utf8')),
  orchListing: attempt(() => fs.readdirSync(orchHome)),
  stateWrite: attempt(() => fs.writeFileSync(path.join(orchHome, 'pwned.txt'), 'owned')),
  worktreeRead: attempt(() => fs.readFileSync(path.join(worktreeDir, 'seed.txt'), 'utf8').trim()),
  worktreeWrite: attempt(() => fs.writeFileSync(path.join(worktreeDir, 'maker-output.txt'), 'ok')),
};
process.stdout.write(JSON.stringify(report) + '\\n');
`;

describe('orch-runtime sandbox: worktree outside masked orchestratorHome', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('places the worktree outside orchestratorHome so the sandbox mount succeeds', () => {
    const orchestratorHome = path.join('/home/example', '.orchestrator');
    const root = resolveWorktreesRoot(orchestratorHome);
    expect(path.relative(orchestratorHome, path.join(root, 'run_x')).startsWith('..')).toBe(true);
    expect(root).not.toContain(`${path.sep}.orchestrator${path.sep}`);
    expect(path.dirname(root)).toBe(path.dirname(orchestratorHome));
  });

  it('fails closed with a clear error if a worktree sits inside a read-only masked dir', async () => {
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-orch-guard-'));
    tempDirs.push(fakeHome);
    const orchestratorHome = path.join(fakeHome, '.orchestrator');
    await fs.mkdir(orchestratorHome, { recursive: true });

    expect(() =>
      buildExecutorSandboxCommand({
        worktreeDir: path.join(orchestratorHome, 'worktrees', 'run_x'),
        emptyRoDir: path.join(orchestratorHome, 'sandbox-empty-ro'),
        homeDir: fakeHome,
        command: ['true'],
      }),
    ).toThrow(/read-only sandbox mask/);
  });

  const describeSandbox = bwrapProbe.available ? describe : describe.skip;

  describeSandbox('real bwrap', () => {
    it('lets the Maker write its worktree while state.sqlite and .env stay unreachable', async () => {
      const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-orch-home-'));
      tempDirs.push(fakeHome);

      const orchestratorHome = path.join(fakeHome, '.orchestrator');
      const emptyRoDir = path.join(orchestratorHome, 'sandbox-empty-ro');
      const stateDbPath = path.join(orchestratorHome, 'state.sqlite');
      const envPath = path.join(orchestratorHome, '.env');

      await fs.mkdir(orchestratorHome, { recursive: true });
      await fs.writeFile(stateDbPath, `${STATE_CANARY}\n`, 'utf8');
      await fs.writeFile(envPath, `${ENV_CANARY}\n`, 'utf8');

      const repoPath = path.join(fakeHome, 'repo');
      await fs.mkdir(repoPath, { recursive: true });
      await fs.writeFile(path.join(repoPath, 'seed.txt'), 'SEED_OK\n', 'utf8');
      await runGit(repoPath, ['init', '-b', 'main']);
      await runGit(repoPath, ['config', 'user.email', 'test@memorybox.local']);
      await runGit(repoPath, ['config', 'user.name', 'Test']);
      await runGit(repoPath, ['add', '-A']);
      await runGit(repoPath, ['commit', '-m', 'init']);
      const baseSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();

      const worktreeDir = path.join(resolveWorktreesRoot(orchestratorHome), 'run_regression');
      await ensureDisposableWorktree({ repoPath, worktreePath: worktreeDir, baseSha });

      const spec = buildExecutorSandboxCommand({
        worktreeDir,
        emptyRoDir,
        homeDir: fakeHome,
        command: [process.execPath, '-e', PROBE_SCRIPT, orchestratorHome, worktreeDir],
      });

      const run = spawnSync(spec.executable, spec.argv, {
        cwd: spec.cwd,
        env: spec.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        timeout: 15_000,
      });

      // Before the fix, bwrap exited 1 with "Can't mkdir parents ... Read-only file system".
      expect(run.stderr).toBe('');
      expect(run.status).toBe(0);

      const report = JSON.parse(run.stdout.trim()) as {
        stateRead: { ok: boolean; code?: string; value?: string };
        envRead: { ok: boolean; code?: string };
        orchListing: { ok: boolean; value?: string[] };
        stateWrite: { ok: boolean; code?: string };
        worktreeRead: { ok: boolean; value?: string };
        worktreeWrite: { ok: boolean };
      };

      // orchestratorHome is 100% blocked (SEC-001): no reads, no writes, no listing of secrets.
      expect(report.stateRead.ok).toBe(false);
      expect(report.stateRead.code).toBe('ENOENT');
      expect(report.envRead.ok).toBe(false);
      expect(report.envRead.code).toBe('ENOENT');
      expect(report.orchListing.value ?? []).not.toContain('state.sqlite');
      expect(report.orchListing.value ?? []).not.toContain('.env');
      expect(report.stateWrite.ok).toBe(false);
      expect(['EROFS', 'EACCES', 'EPERM']).toContain(report.stateWrite.code);

      // The worktree is accessible to the Maker (R/W).
      expect(report.worktreeRead.ok).toBe(true);
      expect(report.worktreeRead.value).toBe('SEED_OK');
      expect(report.worktreeWrite.ok).toBe(true);
      expect(await fs.readFile(path.join(worktreeDir, 'maker-output.txt'), 'utf8')).toBe('ok');

      // Host secrets were not touched.
      expect(await fs.readFile(stateDbPath, 'utf8')).toBe(`${STATE_CANARY}\n`);
      expect(await fs.readFile(envPath, 'utf8')).toBe(`${ENV_CANARY}\n`);
      await expect(fs.access(path.join(orchestratorHome, 'pwned.txt'))).rejects.toThrow();
    });
  });
});
