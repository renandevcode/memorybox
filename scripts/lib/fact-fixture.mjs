/**
 * Núcleo PURO do fixture de fatos (sem I/O, sem storage).
 *
 * - Valida evals/fact-fixture.json (Zod, falha fechada).
 * - Resolve o project_id de cada fato (repo do monorepo, outro repo, ou org sem projeto).
 * - Gate de pré-condição: para cada tarefa, fact_ids não vazio, contém o fato esperado e o briefing
 *   não contém marcadores proibidos (vazamento entre escopos/projetos/lifecycle).
 */
import { z } from './blind-jury.mjs';

const FactSchema = z
  .object({
    key: z.string().regex(/^[A-Z0-9_]+$/),
    scope: z.enum(['personal', 'project', 'org']),
    project: z.enum(['repo_memorybox', 'repo_other', 'none']),
    epistemic_type: z.enum(['observation', 'proposal', 'decision', 'constraint', 'gotcha']),
    lifecycle: z.enum(['proposed', 'active', 'superseded', 'expired', 'contested', 'rejected']),
    title: z.string().min(5),
    summary: z.string().min(10),
    body: z.string().min(5),
    related_paths: z.array(z.string()),
  })
  .strict();

const FixtureSchema = z
  .object({
    schema_version: z.literal(1),
    name: z.string().min(3),
    description: z.string().min(10),
    repo_key: z.literal('repo_memorybox'),
    work_item: z.object({ title: z.string().min(3), objective: z.string().min(3) }).strict(),
    facts: z.array(FactSchema).min(1),
    tasks: z.record(
      z.string().regex(/^T\d+$/),
      z.object({ expected_fact_keys: z.array(z.string()).min(1) }).strict(),
    ),
  })
  .strict();

/** Marcadores que NUNCA podem aparecer no briefing (proposta não ativa e outro projeto). */
export const FORBIDDEN_FIXTURE_MARKERS = ['FX-PROPOSTA-VETORIAL', 'FX-OUTRO-PROJETO'];

export function parseFixture(raw) {
  const fixture = FixtureSchema.parse(JSON.parse(raw));
  const keys = fixture.facts.map((f) => f.key);
  const dup = keys.find((k, i) => keys.indexOf(k) !== i);
  if (dup !== undefined) throw new Error(`fixture: chave de fato duplicada: ${dup}`);
  for (const [task, spec] of Object.entries(fixture.tasks)) {
    for (const key of spec.expected_fact_keys) {
      if (!keys.includes(key))
        throw new Error(`fixture: ${task} aponta para fato inexistente ${key}`);
    }
  }
  return fixture;
}

/** project_id real do fato: repo do monorepo, um id de outro repo, ou null (org). */
export function resolveProjectId(project, repoId) {
  if (project === 'repo_memorybox') return repoId;
  if (project === 'repo_other') return 'repo_0000000000000000';
  return null;
}

/** Gate de pré-condição por tarefa. Retorna { pass, rows } sem tocar em disco. */
export function gateFixtureRecall({
  tasks,
  expectedByTask,
  idByKey,
  briefingByTask,
  factIdsByTask,
}) {
  const rows = tasks.map((task) => {
    const factIds = factIdsByTask[task] ?? [];
    const expectedIds = (expectedByTask[task] ?? []).map((k) => idByKey[k]);
    const briefing = briefingByTask[task] ?? '';
    const hasFacts = factIds.length > 0;
    const hasExpected = expectedIds.every((id) => factIds.includes(id));
    const leaks = FORBIDDEN_FIXTURE_MARKERS.filter((m) => briefing.includes(m));
    return {
      task,
      fact_ids_count: factIds.length,
      expected_present: hasExpected,
      leaks,
      pass: hasFacts && hasExpected && leaks.length === 0,
    };
  });
  return { pass: rows.length > 0 && rows.every((r) => r.pass), rows };
}
