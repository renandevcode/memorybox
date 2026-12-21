import { assertReferenceAbsent } from '../../packages/orch-cli/src/pilot/preflight.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { readClaudeExploration } from '../../packages/orch-adapters/src/exploration.js';
import { loadManifest, schedule, type Slot } from '../../packages/orch-cli/src/pilot/manifest.js';
import { markdown, report, type Observation } from '../../packages/orch-cli/src/pilot/report.js';
import { runPilot } from '../../packages/orch-cli/src/pilot/run.js';
import { runGit } from '../../packages/orch-runtime/src/index.js';

const manifest = fileURLToPath(new URL('./pilot-20.manifest.json', import.meta.url));
function fixture(slot: Slot): Observation {
  const rich = slot.condition === 'with_briefing';
  return {
    key: slot.key,
    status: 'complete',
    exploration: { calls: rich ? 2 : 4, tokens: null, estimatedTokens: rich ? 8 : 16 },
    tokens: rich ? 90 : 100,
    costUsd: null,
    firstPass: true,
    firstGate: true,
    finalGate: true,
    compileMs: rich ? 5 : 1,
    checkerCompileMs: 1,
    wallMs: rich ? 75 : 100,
    degradations: [],
  };
}

it('balances 80 observations and applies the gate to reproducible paired summaries', async () => {
  const tasks = await loadManifest(manifest);
  const slots = schedule(tasks);
  expect(slots).toEqual(schedule(tasks));
  expect(new Set(slots.map((s) => s.key)).size).toBe(80);
  expect(tasks.flatMap((t) => t.gates).length).toBe(41);
  for (const category of new Set(tasks.map((t) => t.category))) {
    const first = slots.filter((s, i) => i % 4 === 0 && s.task.category === category);
    expect(first.filter((s) => s.condition === 'with_briefing')).toHaveLength(first.length / 2);
  }
  const obs = slots.map(fixture);
  const good = report(slots, obs, 'offline', true);
  expect(good).toMatchObject({
    decision: 'Aprovado',
    coverage: 1,
    firstPassDeltaPp: 0,
    finalGateDeltaPp: 0,
    metrics: {
      estimatedExplorationTokens: { tasks: 20, reductionPct: 50 },
      tokens: { reductionPct: 10 },
    },
  });
  const sparse = obs.map((o, i) => (i < 9 ? { ...o, exploration: null } : o));
  expect(report(slots, sparse, 'live', true).decision).toBe('Bloqueado');
  const boundary = obs.map((o, i) => (i < 8 ? { ...o, exploration: null } : o));
  expect(report(slots, boundary, 'live', true)).toMatchObject({
    coverage: 0.9,
    decision: 'Aprovado',
  });
  expect(report(slots, obs.slice(1), 'live', true).decision).toBe('Bloqueado');
  const richIndex = slots.findIndex((s) => s.condition === 'with_briefing');
  for (const field of ['firstPass', 'finalGate'] as const) {
    expect(
      report(
        slots,
        obs.map((o, i) => (i === richIndex ? { ...o, [field]: false } : o)),
        'live',
        true,
      ).decision,
    ).toBe('Ajuste necessário');
  }
  const equal = obs.map((o) => ({
    ...o,
    exploration: { calls: 4, tokens: null, estimatedTokens: 16 },
    tokens: 100,
  }));
  expect(report(slots, equal, 'live', true)).toMatchObject({
    decision: 'Ajuste necessário',
    recommendCut: true,
  });
  expect(markdown(good)).toBe(markdown(report(slots, obs, 'offline', true)));
});

it('measures observed tool results and treats opaque tools or missing results as uncovered', () => {
  const use = JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'read', name: 'Read' }] },
  });
  const output = JSON.stringify({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'read', content: 'ação' }] },
  });
  const result = JSON.stringify({ type: 'result', subtype: 'success', result: 'done' });
  expect(readClaudeExploration([use, output, result].join('\n'))).toEqual({
    result,
    sample: { calls: 1, estimatedTokens: 2 },
  });
  expect(readClaudeExploration([use, result].join('\n')).sample).toBeNull();
  expect(
    readClaudeExploration([use.replace('Read', 'Bash'), output, result].join('\n')).sample,
  ).toBeNull();
});

it('runs both conditions with real isolated Git and the offline Maker and Checker, then resumes without replay', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'p3c-offline-'));
  const source = path.join(root, 'source');
  const output = path.join(root, 'artifacts');
  const { mkdir } = await import('node:fs/promises');
  try {
    await mkdir(source);
    await mkdir(output);
    await runGit(source, ['init', '-b', 'main']);
    await runGit(source, ['config', 'user.email', 'pilot@example.test']);
    await runGit(source, ['config', 'user.name', 'Pilot']);
    await writeFile(path.join(source, 'sample.ts'), 'export const sample = 0;\n');
    await runGit(source, ['add', 'sample.ts']);
    await runGit(source, ['commit', '-m', 'base']);
    const base = (await runGit(source, ['rev-parse', 'HEAD'])).stdout.trim();
    await runGit(source, ['commit', '--allow-empty', '-m', 'reference']);
    const reference = (await runGit(source, ['rev-parse', 'HEAD'])).stdout.trim();
    const slots = schedule([
      {
        id: 'pilot-01',
        category: 'relevant_prior_memory',
        base,
        reference,
        paths: ['sample.ts'],
        objective: 'Update sample code',
        gates: [],
      },
    ]);
    const config = {
      source,
      output,
      slots,
      offline: true,
      resume: false,
      confirmRetry: false,
      policy: { externalAllowed: false },
    };
    const first = await runPilot(config);
    expect(first.completed).toBe(4);
    for (const o of first.observations)
      expect(o).toMatchObject({ firstPass: true, firstGate: true, finalGate: true });
    expect(first.observations.filter((o) => o.compileMs === 3)).toHaveLength(2);
    await expect(
      assertReferenceAbsent(path.join(output, 'repos', 'pilot-01'), reference),
    ).resolves.toBeUndefined();
    expect(await runPilot({ ...config, resume: true })).toEqual(first);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);
