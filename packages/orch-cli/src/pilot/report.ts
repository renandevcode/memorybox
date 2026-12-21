import type { Slot } from './manifest.js';

export interface Observation {
  readonly key: string;
  readonly status: 'complete' | 'pending';
  readonly exploration: {
    readonly calls: number;
    readonly tokens: number | null;
    readonly estimatedTokens: number | null;
  } | null;
  readonly tokens: number | null;
  readonly costUsd: number | null;
  readonly firstPass: boolean;
  readonly firstGate: boolean;
  readonly finalGate: boolean;
  readonly compileMs: number | null;
  readonly checkerCompileMs: number | null;
  readonly wallMs: number;
  readonly degradations: readonly string[];
}
type Metric = (obs: Observation) => number | null;
type Pair = readonly [number, number];

export function summary(values: readonly number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return {
    median: sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1]!,
  };
}
function paired(
  slots: readonly Slot[],
  observations: ReadonlyMap<string, Observation>,
  metric: Metric,
): Pair[] {
  const tasks = new Map<string, { with_briefing: number[]; without_briefing: number[] }>();
  for (const slot of slots) {
    const observation = observations.get(slot.key);
    if (observation?.status !== 'complete') continue;
    const value = metric(observation);
    if (value === null) continue;
    const group = tasks.get(slot.task.id) ?? { with_briefing: [], without_briefing: [] };
    group[slot.condition].push(value);
    tasks.set(slot.task.id, group);
  }
  return [...tasks.values()].flatMap((group) =>
    group.with_briefing.length === 2 && group.without_briefing.length === 2
      ? [
          [
            (group.with_briefing[0]! + group.with_briefing[1]!) / 2,
            (group.without_briefing[0]! + group.without_briefing[1]!) / 2,
          ] as const,
        ]
      : [],
  );
}

function aggregate(pairs: Pair[]) {
  const a = pairs.map((p) => p[0]);
  const b = pairs.map((p) => p[1]);
  const delta = pairs.map((p) => p[0] - p[1]);
  const sum = (values: readonly number[]) => values.reduce((acc, x) => acc + x, 0);
  return {
    tasks: pairs.length,
    with: summary(a),
    without: summary(b),
    delta: summary(delta),
    meanDelta: pairs.length ? sum(delta) / pairs.length : null,
    reductionPct: sum(b) ? (100 * (sum(b) - sum(a))) / sum(b) : null,
    improved: pairs.length > 0 && sum(a) < sum(b),
  };
}

export function report(
  slots: readonly Slot[],
  data: readonly Observation[],
  mode: 'offline' | 'live',
  preflightPassed: boolean,
) {
  if (new Set(data.map((o) => o.key)).size !== data.length)
    throw new Error('Duplicate pilot observation');
  const indexed = new Map(data.map((o) => [o.key, o]));
  const completed = slots.flatMap((slot) => {
    const obs = indexed.get(slot.key);
    return obs?.status === 'complete' ? [obs] : [];
  });
  const covered = completed.filter(
    (o) =>
      o.exploration !== null &&
      (o.exploration.tokens !== null || o.exploration.estimatedTokens !== null),
  ).length;
  const coverage = completed.length ? covered / completed.length : 0;
  const metricsFor = (selected: readonly Slot[]) => {
    const metric = (get: Metric) => aggregate(paired(selected, indexed, get));
    return {
      explorationCalls: metric((o) => o.exploration?.calls ?? null),
      explorationTokens: metric((o) => o.exploration?.tokens ?? null),
      estimatedExplorationTokens: metric((o) => o.exploration?.estimatedTokens ?? null),
      tokens: metric((o) => o.tokens),
      costUsd: metric((o) => o.costUsd),
      firstPass: metric((o) => Number(o.firstPass)),
      firstGate: metric((o) => Number(o.firstGate)),
      finalGate: metric((o) => Number(o.finalGate)),
      compileMs: metric((o) => o.compileMs),
      checkerCompileMs: metric((o) => o.checkerCompileMs),
      wallMs: metric((o) => o.wallMs),
    };
  };
  const metrics = metricsFor(slots);
  const attributable = metrics.explorationTokens.tasks >= 18;
  const exploration = attributable ? metrics.explorationTokens : metrics.estimatedExplorationTokens;
  const firstPassDeltaPp =
    metrics.firstPass.meanDelta === null ? null : 100 * metrics.firstPass.meanDelta;
  const finalGateDeltaPp =
    metrics.finalGate.meanDelta === null ? null : 100 * metrics.finalGate.meanDelta;
  const blockers: string[] = [];
  if (!preflightPassed) blockers.push('Preflight incompleto ou reprovado');
  if (slots.length !== 80 || completed.length !== 80) blockers.push('Amostra incompleta');
  if (coverage < 0.9) blockers.push('Cobertura de exploração abaixo de 90%');
  if (exploration.tasks === 0 || metrics.explorationCalls.tasks === 0)
    blockers.push('Exploração indisponível em pares completos');
  const passed =
    exploration.improved &&
    metrics.explorationCalls.improved &&
    firstPassDeltaPp !== null &&
    firstPassDeltaPp >= 0 &&
    finalGateDeltaPp !== null &&
    finalGateDeltaPp >= 0;
  const decision = blockers.length ? 'Bloqueado' : passed ? 'Aprovado' : 'Ajuste necessário';
  const noBenefit =
    !exploration.improved &&
    !metrics.explorationCalls.improved &&
    !metrics.tokens.improved &&
    !metrics.costUsd.improved &&
    (firstPassDeltaPp ?? 0) <= 0 &&
    (finalGateDeltaPp ?? 0) <= 0;
  const costEvidence = metrics.costUsd.tasks > 0 || metrics.tokens.tasks > 0;
  return {
    mode,
    decision,
    blockers,
    coverage,
    covered,
    completed: completed.length,
    planned: slots.length,
    missing: slots.filter((s) => indexed.get(s.key)?.status !== 'complete').map((s) => s.key),
    explorationTokenSource: attributable ? 'provider' : 'estimate',
    firstPassDeltaPp,
    finalGateDeltaPp,
    metrics,
    recommendCut: mode === 'live' && blockers.length === 0 && costEvidence && noBenefit,
    byCategory: Object.fromEntries(
      [...new Set(slots.map((s) => s.task.category))].map((category) => [
        category,
        metricsFor(slots.filter((s) => s.task.category === category)),
      ]),
    ),
    observations: data,
  };
}

export function markdown(result: ReturnType<typeof report>): string {
  return [
    '# Piloto P3C',
    '',
    `Modo **${result.mode}** · **${result.decision}**`,
    '',
    `${result.completed}/${result.planned} execuções. Cobertura de exploração ${(100 * result.coverage).toFixed(1)}%.`,
    '',
    `Δ first_pass_provisional ${result.firstPassDeltaPp ?? 'N/D'} pp · Δ gate final ${result.finalGateDeltaPp ?? 'N/D'} pp`,
    '',
    '| Métrica | Tarefas | Mediana com / sem | P95 com / sem | Mediana / P95 do delta | Redução % |',
    '|---|---:|---:|---:|---:|---:|',
    ...Object.entries(result.metrics).map(
      ([name, m]) =>
        `| ${name} | ${m.tasks} | ${m.with?.median ?? 'N/D'} / ${m.without?.median ?? 'N/D'} | ${m.with?.p95 ?? 'N/D'} / ${m.without?.p95 ?? 'N/D'} | ${m.delta?.median ?? 'N/D'} / ${m.delta?.p95 ?? 'N/D'} | ${m.reductionPct?.toFixed(2) ?? 'N/D'} |`,
    ),
    '',
    ...result.blockers.map((b) => `- ${b}`),
    ...(result.recommendCut
      ? [
          '',
          'Recomendação: desativar code.db e compilação pesada, mantendo WorkItem e constraints[].',
        ]
      : []),
    '',
  ].join('\n');
}
