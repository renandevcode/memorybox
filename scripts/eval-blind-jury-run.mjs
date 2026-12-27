#!/usr/bin/env node
/**
 * Runner dos braços do Maker para o Júri Exógeno Cego.
 *
 * Uso:
 *   node scripts/eval-blind-jury-run.mjs --mode deterministic --maker agy [--judge claude-code]
 *   node scripts/eval-blind-jury-run.mjs --mode live --maker agy --context-dir <dir> \
 *     [--tasks evals/blind-jury-tasks.json] [--arms none,memorybox] [--reps 1] [--swap] \
 *     [--seed <n>] [--model <id>] [--out-dir <dir>] [--receipt-dir <dir>] [--timeout-ms <n>] \
 *     [--allow-same-provider-degraded]
 *
 * Fluxo: para cada tarefa × repetição × braço, executa o Maker isolado (um processo por chamada,
 * dentro de bwrap), grava `<out>/<task>__<arm>__r<rep>.txt` já redigido (SEC-008) e uma linha em
 * `<out>/metrics.jsonl`. Depois encadeia `eval-blind-jury.mjs` (o juiz não é reimplementado aqui)
 * e grava o recibo consolidado `~/.memorybox/evals/blind-jury-run-<timestamp>.json`.
 *
 * Modo live: contexto do braço `memorybox` vem de `<context-dir>/<task>.txt` (+ sidecar opcional
 * `<task>.compile.json` com `{ "compile_ms": n }`). Sem contexto para uma tarefa, falha antes de
 * qualquer chamada paga. Modo deterministic: Maker fixo, nenhuma chamada a provedor.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SCHEMA_VERSION, loadRedactText, mapStrings } from './lib/blind-jury.mjs';
import {
  DEFAULT_AGY_MODEL,
  buildArmPrompt,
  buildJobs,
  buildSandboxInvocation,
  checkOutput,
  extractResult,
  makerArgv,
  metricsRecord,
  parseDataset,
  parseRunArgs,
  sha256,
  summarizeMetrics,
} from './lib/blind-jury-run.mjs';
import { hasBinary } from './lib/live-smoke.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_TASKS = path.join(ROOT, 'evals', 'blind-jury-tasks.json');
const JURY_SCRIPT = path.join(ROOT, 'scripts', 'eval-blind-jury.mjs');
const MAX_BUFFER = 32 * 1024 * 1024;
const DETERMINISTIC_CONTEXT = 'contexto fixture determinístico';

function fail(message, code = 2) {
  process.stderr.write(`blind-jury-run: ${message}\n`);
  process.exitCode = code;
}

/** Maker determinístico: só para validar o pipeline. Responde com o marcador quando há contexto. */
function deterministicMakerText(prompt, taskId) {
  const withContext = prompt.includes('Contexto da Memory Box');
  return withContext
    ? `FIXTURE_GOOD resposta com memória ${taskId}`
    : `resposta sem memória ${taskId}`;
}

function loadContext(contextDir, taskId, redact) {
  const file = path.join(contextDir, `${taskId}.txt`);
  if (!fs.existsSync(file)) throw new Error(`contexto ausente para ${taskId}: ${file}`);
  const context = redact(fs.readFileSync(file, 'utf8'));
  const sidecar = path.join(contextDir, `${taskId}.compile.json`);
  let compileMs = null;
  if (fs.existsSync(sidecar)) {
    const parsed = JSON.parse(fs.readFileSync(sidecar, 'utf8'));
    if (typeof parsed.compile_ms !== 'number' || !Number.isFinite(parsed.compile_ms)) {
      throw new Error(`compile_ms inválido em ${sidecar}`);
    }
    compileMs = parsed.compile_ms;
  }
  return { context, compileMs };
}

/** Executa um Maker dentro de bwrap. Qualquer falha lança erro (o run inteiro falha fechado). */
function runLiveMaker({ maker, prompt, workDir, model, timeoutMs, builders, redact }) {
  const bin = makerArgv({ maker, prompt, workDir, model, builders });
  const sandboxed = buildSandboxInvocation({
    workDir,
    homeDir: os.homedir(),
    repoRoot: ROOT,
    executable: bin.executable,
    argv: bin.argv,
    env: process.env,
  });
  const t0 = performance.now();
  const res = spawnSync(sandboxed.executable, sandboxed.argv, {
    cwd: workDir,
    env: sandboxed.env,
    encoding: 'utf8',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    maxBuffer: MAX_BUFFER,
  });
  const latencyMs = Math.round(performance.now() - t0);
  if (res.error) throw new Error(`${maker}: ${redact(res.error.message)}`);
  if (res.status !== 0) {
    throw new Error(
      `${maker} saiu com código ${res.status}: ${redact(String(res.stderr).slice(0, 400))}`,
    );
  }
  return { ...extractResult(maker, res.stdout), latencyMs };
}

function loadBuilders() {
  return import(pathToFileURL(path.join(ROOT, 'packages/orch-adapters/dist/index.js')).href);
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

async function main() {
  let cfg;
  try {
    cfg = parseRunArgs(process.argv.slice(2));
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  const redact = await loadRedactText();
  const tasksFile = cfg.tasksFile ?? DEFAULT_TASKS;
  const rawDataset = fs.readFileSync(tasksFile, 'utf8');
  const dataset = parseDataset(rawDataset);
  const receiptDir = cfg.receiptDir ?? path.join(os.homedir(), '.memorybox', 'evals');
  const runStamp = stamp();
  const runDir = cfg.outDir ?? path.join(receiptDir, `blind-jury-run-${runStamp}`);
  const jobs = buildJobs({ tasks: dataset.tasks, arms: cfg.arms, reps: cfg.reps });

  // Pré-checagens (falha fechada antes de qualquer chamada paga).
  const live = cfg.mode === 'live';
  const contexts = new Map();
  let builders = null;
  if (live) {
    if (!cfg.contextDir) return fail('--context-dir é obrigatório no modo live');
    if (!hasBinary(cfg.maker === 'claude-code' ? 'claude' : cfg.maker)) {
      return fail(`binário do maker ausente no PATH: ${cfg.maker}`);
    }
    const probe = spawnSync('bwrap', ['--version'], { encoding: 'utf8' });
    if (probe.status !== 0) return fail('bwrap indisponível: recusado (SEC-001/SEC-004)');
    for (const task of dataset.tasks) {
      if (cfg.arms.includes('memorybox')) {
        contexts.set(task.id, loadContext(cfg.contextDir, task.id, redact));
      }
    }
    builders = await loadBuilders();
  }

  fs.mkdirSync(path.join(runDir, 'work'), { recursive: true });
  const records = [];
  try {
    for (const job of jobs) {
      const taskPrompt = dataset.tasks.find((t) => t.id === job.task_id).prompt;
      const ctx = contexts.get(job.task_id);
      const prompt = buildArmPrompt({
        prompt: taskPrompt,
        arm: job.arm,
        context:
          job.arm === 'memorybox' ? (live ? ctx?.context : DETERMINISTIC_CONTEXT) : undefined,
      });
      let text;
      let usage;
      let latencyMs;
      let provider = cfg.maker;
      if (live) {
        const workDir = path.join(runDir, 'work', job.file.replace(/\.txt$/, ''));
        fs.mkdirSync(workDir, { recursive: true });
        const out = runLiveMaker({
          maker: cfg.maker,
          prompt,
          workDir,
          model: cfg.model,
          timeoutMs: cfg.timeoutMs,
          builders,
          redact,
        });
        text = out.text;
        usage = out.usage;
        latencyMs = out.latencyMs;
      } else {
        text = deterministicMakerText(prompt, job.task_id);
        usage = {
          input_tokens: Math.ceil(prompt.length / 4),
          output_tokens: Math.ceil(text.length / 4),
          total_tokens: Math.ceil(prompt.length / 4) + Math.ceil(text.length / 4),
        };
        latencyMs = 0;
        provider = 'deterministic';
      }
      const clean = redact(text);
      fs.writeFileSync(path.join(runDir, job.file), clean, 'utf8');
      records.push(
        metricsRecord({
          task_id: job.task_id,
          arm: job.arm,
          rep: job.rep,
          provider,
          latency_ms: latencyMs,
          usage,
          checks: checkOutput(clean, job.forbidden_markers),
          compile_ms: job.arm === 'memorybox' ? (live ? ctx?.compileMs : 0) : null,
          output_chars: clean.length,
        }),
      );
      process.stdout.write(`  [${job.file}] ${provider} ${latencyMs}ms\n`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `blind-jury-run: falha em run ao vivo (nada encadeado): ${redact(message)}\n`,
    );
    process.exitCode = 1;
    return;
  }

  const metricsPath = path.join(runDir, 'metrics.jsonl');
  fs.writeFileSync(
    metricsPath,
    records.map((r) => `${JSON.stringify(mapStrings(r, redact))}\n`).join(''),
    'utf8',
  );

  // Encadeia o júri (subprocesso: o juiz não é reimplementado aqui).
  const juryArgs = [
    JURY_SCRIPT,
    '--mode',
    cfg.mode,
    '--maker',
    cfg.maker,
    '--judge',
    cfg.judge,
    '--outputs-dir',
    runDir,
    '--metrics',
    metricsPath,
    '--seed',
    String(cfg.seed),
    '--receipt-dir',
    receiptDir,
  ];
  if (cfg.swap) juryArgs.push('--swap');
  if (cfg.allowSameProviderDegraded) juryArgs.push('--allow-same-provider-degraded');
  const jury = spawnSync(process.execPath, juryArgs, {
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    timeout: cfg.timeoutMs * 4,
  });
  const juryOut = String(jury.stdout ?? '');
  const juryErr = String(jury.stderr ?? '');
  process.stdout.write(juryOut);
  if (juryErr) process.stderr.write(redact(juryErr));
  const receiptMatch = /receipt=(\S+)/.exec(juryOut);
  const juryReceipt = receiptMatch ? JSON.parse(fs.readFileSync(receiptMatch[1], 'utf8')) : null;

  const summary = summarizeMetrics(records);
  const juryPassed = jury.status === 0 && juryReceipt?.deterministic_checks?.passed === true;
  const gate = juryPassed && summary.scope_leaks_total === 0 ? 'PASS' : 'FAIL';

  const consolidated = mapStrings(
    {
      schema_version: SCHEMA_VERSION,
      kind: 'blind-jury-run',
      created_at: new Date().toISOString(),
      mode: cfg.mode,
      maker: cfg.maker,
      maker_model: cfg.maker === 'agy' ? (cfg.model ?? DEFAULT_AGY_MODEL) : (cfg.model ?? null),
      judge: cfg.judge,
      exogenous: juryReceipt?.exogenous ?? null,
      degraded: juryReceipt?.degraded ?? null,
      seed: cfg.seed,
      swap: cfg.swap,
      arms: cfg.arms,
      reps: cfg.reps,
      tasks: dataset.tasks.map((t) => t.id),
      dataset_sha256: sha256(rawDataset),
      run_dir: runDir,
      metrics_file: metricsPath,
      metrics: summary,
      jury: {
        exit_code: jury.status,
        receipt_path: receiptMatch ? receiptMatch[1] : null,
        aggregates: juryReceipt?.aggregates ?? null,
        deterministic_checks: juryReceipt?.deterministic_checks ?? null,
      },
      gate,
    },
    redact,
  );
  fs.mkdirSync(receiptDir, { recursive: true });
  const receiptFile = path.join(receiptDir, `blind-jury-run-${runStamp}.json`);
  fs.writeFileSync(receiptFile, `${JSON.stringify(consolidated, null, 2)}\n`, 'utf8');
  process.stdout.write(
    `RUN: ${gate} (${records.length} saídas, júri exit=${jury.status}) receipt=${receiptFile}\n`,
  );
  process.exitCode = gate === 'PASS' ? 0 : 1;
}

main().catch((error) => {
  process.stderr.write(
    `blind-jury-run error: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
