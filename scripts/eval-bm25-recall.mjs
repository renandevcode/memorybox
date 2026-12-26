#!/usr/bin/env node
/**
 * Etapa 0 — Avaliação empírica de `recall@k` e `MRR` do motor BM25/FTS5 atual (PT/EN).
 *
 * Executa o motor real de `@memorybox/storage-local` (`LocalStorage.searchWithScores`)
 * em um banco SQLite temporário isolado (nunca toca em `~/.memorybox/index.sqlite`),
 * medindo Recall@1, Recall@3, Recall@5, Recall@10, MRR, taxa de zero-resultado e vazamento
 * de itens superseded/rejected/proposed/cross-repo por estrato.
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const DEFAULT_BASELINE_OUT = path.join(
  os.homedir(),
  '.memorybox',
  'evals',
  'bm25-recall-baseline.json',
);

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

const USAGE = `Usage: node scripts/eval-bm25-recall.mjs [options]

Mede Recall@1/3/5/10, MRR e guardrails negativos do motor BM25/FTS5 atual
sobre a suíte PT/EN estratificada da Etapa 0.

Opções:
  --dataset <path>         Caminho do dataset JSON (default: evals/bm25-recall-pt-en.json)
  --save-baseline [path]   Salva baseline JSON (default: ${DEFAULT_BASELINE_OUT})
  --json                   Emite relatório JSON completo em stdout
  --verbose                Mostra resultado linha a linha de todas as consultas
  -h, --help               Exibe esta ajuda
`;

function resolveDefaultDatasetPath() {
  const currentFile = fileURLToPath(import.meta.url);
  const repoRoot = path.resolve(path.dirname(currentFile), '..');
  return path.join(repoRoot, 'evals', 'bm25-recall-pt-en.json');
}

function encodeCrockford(value, length) {
  let remaining = value;
  const chars = new Array(length);
  for (let i = length - 1; i >= 0; i -= 1) {
    const idx = Number(remaining & 31n);
    chars[i] = CROCKFORD_ALPHABET[idx] ?? '0';
    remaining >>= 5n;
  }
  return chars.join('');
}

function makeDeterministicUlid(timestampMs, sequence) {
  const timePart = encodeCrockford(BigInt(Math.max(0, Math.floor(timestampMs))), 10);
  const randPart = encodeCrockford(BigInt(Math.max(0, sequence)), 16);
  return `${timePart}${randPart}`;
}

function round(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function pct(value) {
  return `${(value * 100).toFixed(1)}%`;
}

function recallAtK(returnedKeys, relevantSet, k) {
  if (relevantSet.size === 0) {
    return null;
  }
  const topK = returnedKeys.slice(0, k);
  let hits = 0;
  for (const key of relevantSet) {
    if (topK.includes(key)) {
      hits += 1;
    }
  }
  return hits / relevantSet.size;
}

function reciprocalRank(returnedKeys, relevantSet) {
  if (relevantSet.size === 0) {
    return null;
  }
  for (let i = 0; i < returnedKeys.length; i += 1) {
    if (relevantSet.has(returnedKeys[i])) {
      return 1 / (i + 1);
    }
  }
  return 0;
}

function aggregateMetrics(caseResults) {
  const positive = caseResults.filter((c) => c.relevant_keys.length > 0);
  const negativeGuard = caseResults.filter((c) => c.expect_empty === true);
  const leakChecked = caseResults.filter(
    (c) => c.forbidden_keys.length > 0 || c.expect_empty === true,
  );

  const avgOf = (items, getter) => {
    if (items.length === 0) return null;
    return round(items.reduce((acc, item) => acc + getter(item), 0) / items.length, 4);
  };

  const zeroResultCount = positive.filter((c) => c.returned_keys.length === 0).length;
  const leakCases = leakChecked.filter((c) => c.forbidden_hits.length > 0);
  const cleanNegativeCount = negativeGuard.filter(
    (c) => c.returned_keys.length === 0 && c.forbidden_hits.length === 0,
  ).length;

  return {
    total_queries: caseResults.length,
    positive_queries: positive.length,
    negative_empty_queries: negativeGuard.length,
    recall_at_1: avgOf(positive, (c) => c.recall_at_1),
    recall_at_3: avgOf(positive, (c) => c.recall_at_3),
    recall_at_5: avgOf(positive, (c) => c.recall_at_5),
    recall_at_10: avgOf(positive, (c) => c.recall_at_10),
    mrr_at_10: avgOf(positive, (c) => c.mrr_at_10),
    zero_result_count: zeroResultCount,
    zero_result_rate: positive.length > 0 ? round(zeroResultCount / positive.length, 4) : null,
    forbidden_leak_cases: leakCases.length,
    clean_negative_rate:
      negativeGuard.length > 0 ? round(cleanNegativeCount / negativeGuard.length, 4) : null,
    avg_latency_ms: avgOf(caseResults, (c) => c.latency_ms),
  };
}

async function runEvaluation(dataset, datasetPath, deps) {
  const { computeMemoryContentHash, deriveRepoId, LocalStorage } = deps;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-bm25-eval-'));
  const vaultDir = path.join(tmpDir, 'personal');
  const dbPath = path.join(tmpDir, 'index.sqlite');

  const opened = LocalStorage.open({ vaultDir, dbPath });
  if (!opened.ok) {
    await fs.rm(tmpDir, { recursive: true, force: true });
    throw new Error(`Falha ao abrir LocalStorage temporário: ${opened.error.message}`);
  }

  const storage = opened.value;

  try {
    const repoIdsByKey = new Map();
    for (const repo of dataset.repos) {
      repoIdsByKey.set(repo.key, deriveRepoId(repo.repo_path));
    }

    const baseTs = Date.parse(dataset.as_of);
    const keyToId = new Map();
    const idToKey = new Map();

    for (let i = 0; i < dataset.corpus.length; i += 1) {
      const item = dataset.corpus[i];
      const id = makeDeterministicUlid(baseTs - (dataset.corpus.length - i) * 1000, i + 1);
      keyToId.set(item.key, id);
      idToKey.set(id, item.key);
    }

    for (const fixture of dataset.corpus) {
      const id = keyToId.get(fixture.key);
      const isPersonal = fixture.scope === 'personal';
      const projectId =
        fixture.repo_key !== null && fixture.repo_key !== undefined
          ? (repoIdsByKey.get(fixture.repo_key) ?? null)
          : null;
      const replacesId =
        typeof fixture.replaces_key === 'string'
          ? (keyToId.get(fixture.replaces_key) ?? null)
          : null;

      const memoryItem = {
        id,
        tenant_id: isPersonal ? null : dataset.tenant_id,
        project_id: projectId,
        scope: fixture.scope,
        epistemic_type: fixture.epistemic_type,
        lifecycle: fixture.lifecycle,
        origin: fixture.origin,
        title: fixture.title,
        summary: fixture.summary,
        body_md: fixture.body_md,
        valid_from: fixture.valid_from ?? '2026-10-01T00:00:00.000Z',
        valid_to: fixture.valid_to ?? null,
        replaces_id: replacesId,
        related_paths: [...(fixture.related_paths ?? [])],
        commit_sha: fixture.commit_sha ?? null,
        provenance: {
          author_id: 'usr_eval',
          source_ref: `eval:${fixture.key}`,
        },
        version: 1,
        content_hash: computeMemoryContentHash({
          title: fixture.title,
          summary: fixture.summary,
          body_md: fixture.body_md,
        }),
        updated_at: fixture.updated_at,
      };

      const seedRes = isPersonal
        ? await storage.savePersonalItem(memoryItem)
        : storage.upsertIndexedItem(memoryItem, null);

      if (!seedRes.ok) {
        throw new Error(`Erro ao indexar item "${fixture.key}": ${seedRes.error.message}`);
      }
    }

    const caseResults = [];

    for (const q of dataset.queries) {
      const projectId = repoIdsByKey.get(q.repo_key) ?? null;
      const t0 = performance.now();
      const res = storage.searchWithScores({
        query: q.query,
        scopes: ['personal', 'project', 'org'],
        tenantId: dataset.tenant_id,
        projectId,
        includeGlobalPersonal: true,
        limit: 10,
        asOf: dataset.as_of,
      });
      const latencyMs = round(performance.now() - t0, 3);

      if (!res.ok) {
        throw new Error(`Erro na query ${q.id}: ${res.error.message}`);
      }

      const returned = res.value.map((scored) => ({
        key: idToKey.get(scored.card.id) ?? scored.card.id,
        score: round(scored.score, 4),
      }));
      const returnedKeys = returned.map((r) => r.key);
      const relevantKeys = q.relevant_keys ?? [];
      const forbiddenKeys = q.forbidden_keys ?? [];
      const relevantSet = new Set(relevantKeys);
      const forbiddenSet = new Set(forbiddenKeys);
      const forbiddenHits = returnedKeys.filter((k) => forbiddenSet.has(k));

      caseResults.push({
        id: q.id,
        stratum: q.stratum,
        lang: q.lang,
        repo_key: q.repo_key,
        query: q.query,
        relevant_keys: relevantKeys,
        forbidden_keys: forbiddenKeys,
        expect_empty: q.expect_empty === true,
        returned_keys: returnedKeys,
        returned_top3: returned.slice(0, 3),
        forbidden_hits: forbiddenHits,
        recall_at_1: recallAtK(returnedKeys, relevantSet, 1),
        recall_at_3: recallAtK(returnedKeys, relevantSet, 3),
        recall_at_5: recallAtK(returnedKeys, relevantSet, 5),
        recall_at_10: recallAtK(returnedKeys, relevantSet, 10),
        mrr_at_10: reciprocalRank(returnedKeys, relevantSet),
        latency_ms: latencyMs,
      });
    }

    const strataOrder = [...new Set(dataset.queries.map((q) => q.stratum))];
    const byStratum = {};
    for (const stratum of strataOrder) {
      byStratum[stratum] = aggregateMetrics(caseResults.filter((c) => c.stratum === stratum));
    }

    return {
      schema_version: 1,
      generated_at: new Date().toISOString(),
      dataset_name: dataset.name,
      dataset_path: datasetPath,
      corpus_size: dataset.corpus.length,
      overall: aggregateMetrics(caseResults),
      by_stratum: byStratum,
      cases: caseResults,
    };
  } finally {
    storage.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

function formatMetric(val) {
  return val === null || val === undefined ? '—' : pct(val);
}

function formatReportText(report, { verbose }) {
  const lines = [];
  const o = report.overall;

  lines.push(`# Baseline BM25/FTS5 Recall@k (PT/EN) — ${report.dataset_name}`);
  lines.push(
    `Corpus: ${report.corpus_size} itens | Consultas: ${o.total_queries} (${o.positive_queries} positivas, ${o.negative_empty_queries} negativas vazias) | Latência média: ${o.avg_latency_ms}ms`,
  );
  lines.push('');

  lines.push('## Resumo Global');
  lines.push(
    `- **Recall@1:** ${formatMetric(o.recall_at_1)} | **Recall@3:** ${formatMetric(o.recall_at_3)} | **Recall@5:** ${formatMetric(o.recall_at_5)} | **Recall@10:** ${formatMetric(o.recall_at_10)}`,
  );
  lines.push(
    `- **MRR@10:** ${o.mrr_at_10 !== null ? o.mrr_at_10.toFixed(3) : '—'} | **Zero-result rate (positivas):** ${o.zero_result_count}/${o.positive_queries} (${formatMetric(o.zero_result_rate)})`,
  );
  lines.push(
    `- **Guardrails negativos:** vazamentos proibidos = ${o.forbidden_leak_cases} | negativas limpas = ${formatMetric(o.clean_negative_rate)}`,
  );
  lines.push('');

  lines.push('## Métricas por Estrato');
  lines.push('| Estrato | Queries (Pos) | R@1 | R@3 | R@5 | R@10 | MRR@10 | Zero-Res | Leaks |');
  lines.push('| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |');
  for (const [stratum, m] of Object.entries(report.by_stratum)) {
    lines.push(
      `| \`${stratum}\` | ${m.total_queries} (${m.positive_queries}) | ${formatMetric(m.recall_at_1)} | ${formatMetric(m.recall_at_3)} | ${formatMetric(m.recall_at_5)} | ${formatMetric(m.recall_at_10)} | ${m.mrr_at_10 !== null ? m.mrr_at_10.toFixed(3) : '—'} | ${m.zero_result_count}/${m.positive_queries} | ${m.forbidden_leak_cases} |`,
    );
  }
  lines.push('');

  const misses = report.cases.filter(
    (c) =>
      (c.relevant_keys.length > 0 && c.recall_at_5 < 1) ||
      c.forbidden_hits.length > 0 ||
      (c.expect_empty && c.returned_keys.length > 0),
  );

  lines.push(`## Falhas / Pontos Cegos do BM25 (R@5 < 100% ou vazamento): ${misses.length}`);
  for (const c of misses) {
    const topStr =
      c.returned_top3.length > 0
        ? c.returned_top3.map((r) => `${r.key}(${r.score})`).join(', ')
        : '(nenhum resultado)';
    lines.push(
      `- [${c.id} / ${c.stratum} / ${c.lang}] "${c.query}" -> esperado=[${c.relevant_keys.join(', ')}] | top3=[${topStr}]${c.forbidden_hits.length > 0 ? ` | LEAK=[${c.forbidden_hits.join(', ')}]` : ''}`,
    );
  }

  if (verbose) {
    lines.push('');
    lines.push('## Detalhe Completo (40 consultas)');
    for (const c of report.cases) {
      const r5 = c.recall_at_5 === null ? 'neg' : `R@5=${pct(c.recall_at_5)}`;
      lines.push(
        `- ${c.id} (${c.stratum}, ${c.lang}) ${r5} | ret=${c.returned_keys.slice(0, 3).join(',') || '∅'}`,
      );
    }
  }

  return `${lines.join('\n')}\n`;
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      options: {
        dataset: { type: 'string' },
        'save-baseline': { type: 'boolean', default: false },
        'baseline-path': { type: 'string' },
        json: { type: 'boolean', default: false },
        verbose: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      allowPositionals: false,
      strict: true,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Argumentos inválidos: ${message}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  if (parsed.values.help === true) {
    process.stdout.write(USAGE);
    return;
  }

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (!Number.isFinite(nodeMajor) || nodeMajor < 22) {
    process.stderr.write(
      `Erro: eval-bm25-recall.mjs requer Node.js >= 22 LTS (atual: ${process.version}) devido ao binário nativo better-sqlite3.\n`,
    );
    process.exitCode = 2;
    return;
  }

  const [{ computeMemoryContentHash }, { deriveRepoId }, { LocalStorage }] = await Promise.all([
    import('../packages/core/dist/index.js'),
    import('../packages/daemon/dist/index.js'),
    import('../packages/storage-local/dist/index.js'),
  ]);

  const datasetPath = parsed.values.dataset
    ? path.resolve(parsed.values.dataset)
    : resolveDefaultDatasetPath();

  const dataset = JSON.parse(await fs.readFile(datasetPath, 'utf8'));
  const report = await runEvaluation(dataset, datasetPath, {
    computeMemoryContentHash,
    deriveRepoId,
    LocalStorage,
  });

  if (
    parsed.values['save-baseline'] === true ||
    typeof parsed.values['baseline-path'] === 'string'
  ) {
    const outPath = parsed.values['baseline-path']
      ? path.resolve(parsed.values['baseline-path'])
      : DEFAULT_BASELINE_OUT;
    await fs.mkdir(path.dirname(outPath), { recursive: true, mode: 0o700 });
    await fs.writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    if (parsed.values.json !== true) {
      process.stderr.write(`Baseline BM25 salvo em: ${outPath}\n`);
    }
  }

  if (parsed.values.json === true) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatReportText(report, { verbose: parsed.values.verbose === true }));
  }
}

void main();
