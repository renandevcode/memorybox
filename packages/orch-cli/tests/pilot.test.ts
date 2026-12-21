import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { locked, persist, progress } from '../src/pilot/checkpoint.js';
import { historicalGates } from '../src/pilot/manifest.js';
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
