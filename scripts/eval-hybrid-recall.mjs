#!/usr/bin/env node
/**
 * Etapa 1b — hybrid recall eval: BM25-only vs hybrid (FTS5/BM25 + local vector, fused with RRF).
 *
 * Same corpus, same deterministic ULIDs, same ACL arguments and metrics as eval-bm25-recall.mjs.
 * Hybrid retrieval mirrors the compile path: lexical top-20 (searchWithScores) and vector top-20
 * (searchEmbeddingsForCompile, SQL ACL first, cosine >= minCosine), fused with RRF(k=60), top-10.
 *
 * Requires the pinned local model (`pnpm embeddings:setup`). Exits non-zero if it is missing: an
 * eval must never silently fall back to BM25 and report it as hybrid.
 *
 * Usage: node scripts/eval-hybrid-recall.mjs [--dataset <path>] [--min-cosine <x>] [--models-dir <dir>] [--json]
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const USAGE = `Usage: node scripts/eval-hybrid-recall.mjs [options]
  --dataset <path>     Dataset JSON (default: evals/bm25-recall-pt-en.json)
  --extra-queries <p>  Extra out-of-domain negatives appended to the queries (default: evals/hybrid-recall-ood-negatives.json)
  --min-cosine <x>     Vector admission threshold (default: EMBEDDING_MIN_COSINE from the daemon)
  --models-dir <dir>   Models root (default: ~/.memorybox/models)
  --json               Print the full report as JSON
  -h, --help           Show this help
`;

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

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

async function runEvaluation(dataset, datasetPath, deps, options) {
  const {
    computeMemoryContentHash,
    deriveRepoId,
    LocalStorage,
    LocalEmbedder,
    indexEmbeddingBatch,
    reciprocalRankFusion,
    EMBEDDING_MIN_COSINE,
    VECTOR_CANDIDATE_LIMIT,
    LEXICAL_CANDIDATE_LIMIT,
  } = deps;
  const minCosine = options.minCosine ?? EMBEDDING_MIN_COSINE;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-hybrid-eval-'));
  const vaultDir = path.join(tmpDir, 'personal');
  const dbPath = path.join(tmpDir, 'index.sqlite');

  const opened = LocalStorage.open({ vaultDir, dbPath });
  if (!opened.ok) {
    await fs.rm(tmpDir, { recursive: true, force: true });
    throw new Error(`Falha ao abrir LocalStorage temporário: ${opened.error.message}`);
  }
  const storage = opened.value;

  try {
    const embedder = new LocalEmbedder({ modelsDir: options.modelsDir });
    const warmupError = await embedder.warmup();
    if (warmupError !== null) {
      throw new Error(`Modelo local indisponível (${warmupError.code}): ${warmupError.message}`);
    }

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
        provenance: { author_id: 'usr_eval', source_ref: `eval:${fixture.key}` },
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

    // Incremental indexing (explicit step, never part of a query). Loop until nothing is stale.
    const indexStart = performance.now();
    let indexedTotal = 0;
    for (;;) {
      const batch = await indexEmbeddingBatch(storage, embedder, 64, dataset.as_of);
      indexedTotal += batch.indexed;
      if (batch.indexed === 0) break;
    }
    const indexMs = round(performance.now() - indexStart, 1);

    const caseResults = [];
    for (const q of dataset.queries) {
      const projectId = repoIdsByKey.get(q.repo_key) ?? null;
      const aclArgs = {
        scopes: ['personal', 'project', 'org'],
        tenantId: dataset.tenant_id,
        projectId,
        includeGlobalPersonal: true,
        asOf: dataset.as_of,
      };
      const relevantSet = new Set(q.relevant_keys ?? []);
      const forbiddenSet = new Set(q.forbidden_keys ?? []);

      const runSide = (keysInOrder) => {
        const returnedKeys = keysInOrder.slice(0, 10);
        const forbiddenHits = returnedKeys.filter((k) => forbiddenSet.has(k));
        return {
          returned_keys: returnedKeys,
          forbidden_hits: forbiddenHits,
          recall_at_1: recallAtK(returnedKeys, relevantSet, 1),
          recall_at_3: recallAtK(returnedKeys, relevantSet, 3),
          recall_at_5: recallAtK(returnedKeys, relevantSet, 5),
          recall_at_10: recallAtK(returnedKeys, relevantSet, 10),
          mrr_at_10: reciprocalRank(returnedKeys, relevantSet),
        };
      };

      // BM25-only (identical call to eval-bm25-recall.mjs).
      const t0 = performance.now();
      const bm25 = storage.searchWithScores({ query: q.query, ...aclArgs, limit: 10 });
      const bm25Ms = performance.now() - t0;
      if (!bm25.ok) throw new Error(`Erro BM25 na query ${q.id}: ${bm25.error.message}`);
      const bm25Keys = bm25.value.map((s) => idToKey.get(s.card.id) ?? s.card.id);

      // Hybrid: lexical top-N + vector top-N (SQL ACL first) -> RRF -> top-10.
      const t1 = performance.now();
      const queryVector = await embedder.embedQuery(q.query);
      const embedMs = performance.now() - t1;
      const t2 = performance.now();
      const lexical = storage.searchWithScores({
        query: q.query,
        ...aclArgs,
        limit: LEXICAL_CANDIDATE_LIMIT,
      });
      if (!lexical.ok) throw new Error(`Erro léxico na query ${q.id}: ${lexical.error.message}`);
      const vector = storage.searchEmbeddingsForCompile({
        ...aclArgs,
        modelId: embedder.modelId,
        queryVector,
        minCosine,
        limit: VECTOR_CANDIDATE_LIMIT,
      });
      if (!vector.ok) throw new Error(`Erro vetorial na query ${q.id}: ${vector.error.message}`);
      // Diagnostic only (not used for metrics): top-5 vector scores before the threshold.
      const diagnostic = storage.searchEmbeddingsForCompile({
        ...aclArgs,
        modelId: embedder.modelId,
        queryVector,
        minCosine: -1,
        limit: 5,
      });
      const vectorTop = diagnostic.ok
        ? diagnostic.value.map((s) => ({
            key: idToKey.get(s.id) ?? s.id,
            score: round(s.score, 4),
          }))
        : [];
      const fused = reciprocalRankFusion([
        lexical.value.map((s) => s.card.id),
        vector.value.map((s) => s.id),
      ]);
      const hybridMs = performance.now() - t2;
      const hybridKeys = fused.map((f) => idToKey.get(f.id) ?? f.id);

      caseResults.push({
        id: q.id,
        stratum: q.stratum,
        lang: q.lang,
        query: q.query,
        relevant_keys: q.relevant_keys ?? [],
        forbidden_keys: q.forbidden_keys ?? [],
        expect_empty: q.expect_empty === true,
        vector_top: vectorTop,
        bm25: { ...runSide(bm25Keys), latency_ms: round(bm25Ms, 3) },
        hybrid: {
          ...runSide(hybridKeys),
          latency_ms: round(embedMs + hybridMs, 3),
          embed_ms: round(embedMs, 3),
        },
      });
    }

    const strata = [...new Set(dataset.queries.map((q) => q.stratum))];
    const summarize = (side) => {
      const pick = caseResults.map((c) => ({
        ...c[side],
        relevant_keys: c.relevant_keys,
        forbidden_keys: c.forbidden_keys,
        expect_empty: c.expect_empty,
        stratum: c.stratum,
        lang: c.lang,
        id: c.id,
      }));
      return aggregateMetrics(pick);
    };
    const byStratum = {};
    for (const stratum of strata) {
      const subset = caseResults.filter((c) => c.stratum === stratum);
      const pick = (side) =>
        subset.map((c) => ({
          ...c[side],
          relevant_keys: c.relevant_keys,
          forbidden_keys: c.forbidden_keys,
          expect_empty: c.expect_empty,
          stratum: c.stratum,
          lang: c.lang,
          id: c.id,
        }));
      byStratum[stratum] = {
        bm25: aggregateMetrics(pick('bm25')),
        hybrid: aggregateMetrics(pick('hybrid')),
      };
    }
    const ptEn = caseResults.filter((c) => c.stratum === 'cross_lingual_pt_en');

    return {
      schema_version: 1,
      generated_at: new Date().toISOString(),
      dataset_name: dataset.name,
      dataset_path: datasetPath,
      model_id: embedder.modelId,
      min_cosine: minCosine,
      corpus_size: dataset.corpus.length,
      indexed_embeddings: indexedTotal,
      index_ms: indexMs,
      overall: { bm25: summarize('bm25'), hybrid: summarize('hybrid') },
      by_stratum: byStratum,
      pt_en: {
        bm25_recall_at_10: aggregateMetrics(
          ptEn.map((c) => ({
            ...c.bm25,
            relevant_keys: c.relevant_keys,
            forbidden_keys: c.forbidden_keys,
            expect_empty: false,
            stratum: c.stratum,
            lang: c.lang,
            id: c.id,
          })),
        ).recall_at_10,
        hybrid_recall_at_10: aggregateMetrics(
          ptEn.map((c) => ({
            ...c.hybrid,
            relevant_keys: c.relevant_keys,
            forbidden_keys: c.forbidden_keys,
            expect_empty: false,
            stratum: c.stratum,
            lang: c.lang,
            id: c.id,
          })),
        ).recall_at_10,
      },
      cases: caseResults,
    };
  } finally {
    storage.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

function formatRow(label, m) {
  const f = (v) => (v === null || v === undefined ? '   n/a' : v.toFixed(3).padStart(6));
  return `${label.padEnd(28)} R@1 ${f(m.recall_at_1)}  R@10 ${f(m.recall_at_10)}  MRR ${f(m.mrr_at_10)}  clean_neg ${f(m.clean_negative_rate)}  leaks ${String(m.forbidden_leak_cases).padStart(2)}`;
}

function formatText(report) {
  const lines = [];
  lines.push(`Hybrid recall eval — ${report.dataset_name}`);
  lines.push(
    `model ${report.model_id}  min_cosine ${String(report.min_cosine)}  corpus ${String(report.corpus_size)}  embeddings indexed ${String(report.indexed_embeddings)} (${String(report.index_ms)} ms)`,
  );
  lines.push('');
  lines.push(formatRow('overall BM25', report.overall.bm25));
  lines.push(formatRow('overall HYBRID', report.overall.hybrid));
  lines.push('');
  for (const [stratum, pair] of Object.entries(report.by_stratum)) {
    lines.push(formatRow(`${stratum} BM25`, pair.bm25));
    lines.push(formatRow(`${stratum} HYBRID`, pair.hybrid));
  }
  lines.push('');
  lines.push(
    `PT↔EN R@10: BM25 ${String(report.pt_en.bm25_recall_at_10)}  HYBRID ${String(report.pt_en.hybrid_recall_at_10)}`,
  );
  return `${lines.join('\n')}\n`;
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      options: {
        dataset: { type: 'string' },
        'extra-queries': { type: 'string' },
        'min-cosine': { type: 'string' },
        'models-dir': { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      allowPositionals: false,
      strict: true,
    });
  } catch (error) {
    process.stderr.write(
      `Argumentos inválidos: ${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`,
    );
    process.exitCode = 2;
    return;
  }
  if (parsed.values.help === true) {
    process.stdout.write(USAGE);
    return;
  }
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (!Number.isFinite(nodeMajor) || nodeMajor < 22) {
    process.stderr.write(`Erro: requer Node.js >= 22 LTS (atual: ${process.version}).\n`);
    process.exitCode = 2;
    return;
  }

  const [
    { computeMemoryContentHash },
    { deriveRepoId },
    { LocalStorage },
    embeddingsLoader,
    indexer,
    rrf,
  ] = await Promise.all([
    import('../packages/core/dist/index.js'),
    import('../packages/daemon/dist/index.js'),
    import('../packages/storage-local/dist/index.js'),
    import('../packages/daemon/dist/v2/embeddings/local-embedder.js'),
    import('../packages/daemon/dist/v2/embeddings/index-embeddings.js'),
    import('../packages/daemon/dist/v2/hybrid-candidates.js'),
  ]);

  const datasetPath = parsed.values.dataset
    ? path.resolve(parsed.values.dataset)
    : resolveDefaultDatasetPath();
  const dataset = JSON.parse(await fs.readFile(datasetPath, 'utf8'));
  const extraPath = parsed.values['extra-queries']
    ? path.resolve(parsed.values['extra-queries'])
    : path.join(path.dirname(datasetPath), 'hybrid-recall-ood-negatives.json');
  const extra = JSON.parse(await fs.readFile(extraPath, 'utf8'));
  dataset.queries = [...dataset.queries, ...extra.queries];
  const modelsDir = parsed.values['models-dir']
    ? path.resolve(parsed.values['models-dir'])
    : path.join(os.homedir(), '.memorybox', 'models');
  const minCosine =
    parsed.values['min-cosine'] !== undefined ? Number(parsed.values['min-cosine']) : undefined;
  if (minCosine !== undefined && !Number.isFinite(minCosine)) {
    process.stderr.write('--min-cosine deve ser numérico\n');
    process.exitCode = 2;
    return;
  }

  const report = await runEvaluation(
    dataset,
    datasetPath,
    {
      computeMemoryContentHash,
      deriveRepoId,
      LocalStorage,
      LocalEmbedder: embeddingsLoader.LocalEmbedder,
      indexEmbeddingBatch: indexer.indexEmbeddingBatch,
      reciprocalRankFusion: rrf.reciprocalRankFusion,
      EMBEDDING_MIN_COSINE: rrf.EMBEDDING_MIN_COSINE,
      VECTOR_CANDIDATE_LIMIT: rrf.VECTOR_CANDIDATE_LIMIT,
      LEXICAL_CANDIDATE_LIMIT: rrf.LEXICAL_CANDIDATE_LIMIT,
    },
    { modelsDir, minCosine },
  );

  if (parsed.values.json === true) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatText(report));
  }
}

void main();
