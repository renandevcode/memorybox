import type { PlanTask } from '@memorybox/contracts';
import type { ModelIdentity } from './review-policy.js';

export interface AffinitySample {
  readonly role: 'maker' | 'checker';
  readonly taskClass: string;
  readonly modelKey: string;
  readonly completedAt: string;
  readonly firstPass: boolean;
  readonly costUsd: number | null;
  readonly replayCase?: string;
}

export function routingTaskClass(task: Pick<PlanTask, 'acceptance'>): string {
  return (
    [...new Set(task.acceptance.filter((check) => check.required).map((check) => check.cmd))]
      .sort()
      .join(',') || 'no-required-checks'
  );
}

export function affinityModelKey(
  identity: Pick<ModelIdentity, 'model_provider' | 'model_id' | 'quota_pool_id'>,
): string {
  return JSON.stringify([identity.model_provider, identity.model_id, identity.quota_pool_id]);
}

function consistentAdvantage(
  candidate: readonly AffinitySample[],
  baseline: readonly AffinitySample[],
): boolean {
  if (candidate.length < 50 || baseline.length < 50) return false;
  const size = Math.min(candidate.length, baseline.length);
  const a = candidate.slice(-size);
  const b = baseline.slice(-size);
  const mid = Math.floor(size / 2);
  const halves = [
    [a.slice(0, mid), b.slice(0, mid)],
    [a.slice(mid), b.slice(mid)],
  ] as const;
  const firstPassRate = (rows: readonly AffinitySample[]) =>
    rows.filter((row) => row.firstPass).length / rows.length;
  const cheaper = halves.every(
    ([next, prior]) =>
      [...next, ...prior].every(({ costUsd }) => costUsd !== null && costUsd > 0) &&
      next.reduce((sum, row) => sum + (row.costUsd ?? 0), 0) <=
        0.85 * prior.reduce((sum, row) => sum + (row.costUsd ?? 0), 0),
  );
  return (
    cheaper ||
    halves.every(
      ([next, prior]) => firstPassRate(next) - firstPassRate(prior) >= 0.1 - Number.EPSILON,
    )
  );
}

export function affinityPreference(input: {
  readonly role: AffinitySample['role'];
  readonly taskClass: string;
  readonly modelKeys: readonly string[];
  readonly samples: readonly AffinitySample[];
}): string | undefined {
  const keys = [...new Set(input.modelKeys)];
  if (keys.length < 2) return undefined;
  const rows = input.samples.filter(
    (sample) => sample.role === input.role && sample.taskClass === input.taskClass,
  );
  const chronological = (a: AffinitySample, b: AffinitySample) =>
    a.completedAt.localeCompare(b.completedAt);
  function wins(candidate: string, baseline: string): boolean {
    const live = (key: string) =>
      rows
        .filter((row) => row.modelKey === key && row.replayCase === undefined)
        .sort(chronological);
    if (consistentAdvantage(live(candidate), live(baseline))) return true;
    const replay = (key: string) =>
      new Map(
        rows
          .filter((row) => row.modelKey === key && row.replayCase !== undefined)
          .sort(chronological)
          .map((row) => [row.replayCase, row]),
      );
    const a = replay(candidate);
    const b = replay(baseline);
    const pairs = [...a].flatMap(([id, row]) => {
      const prior = b.get(id);
      return prior ? [[row, prior] as const] : [];
    });
    return consistentAdvantage(
      pairs.map(([row]) => row),
      pairs.map(([, row]) => row),
    );
  }
  return keys.find((candidate) => keys.every((key) => key === candidate || wins(candidate, key)));
}
