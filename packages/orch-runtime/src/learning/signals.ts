import type { Correlation } from './correlate.js';
import type { LearningThresholds, UtilitySignal } from './types.js';

const REGRESSION_DELTA = -0.2;
const IMPROVEMENT_DELTA = 0.2;

/**
 * Utility/regression signals per (fact, model). Recommendation only (ADR-010): reported once
 * `utilityMinN` distinct runs exposed the fact. Authority is never read by the orchestrator.
 */
export function computeUtilitySignals(
  corr: Correlation,
  thresholds: LearningThresholds,
): UtilitySignal[] {
  const observed = [...corr.runs.values()].filter((r) => r.firstPass !== null);
  const byKey = new Map<string, { factId: string; model: string; runIds: Set<string> }>();
  for (const [runId, exposures] of corr.exposuresByRun) {
    if (corr.runs.get(runId)?.firstPass == null) continue;
    for (const e of exposures) {
      const key = `${e.factId}\u0000${e.model}`;
      const entry = byKey.get(key) ?? { factId: e.factId, model: e.model, runIds: new Set() };
      entry.runIds.add(runId);
      byKey.set(key, entry);
    }
  }
  const rate = (ids: readonly string[]): number =>
    ids.length === 0
      ? 0
      : ids.filter((id) => corr.runs.get(id)?.firstPass === true).length / ids.length;

  const out: UtilitySignal[] = [];
  for (const entry of byKey.values()) {
    if (entry.runIds.size < thresholds.utilityMinN) continue;
    const exposed = [...entry.runIds];
    const baseline = observed.map((r) => r.runId).filter((id) => !entry.runIds.has(id));
    const exposedRate = rate(exposed);
    const baselineRate = rate(baseline);
    const delta = exposedRate - baselineRate;
    out.push({
      factId: entry.factId,
      model: entry.model,
      authority: 'unknown',
      exposedRuns: exposed.length,
      firstPassRateExposed: exposedRate,
      firstPassRateBaseline: baselineRate,
      delta,
      recommendation:
        delta <= REGRESSION_DELTA
          ? 'review_regression'
          : delta >= IMPROVEMENT_DELTA
            ? 'keep'
            : 'review_ranking',
    });
  }
  return out.sort((a, b) => a.factId.localeCompare(b.factId) || a.model.localeCompare(b.model));
}
