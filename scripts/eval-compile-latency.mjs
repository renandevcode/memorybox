#!/usr/bin/env node
/**
 * Serial latency gate for `context.compile()` with and without the hybrid lexical source (Etapa 1a).
 *
 * Latency is measured here (a dedicated, non-parallel process) rather than inside the Vitest suite,
 * because wall-clock budgets are not stable while ~130 test files run concurrently.
 *
 * Etapa 1b: when the pinned local model is installed, the corpus is also embedded (outside the timed
 * region) and the hybrid path is measured separately:
 *   - query_embedding_cold: uncached query (LRU miss, includes ONNX inference);
 *   - query_embedding_warm: cached query (LRU hit);
 *   - with_query_hybrid: compile with lexical + vector candidates (warm query vector).
 *
 * Exit code: 0 when p95 <= BUDGET_MS for every measured compile mode, 1 otherwise, 2 on setup error.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const BUDGET_MS = 20;
const CORPUS_SIZE = 300;
const WARMUP_RUNS = 5;
const SAMPLE_RUNS = 200;
const REPO = 'repo_latency';
const TOUCHES = ['packages/billing/src/invoice.ts'];
const AS_OF = '2026-12-21T12:30:00.000Z';

const nodeMajor = Number(process.versions.node.split('.')[0]);
if (!Number.isFinite(nodeMajor) || nodeMajor < 22) {
  process.stderr.write(`Erro: requer Node.js >= 22 (atual: ${process.version}).\n`);
  process.exitCode = 2;
} else {
  await main();
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const [{ computeMemoryContentHash, generateUlid }, { ContextCompileEngine }, { LocalStorage }] =
    await Promise.all([
      import(path.join(root, 'packages/core/dist/index.js')),
      import(path.join(root, 'packages/daemon/dist/index.js')),
      import(path.join(root, 'packages/storage-local/dist/index.js')),
    ]);
  const { LocalEmbedder } = await import(
    path.join(root, 'packages/daemon/dist/v2/embeddings/local-embedder.js')
  );
  const { indexEmbeddingBatch } = await import(
    path.join(root, 'packages/daemon/dist/v2/embeddings/index-embeddings.js')
  );
  const modelsDir = path.join(os.homedir(), '.memorybox', 'models');
  // Model location comes from the pinned manifest, never hardcoded here (a stale path once made
  // this gate skip the hybrid measurement silently).
  const { EMBEDDING_MODEL_REPO, EMBEDDING_MODEL_FILES } = await import(
    path.join(root, 'packages/daemon/dist/v2/embeddings/model-manifest.js')
  );
  const modelInstalled = EMBEDDING_MODEL_FILES.every((file) =>
    fs.existsSync(path.join(modelsDir, EMBEDDING_MODEL_REPO, file.path)),
  );

  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-compile-latency-'));
  try {
    const storageRes = LocalStorage.open({
      vaultDir: path.join(baseDir, 'personal'),
      dbPath: path.join(baseDir, 'index.sqlite'),
    });
    if (!storageRes.ok) throw storageRes.error;
    const storage = storageRes.value;

    for (let i = 0; i < CORPUS_SIZE; i++) {
      const token = i % 3 === 0 ? 'latenciaqq' : `ruido${String(i)}`;
      const title = `Regra ${token} ${String(i)}`;
      const summary = `Resumo ${token}`;
      const bodyMd = `Corpo ${token} ${String(i)} detalhado.`;
      const item = {
        id: generateUlid(),
        tenant_id: null,
        project_id: i % 2 === 0 ? REPO : null,
        scope: i % 2 === 0 ? 'project' : 'org',
        epistemic_type: i % 4 === 0 ? 'gotcha' : 'observation',
        lifecycle: 'active',
        origin: 'human',
        title,
        summary,
        body_md: bodyMd,
        valid_from: '2026-01-01T00:00:00.000Z',
        valid_to: null,
        replaces_id: null,
        related_paths: i % 5 === 0 ? TOUCHES : [`packages/other${String(i)}/x.ts`],
        commit_sha: null,
        provenance: { author_id: 'latency-eval', source_ref: 'eval-compile-latency' },
        version: 1,
        content_hash: computeMemoryContentHash({ title, summary, body_md: bodyMd }),
        updated_at: `2026-12-${String((i % 20) + 1).padStart(2, '0')}T12:00:00.000Z`,
      };
      const res = storage.upsertIndexedItem(item);
      if (!res.ok) throw res.error;
    }

    const engine = new ContextCompileEngine({
      storage,
      codeIndex: null,
      now: () => new Date(AS_OF),
    });
    const session = {
      token_id: generateUlid(),
      client_kind: 'claude-code',
      user_id: 'latency-eval',
      allowed_scopes: ['personal', 'project', 'org'],
      capabilities: ['context:compile'],
      tenant_id: null,
      allowed_project_ids: null,
      created_at: '2026-12-21T10:00:00.000Z',
      revoked_at: null,
    };
    const request = {
      schema_version: 1,
      principal: { principal_type: 'human', principal_id: 'latency-eval', workspace_id: 'local' },
      execution: {
        run_id: `mcp_${generateUlid()}`,
        attempt_id: `att_${generateUlid()}`,
        execution_id: `exec_${generateUlid()}`,
        role: 'interactive',
        provider: 'claude-code',
      },
      work_item: {
        work_item_id: generateUlid(),
        workspace_id: 'local',
        repo_id: REPO,
        epoch: 0,
        title: 'latency',
        touches_paths: TOUCHES,
      },
      objective: 'Medir latência do compile',
      acceptance_criteria: [],
      repository: { base_sha: 'a'.repeat(40), touches_paths: TOUCHES },
      token_budget: 4000,
      deadline_ms: 300,
      processing_policy: {
        allowed_providers: ['claude-code'],
        local_only: false,
        external_transmission_allowed: true,
      },
    };

    const summarize = (samples) => {
      samples.sort((a, b) => a - b);
      const at = (p) => samples[Math.min(samples.length - 1, Math.ceil(p * samples.length) - 1)];
      return {
        p50_ms: round(at(0.5)),
        p95_ms: round(at(0.95)),
        max_ms: round(samples[samples.length - 1]),
      };
    };

    const measure = (extras) => {
      for (let w = 0; w < WARMUP_RUNS; w++) engine.compile(session, request, extras);
      const samples = [];
      for (let r = 0; r < SAMPLE_RUNS; r++) {
        const started = performance.now();
        const res = engine.compile(session, request, extras);
        samples.push(performance.now() - started);
        if (!res.ok) throw res.error;
      }
      return summarize(samples);
    };

    const report = {
      corpus_size: CORPUS_SIZE,
      sample_runs: SAMPLE_RUNS,
      budget_p95_ms: BUDGET_MS,
      no_query: measure(undefined),
      with_query: measure({ query: 'latenciaqq' }),
    };

    let hybridOk = true;
    if (modelInstalled) {
      const embedder = new LocalEmbedder({ modelsDir });
      const warmupStart = performance.now();
      const warmupError = await embedder.warmup();
      if (warmupError !== null)
        throw new Error(`modelo local indisponível: ${warmupError.message}`);
      const warmupMs = round(performance.now() - warmupStart);

      // Index the corpus outside any timed region (incremental, explicit step).
      const indexStart = performance.now();
      for (;;) {
        const batch = await indexEmbeddingBatch(storage, embedder, 64, AS_OF);
        if (batch.indexed === 0) break;
      }
      const indexMs = round(performance.now() - indexStart);

      const queryVector = await embedder.embedQuery('latenciaqq');
      const hybridExtras = {
        query: 'latenciaqq',
        queryEmbedding: { modelId: embedder.modelId, vector: queryVector },
      };
      const withQueryHybrid = measure(hybridExtras);

      // Cold: unique queries, each one a cache miss that runs inference.
      const coldSamples = [];
      for (let i = 0; i < SAMPLE_RUNS; i++) {
        const started = performance.now();
        await embedder.embedQuery(`latenciaqq consulta única ${String(i)}`);
        coldSamples.push(performance.now() - started);
      }
      // Warm: the same query repeatedly, served from the LRU.
      const warmSamples = [];
      await embedder.embedQuery('latenciaqq');
      for (let i = 0; i < SAMPLE_RUNS; i++) {
        const started = performance.now();
        await embedder.embedQuery('latenciaqq');
        warmSamples.push(performance.now() - started);
      }
      report.hybrid = {
        model_id: embedder.modelId,
        warmup_ms: warmupMs,
        index_ms: indexMs,
        query_embedding_cold: summarize(coldSamples),
        query_embedding_warm: summarize(warmSamples),
        with_query_hybrid: withQueryHybrid,
      };
      hybridOk = report.hybrid.with_query_hybrid.p95_ms <= BUDGET_MS;
    } else {
      report.hybrid = { skipped: 'pinned model not installed (run: pnpm embeddings:setup)' };
    }

    // When the model is installed the hybrid section must exist: a skipped hybrid gate is a failure.
    report.pass =
      report.with_query.p95_ms <= BUDGET_MS &&
      hybridOk &&
      (modelInstalled || report.hybrid.skipped !== undefined);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = report.pass ? 0 : 1;
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
}

function round(value) {
  return Math.round(value * 100) / 100;
}
