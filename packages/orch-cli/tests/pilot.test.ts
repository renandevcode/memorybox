import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { locked, persist, progress } from '../src/pilot/checkpoint.js';
import { historicalGates } from '../src/pilot/manifest.js';
import {
  command,
  hydrateOfflineBetterSqlite3,
  resolvePnpmCommand,
} from '../src/pilot/preflight.js';
import {
  PILOT_17_CLOCK_SANDBOX_PATH,
  PILOT_17_CLOCK_SHA256,
  freezeVerifiers,
  verifierGateSandbox,
} from '../src/pilot/verifiers.js';
import { summary } from '../src/pilot/report.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

it('uses a closed vocabulary for frozen gate commands', () => {
  expect(
    historicalGates(
      'pilot-17',
      'pnpm build && pnpm test packages/daemon/tests/golden-eval.test.ts && pnpm eval',
    ),
  ).toEqual([
    { id: 'pilot-17-build', argv: ['build'] },
    { id: 'pilot-17-tests', argv: ['test', 'packages/daemon/tests/golden-eval.test.ts'] },
    { id: 'pilot-17-eval', argv: ['eval'] },
  ]);
  expect(() =>
    historicalGates('pilot-17', 'pnpm build && pnpm test packages/../example.test.ts'),
  ).toThrow();
  expect(() =>
    historicalGates('pilot-17', 'pnpm build && pnpm test packages/example.test.ts; echo unsafe'),
  ).toThrow();
});

it('uses a midpoint median and nearest-rank P95', () => {
  expect(summary(Array.from({ length: 20 }, (_, index) => 20 - index))).toEqual({
    median: 10.5,
    p95: 19,
  });
  expect(summary([])).toBeNull();
});

it('locks the output and resumes matching checkpoints while rejecting configuration changes', async () => {
  const output = await mkdtemp(path.join(tmpdir(), 'p3c-checkpoint-'));
  dirs.push(output);
  const file = path.join(output, 'checkpoint.json');
  await locked(output, async () => {
    await expect(locked(output, async () => true)).rejects.toThrow('is locked');
    const started = await progress(file, 'frozen', false);
    started.active = { key: 'pilot-01.with_briefing.1', state: 'WAITING_QUOTA' };
    await persist(file, started);
  });
  await locked(output, async () => {
    const resumed = await progress(file, 'frozen', true);
    expect(resumed.active?.state).toBe('WAITING_QUOTA');
    await expect(progress(file, 'changed', true)).rejects.toThrow('configuration changed');
    const before = await readFile(file, 'utf8');
    await persist(file, resumed);
    expect(await readFile(file, 'utf8')).toBe(before);
  });
});

it('resolves pnpm directly and falls back to corepack pnpm when pnpm is absent from PATH', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'p3c-pnpm-resolve-'));
  dirs.push(dir);
  const emptyDir = await mkdtemp(path.join(tmpdir(), 'p3c-pnpm-empty-'));
  dirs.push(emptyDir);

  expect(await resolvePnpmCommand(dir, { PATH: emptyDir })).toBeNull();

  const corepackBin = path.join(dir, 'corepack');
  await writeFile(
    corepackBin,
    '#!/bin/sh\nif [ "$1" = "pnpm" ] && [ "$2" = "--version" ]; then echo 10.0.0; exit 0; fi\nexit 1\n',
  );
  await chmod(corepackBin, 0o755);
  expect(await resolvePnpmCommand(dir, { PATH: dir })).toEqual({
    executable: 'corepack',
    prefixArgs: ['pnpm'],
  });

  const pnpmBin = path.join(dir, 'pnpm');
  await writeFile(
    pnpmBin,
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 10.0.0; exit 0; fi\nexit 1\n',
  );
  await chmod(pnpmBin, 0o755);
  expect(await resolvePnpmCommand(dir, { PATH: dir })).toEqual({
    executable: 'pnpm',
    prefixArgs: [],
  });
});

it('hydrates better-sqlite3 native binding from offline prebuilds cache and rejects unexpected tar members', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'p3c-prebuild-'));
  dirs.push(root);
  const work = path.join(root, 'work');
  const pkgDir = path.join(
    work,
    'node_modules',
    '.pnpm',
    'better-sqlite3@11.10.0',
    'node_modules',
    'better-sqlite3',
  );
  const prebuilds = path.join(root, 'prebuilds');
  const stage = path.join(root, 'stage');
  await mkdir(pkgDir, { recursive: true });
  await mkdir(prebuilds, { recursive: true });
  await mkdir(path.join(stage, 'build', 'Release'), { recursive: true });
  await writeFile(path.join(stage, 'build', 'Release', 'better_sqlite3.node'), 'fake-addon');
  await writeFile(path.join(stage, 'extra.txt'), 'unexpected');

  const suffix = `-better-sqlite3-v11.10.0-node-v${process.versions.modules}-${process.platform}-${process.arch}.tar.gz`;
  const archive = path.join(prebuilds, `abc123${suffix}`);

  // Reject archive with unexpected member.
  const badTar = await command(
    'tar',
    ['-czf', archive, '-C', stage, 'build/Release/better_sqlite3.node', 'extra.txt'],
    root,
  );
  expect(badTar.code).toBe(0);
  await hydrateOfflineBetterSqlite3(work, prebuilds);
  await expect(
    readFile(path.join(pkgDir, 'build', 'Release', 'better_sqlite3.node')),
  ).rejects.toThrow();

  // Accept archive containing only build/Release/better_sqlite3.node.
  const goodTar = await command(
    'tar',
    ['-czf', archive, '-C', stage, 'build/Release/better_sqlite3.node'],
    root,
  );
  expect(goodTar.code).toBe(0);
  await hydrateOfflineBetterSqlite3(work, prebuilds);
  expect(await readFile(path.join(pkgDir, 'build', 'Release', 'better_sqlite3.node'), 'utf8')).toBe(
    'fake-addon',
  );
});

it('attaches pilot-06 external regression test and pilot-17 fixed clock only in controller verifiers', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'p3c-verifiers-'));
  dirs.push(root);
  const repo = path.join(root, 'repo');
  const out = path.join(root, 'out');
  const work = path.join(root, 'work');
  await mkdir(path.join(repo, 'packages/daemon/tests'), { recursive: true });
  await mkdir(out, { recursive: true });
  await mkdir(work, { recursive: true });
  const git = (args: readonly string[]) => command('git', args, repo);
  await git(['init', '-b', 'main']);
  await git(['config', 'user.email', 'pilot@example.test']);
  await git(['config', 'user.name', 'Pilot']);
  await writeFile(
    path.join(repo, 'packages/daemon/tests/context-compiler-delta.test.ts'),
    'export const baseTest = true;\n',
  );
  await writeFile(
    path.join(repo, 'packages/daemon/tests/golden-eval.test.ts'),
    'export const evalTest = true;\n',
  );
  await git(['add', '.']);
  await git(['commit', '-m', 'ref']);
  const refSha = (await git(['rev-parse', 'HEAD'])).stdout.trim();

  const p06Fixtures = await freezeVerifiers(repo, out, {
    id: 'pilot-06',
    category: 'relevant_prior_memory',
    base: '0'.repeat(40),
    reference: refSha,
    objective: 'Fix clock propagation',
    paths: ['packages/daemon/src/handoff/passive-engine.ts'],
    gates: [
      {
        id: 'pilot-06-tests',
        argv: ['test', 'packages/daemon/tests/context-compiler-delta.test.ts'],
      },
    ],
  });
  expect(p06Fixtures).toHaveLength(1);
  const frozenP06 = await readFile(
    path.join(out, 'verifiers', 'pilot-06', p06Fixtures[0]!.sha256),
    'utf8',
  );
  expect(frozenP06).toContain('pilot-06 external verifier');
  expect(
    await readFile(path.join(repo, 'packages/daemon/tests/context-compiler-delta.test.ts'), 'utf8'),
  ).toBe('export const baseTest = true;\n');
  const p06Sandbox = await verifierGateSandbox(out, 'pilot-06', work, p06Fixtures);
  expect(p06Sandbox.extraEnv).toEqual({});

  const p17Fixtures = await freezeVerifiers(repo, out, {
    id: 'pilot-17',
    category: 'stale_or_noisy_history',
    base: '0'.repeat(40),
    reference: refSha,
    objective: 'Golden eval',
    paths: ['evals/golden-30.json'],
    gates: [{ id: 'pilot-17-tests', argv: ['test', 'packages/daemon/tests/golden-eval.test.ts'] }],
  });
  const p17Sandbox = await verifierGateSandbox(out, 'pilot-17', work, p17Fixtures);
  expect(p17Sandbox.extraEnv).toEqual({
    NODE_OPTIONS: `--require ${PILOT_17_CLOCK_SANDBOX_PATH}`,
  });
  expect(p17Sandbox.readonlyFiles.some((f) => f.target === PILOT_17_CLOCK_SANDBOX_PATH)).toBe(true);

  await writeFile(path.join(out, 'verifiers', 'pilot-17', PILOT_17_CLOCK_SHA256), 'tampered');
  await expect(verifierGateSandbox(out, 'pilot-17', work, p17Fixtures)).rejects.toThrow(
    'clock preload changed',
  );
});
