import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runEvalCommand } from '../src/commands/eval.js';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
const io = (cwd: string, stdout: string[], stderr: string[]) => ({
  cwd,
  env: {},
  stdout: (s: string) => stdout.push(s),
  stderr: (s: string) => stderr.push(s),
});

describe('mb eval replay', () => {
  it('preserves frozen inputs and compares candidates deterministically for recall, false positives, and tokens', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-eval-'));
    roots.push(dir);
    const source = path.join(dir, 'historical.json');
    const baseline = path.join(dir, 'baseline.json');
    const candidate = path.join(dir, 'candidate.json');
    const run = {
      run_id: 'run-1',
      base_commit: 'a'.repeat(40),
      context_snapshot: { snapshot_id: 'snap-frozen', facts: ['constraint'] },
      policy_version: 'policy-v1',
      skill_version: 'skill-v1',
      acceptance: [{ id: 'AC-01', evidence: 'test:unit' }],
      expected_defects: ['security', 'contract'],
      reported_defects: ['security'],
      clean_control_reported: false,
      tokens: 100,
    };
    await fs.writeFile(
      source,
      JSON.stringify({ format: 'memorybox-replay-v1', source_digest: '0'.repeat(64), runs: [run] }),
    );
    const output: string[] = [];
    const errors: string[] = [];
    expect(
      await runEvalCommand(
        ['replay', '--input', source, '--output', baseline],
        io(dir, output, errors),
      ),
    ).toBe(0);
    const artifact = JSON.parse(await fs.readFile(baseline, 'utf8')) as {
      runs: Array<Record<string, unknown>>;
    };
    expect(artifact.runs[0]).toMatchObject({
      base_commit: run.base_commit,
      context_snapshot: run.context_snapshot,
      policy_version: 'policy-v1',
      skill_version: 'skill-v1',
      acceptance: run.acceptance,
    });
    await fs.writeFile(
      candidate,
      JSON.stringify({
        format: 'memorybox-replay-v1',
        source_digest: '1'.repeat(64),
        runs: [
          {
            ...run,
            reported_defects: ['security', 'contract'],
            clean_control_reported: true,
            tokens: 120,
          },
        ],
      }),
    );
    const compared: string[] = [];
    expect(
      await runEvalCommand(
        ['compare', '--baseline', baseline, '--candidate', candidate],
        io(dir, compared, errors),
      ),
    ).toBe(0);
    const result = JSON.parse(compared[0]!) as {
      baseline: { defect_recall: number };
      candidate: { defect_recall: number; false_positive_cases: number };
      delta: { tokens: number };
    };
    expect(result.baseline.defect_recall).toBe(0.5);
    expect(result.candidate.defect_recall).toBe(1);
    expect(result.candidate.false_positive_cases).toBe(1);
    expect(result.delta.tokens).toBe(20);
    expect(errors).toEqual([]);
  });
});
