import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CONTEXT_COMPILE_EVAL_STRATA,
  DEFAULT_MIN_ACCURACY,
  EVAL_CATEGORIES,
  formatContextCompileEvalReportText,
  formatEvalReportText,
  loadContextCompileEvalDataset,
  loadGoldenEvalDataset,
  runContextCompileEval,
  runGoldenEval,
  type GoldenEvalDataset,
} from '../src/eval/index.js';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN_DATASET_PATH = path.resolve(CURRENT_DIR, '..', '..', '..', 'evals', 'golden-30.json');
const COMPILE_DATASET_PATH = path.resolve(
  CURRENT_DIR,
  '..',
  '..',
  '..',
  'evals',
  'context-compile-b0.json',
);

describe('Golden 30 Eval Suite & Kill Gate', () => {
  it('validates evals/golden-30.json structure (30 unique cases across all mandatory categories and negative guardrails)', async () => {
    const loaded = await loadGoldenEvalDataset(GOLDEN_DATASET_PATH);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      throw loaded.error;
    }

    const dataset = loaded.value;
    expect(dataset.cases).toHaveLength(30);

    const uniqueIds = new Set(dataset.cases.map((c) => c.id));
    expect(uniqueIds.size).toBe(30);

    for (const category of EVAL_CATEGORIES) {
      const count = dataset.cases.filter((c) => c.category === category).length;
      expect(count).toBeGreaterThan(0);
    }

    const negativeCases = dataset.cases.filter((c) => c.category === 'negative_guardrails');
    expect(negativeCases.length).toBeGreaterThanOrEqual(8);
    expect(negativeCases.every((c) => c.critical === true)).toBe(true);

    // Ensure corpus covers every critical lifecycle state
    const lifecycles = new Set(dataset.corpus.map((item) => item.lifecycle));
    expect(lifecycles.has('active')).toBe(true);
    expect(lifecycles.has('proposed')).toBe(true);
    expect(lifecycles.has('superseded')).toBe(true);
    expect(lifecycles.has('expired')).toBe(true);
    expect(lifecycles.has('rejected')).toBe(true);
    expect(lifecycles.has('contested')).toBe(true);
  });

  it('executes all 30 golden eval cases deterministically offline and passes the Kill Gate', async () => {
    const loaded = await loadGoldenEvalDataset(GOLDEN_DATASET_PATH);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      throw loaded.error;
    }

    const result = await runGoldenEval({
      dataset: loaded.value,
      datasetPath: GOLDEN_DATASET_PATH,
      minAccuracy: DEFAULT_MIN_ACCURACY,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw result.error;
    }

    const report = result.value;
    expect(report.total).toBe(30);
    expect(report.critical_failed).toBe(0);
    expect(report.accuracy).toBeGreaterThanOrEqual(DEFAULT_MIN_ACCURACY);
    expect(report.gate_passed).toBe(true);
    expect(report.gate_failure_reasons).toEqual([]);
    expect(report.failed).toBe(0);

    const formatted = formatEvalReportText(report, { verbose: true });
    expect(formatted).toContain('Kill Gate');
    expect(formatted).toContain('PASS');
    expect(formatted).toContain('search_positive');
    expect(formatted).toContain('negative_guardrails');
    expect(formatted).toContain('bootstrap_delta');
  });

  it('enforces fail-closed Kill Gate when global accuracy drops below threshold OR any critical invariant fails', async () => {
    const loaded = await loadGoldenEvalDataset(GOLDEN_DATASET_PATH);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      throw loaded.error;
    }
    const base = loaded.value;

    // 1. High overall accuracy (29/30 = 96.7%) but 1 critical case fails -> MUST FAIL Kill Gate
    const oneCriticalFail: GoldenEvalDataset = {
      ...base,
      cases: base.cases.map((c) => {
        if (c.id === 'Q15' && c.kind === 'memory_search') {
          return {
            ...c,
            expect: {
              ...c.expect,
              expect_empty: false,
              required_keys: ['MEM_OLD_APP_FILTER_SUPERSEDED'],
            },
          };
        }
        return c;
      }),
    };

    const critReport = await runGoldenEval({
      dataset: oneCriticalFail,
      minAccuracy: 0.8,
    });
    expect(critReport.ok).toBe(true);
    if (!critReport.ok) return;
    expect(critReport.value.accuracy).toBeGreaterThan(0.9);
    expect(critReport.value.critical_failed).toBe(1);
    expect(critReport.value.gate_passed).toBe(false);
    expect(critReport.value.gate_failure_reasons.some((r) => r.includes('critical'))).toBe(true);

    // 2. Zero critical failures, but accuracy below 80% (7/10 = 70%) -> MUST FAIL Kill Gate
    const nonCriticalSubset = base.cases.filter((c) => !c.critical).slice(0, 10);
    const lowAccuracyDataset: GoldenEvalDataset = {
      ...base,
      cases: nonCriticalSubset.map((c, idx) => {
        if (idx < 3 && c.kind === 'memory_search') {
          return {
            ...c,
            expect: {
              ...c.expect,
              expected_top_key: 'NON_EXISTENT_KEY',
            },
          };
        }
        return c;
      }),
    };

    const lowAccReport = await runGoldenEval({
      dataset: lowAccuracyDataset,
      minAccuracy: 0.8,
    });
    expect(lowAccReport.ok).toBe(true);
    if (!lowAccReport.ok) return;
    expect(lowAccReport.value.critical_failed).toBe(0);
    expect(lowAccReport.value.accuracy).toBeLessThan(0.8);
    expect(lowAccReport.value.gate_passed).toBe(false);
    expect(lowAccReport.value.gate_failure_reasons.some((r) => r.includes('Kill Gate'))).toBe(true);
  });

  it('executes complementary context.compile B0 eval suite across all 3 strata and fails Kill Gate on any regression', async () => {
    const loaded = await loadContextCompileEvalDataset(COMPILE_DATASET_PATH);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) throw loaded.error;

    for (const stratum of CONTEXT_COMPILE_EVAL_STRATA) {
      expect(loaded.value.cases.some((c) => c.stratum === stratum)).toBe(true);
    }

    const res = await runContextCompileEval({
      dataset: loaded.value,
      datasetPath: COMPILE_DATASET_PATH,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw res.error;

    expect(res.value.total).toBeGreaterThanOrEqual(9);
    expect(res.value.failed).toBe(0);
    expect(res.value.gate_passed).toBe(true);
    expect(
      res.value.strata.some((s) => s.stratum === 'no_destructive_truncation' && s.passed >= 2),
    ).toBe(true);

    const formatted = formatContextCompileEvalReportText(res.value, { verbose: true });
    expect(formatted).toContain('clean_abstention');
    expect(formatted).toContain('anchored_decision');
    expect(formatted).toContain('noise_isolation');
    expect(formatted).toContain('no_destructive_truncation');
    expect(formatted).toContain('PASS');

    // Negative check: failing any single compile case fails the Kill Gate
    const mutated = {
      ...loaded.value,
      cases: loaded.value.cases.map((c, idx) =>
        idx === 0 ? { ...c, expect: { ...c.expect, abstained: false } } : c,
      ),
    };
    const failedRes = await runContextCompileEval({ dataset: mutated });
    expect(failedRes.ok).toBe(true);
    if (failedRes.ok) {
      expect(failedRes.value.failed).toBeGreaterThanOrEqual(1);
      expect(failedRes.value.gate_passed).toBe(false);
    }
  });
});
