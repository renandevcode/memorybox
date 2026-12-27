#!/usr/bin/env node
/**
 * Gerador do fixture de fatos + gate de pré-condição do context_compile.
 *
 * Uso:
 *   node scripts/eval-fact-fixture.mjs --out-ctx <dir> [--tasks <json>] [--fixture <json>]
 *     [--db-dir <dir>] [--samples <n>] [--receipt-dir <dir>]
 *
 * - NUNCA abre ~/.memorybox/index.sqlite: o banco é recriado em --db-dir (padrão: /tmp).
 * - Semeia fatos realistas nos 3 escopos + WorkItem/WorkCheckpoint ativo.
 * - Chama o MESMO handler MCP (ToolRouter.dispatch('context_compile')) para cada tarefa.
 * - Grava <out-ctx>/<task>.txt (briefing redigido, SEC-008) e <task>.compile.json com compile_ms
 *   = p95 nearest-rank de N medições reais de context_compile.
 * - Gate: fact_ids > 0, fato esperado presente e nenhum marcador proibido no briefing (em 6/6).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadRedactText } from './lib/blind-jury.mjs';
import { gateFixtureRecall, parseFixture, resolveProjectId } from './lib/fact-fixture.mjs';
import { p95 } from './lib/blind-jury-run.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const outCtx = opt('--out-ctx', null);
const tasksFile = opt('--tasks', path.join(ROOT, 'evals', 'blind-jury-tasks.json'));
const fixtureFile = opt('--fixture', path.join(ROOT, 'evals', 'fact-fixture.json'));
const dbDir = opt('--db-dir', path.join(os.tmpdir(), 'mb-fact-fixture'));
const samples = Number(opt('--samples', '30'));
const receiptDir = opt('--receipt-dir', path.join(os.homedir(), '.memorybox', 'evals'));

function fail(message) {
  process.stderr.write(`eval-fact-fixture: ${message}\n`);
  process.exitCode = 2;
}

function makeSession() {
  return {
    token_id: 'tok_fixture',
    client_kind: 'claude-code',
    user_id: 'fixture-user',
    allowed_scopes: ['personal', 'project', 'org'],
    capabilities: ['context:compile', 'work:link', 'work:checkpoint', 'notes:capture'],
    tenant_id: null,
    allowed_project_ids: null,
    created_at: '2026-12-01T00:00:00.000Z',
    revoked_at: null,
  };
}

async function main() {
  if (!outCtx) return fail('--out-ctx é obrigatório');
  if (!Number.isInteger(samples) || samples < 1) return fail('--samples inválido');
  const redact = await loadRedactText();
  const fixture = parseFixture(fs.readFileSync(fixtureFile, 'utf8'));
  const tasks = JSON.parse(fs.readFileSync(tasksFile, 'utf8')).tasks;
  const { deriveRepoId, ToolRouter } = await load('packages/daemon/dist/index.js');
  const { LocalStorage } = await load('packages/storage-local/dist/index.js');
  const core = await load('packages/core/dist/index.js');
  const repoPath = ROOT;
  const repoId = deriveRepoId(repoPath);

  // Banco isolado: recriado a cada execução (nunca o ~/.memorybox real).
  if (
    path.resolve(dbDir) === path.join(os.homedir(), '.memorybox') ||
    dbDir.startsWith(path.join(os.homedir(), '.memorybox'))
  ) {
    return fail('--db-dir não pode apontar para ~/.memorybox');
  }
  fs.rmSync(dbDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dbDir, 'personal'), { recursive: true });
  const opened = LocalStorage.open({
    vaultDir: path.join(dbDir, 'personal'),
    dbPath: path.join(dbDir, 'index.sqlite'),
  });
  if (!opened.ok) return fail(`storage: ${opened.error.message}`);
  const storage = opened.value;

  const idByKey = {};
  for (const fact of fixture.facts) {
    const id = core.generateUlid();
    idByKey[fact.key] = id;
    const bodyMd = `${fact.summary}\n${fact.body}`;
    const res = storage.upsertIndexedItem({
      id,
      tenant_id: null,
      project_id: resolveProjectId(fact.project, repoId),
      scope: fact.scope,
      epistemic_type: fact.epistemic_type,
      lifecycle: fact.lifecycle,
      origin: 'human',
      title: fact.title,
      summary: fact.summary,
      body_md: bodyMd,
      valid_from: '2026-12-01T00:00:00.000Z',
      valid_to: null,
      replaces_id: null,
      related_paths: fact.related_paths,
      commit_sha: null,
      provenance: { author_id: 'fixture', source_ref: 'eval-fact-fixture', session_id: null },
      version: 1,
      content_hash: core.computeMemoryContentHash({
        title: fact.title,
        summary: fact.summary,
        body_md: bodyMd,
      }),
      updated_at: '2026-12-20T00:00:00.000Z',
    });
    if (!res.ok) return fail(`seed ${fact.key}: ${res.error.message}`);
  }

  // WorkItem + WorkCheckpoint ativo do repo (o briefing do MCP inclui o checkpoint).
  const wi = storage.upsertWorkItem({
    workspace_id: 'ws_fixture',
    repo_id: repoId,
    title: fixture.work_item.title,
  });
  if (!wi.ok) return fail(`work item: ${wi.error.message}`);
  const cp = storage.appendWorkCheckpoint({
    work_item_id: wi.value.work_item.work_item_id,
    source: 'interactive_hook',
    provider: 'claude-code',
    objective: fixture.work_item.objective,
    verified: ['fixture carregado'],
    next_action: 'rodar bateria ao vivo com memorybox',
  });
  if (!cp.ok) return fail(`checkpoint: ${cp.error.message}`);

  const router = new ToolRouter({
    storage,
    socketPath: path.join(dbDir, 'daemon.sock'),
    startedAtMs: Date.now(),
    now: () => new Date(),
  });
  const session = makeSession();

  const compileOnce = async (task) => {
    const res = await router.dispatch(session, 'context_compile', {
      repo_path: repoPath,
      task_summary: task.prompt,
      paths: task.touches_paths,
    });
    if (!res.ok) throw new Error(`context_compile: ${res.error.message}`);
    return res.value;
  };

  const factIdsByTask = {};
  const briefingByTask = {};
  const expectedByTask = {};
  const perTask = {};
  fs.mkdirSync(outCtx, { recursive: true });
  for (const task of tasks) {
    const first = await compileOnce(task);
    const times = [];
    for (let i = 0; i < samples; i += 1) {
      const t0 = performance.now();
      await compileOnce(task);
      times.push(performance.now() - t0);
    }
    const compileMs = Math.round((p95(times) ?? 0) * 100) / 100;
    factIdsByTask[task.id] = first.fact_ids ?? [];
    briefingByTask[task.id] = first.briefing ?? '';
    expectedByTask[task.id] = fixture.tasks[task.id]?.expected_fact_keys ?? [];
    perTask[task.id] = { compile_ms: compileMs, samples, fact_ids: first.fact_ids ?? [] };
    fs.writeFileSync(path.join(outCtx, `${task.id}.txt`), redact(first.briefing ?? ''), 'utf8');
    fs.writeFileSync(
      path.join(outCtx, `${task.id}.compile.json`),
      `${JSON.stringify({ compile_ms: compileMs, samples, fact_count: first.fact_ids?.length ?? 0 })}\n`,
      'utf8',
    );
  }

  const gate = gateFixtureRecall({
    tasks: tasks.map((t) => t.id),
    expectedByTask,
    idByKey,
    briefingByTask,
    factIdsByTask,
  });
  for (const row of gate.rows) {
    process.stdout.write(
      `  ${row.task}: fact_ids=${row.fact_ids_count} esperado=${row.expected_present} vazamentos=${row.leaks.length} compile_p95_ms=${perTask[row.task].compile_ms} -> ${row.pass ? 'OK' : 'FAIL'}\n`,
    );
  }
  const passed = gate.rows.filter((r) => r.pass).length;
  process.stdout.write(
    `PRECONDICAO: ${gate.pass ? 'PASS' : 'FAIL'} (${passed}/${gate.rows.length} tarefas)\n`,
  );

  fs.mkdirSync(receiptDir, { recursive: true });
  const receiptFile = path.join(
    receiptDir,
    `fact-fixture-gate-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
  );
  const receipt = redactObject(
    {
      schema_version: 1,
      kind: 'fact-fixture-gate',
      created_at: new Date().toISOString(),
      fixture: fixture.name,
      db_dir: dbDir,
      repo_id: repoId,
      samples,
      gate: gate.pass ? 'PASS' : 'FAIL',
      rows: gate.rows,
      compile: perTask,
    },
    redact,
  );
  fs.writeFileSync(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  process.stdout.write(`receipt=${receiptFile}\n`);
  process.exitCode = gate.pass ? 0 : 1;
  storage.db.close();
}

function redactObject(value, redact) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((v) => redactObject(v, redact));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactObject(v, redact)]));
  }
  return value;
}

main().catch((error) => {
  process.stderr.write(
    `eval-fact-fixture error: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
