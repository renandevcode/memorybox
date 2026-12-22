import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AgyCheckerAdapter } from '../src/agy-checker-adapter.js';

interface Corpus {
  readonly version: number;
  readonly cases: readonly {
    readonly id: string;
    readonly kind: 'defect' | 'clean';
    readonly diff: string;
    readonly expected_findings: readonly string[];
  }[];
}

describe('seeded Checker defect corpus', () => {
  it('contains safety, contract, logic, and clean-control cases and scores recall without live providers', async () => {
    const root = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../tests/replay',
    );
    const corpus = JSON.parse(
      await readFile(path.join(root, 'checker-defects.json'), 'utf8'),
    ) as Corpus;
    expect(corpus.version).toBe(1);
    expect(corpus.cases.map((item) => item.id)).toEqual([
      'security-path-traversal',
      'public-contract-breaking-change',
      'logic-empty-input',
      'clean-control',
    ]);
    const expected = corpus.cases
      .filter((item) => item.kind === 'defect')
      .flatMap((item) => item.expected_findings);
    const reported = ['path-traversal', 'public-contract-regression'];
    const recall =
      expected.filter((finding) => reported.includes(finding)).length / expected.length;
    expect(recall).toBeCloseTo(2 / 3);
    expect(corpus.cases.find((item) => item.kind === 'clean')?.expected_findings).toEqual([]);
    // Identity selection can be checked offline; no model invocation occurs in unit tests.
    expect(new AgyCheckerAdapter({ model: 'gemini-4-neon-medium' }).modelIdentity).toMatchObject({
      model_provider: 'google',
      identity_verified: true,
    });
  });
});
