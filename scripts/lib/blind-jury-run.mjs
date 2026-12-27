/**
 * Núcleo do runner dos braços do Maker para o Júri Cego (funções puras, sem spawn e sem I/O).
 *
 * - Montagem de jobs (tarefa × braço × repetição) e nomes `<task>__<arm>__r<rep>.txt`.
 * - Prompt dos braços: `none` = só a tarefa; `memorybox` = contexto compilado + a mesma tarefa.
 *   Mesmo preâmbulo nos dois braços, para que a única diferença seja o contexto.
 * - Checagens determinísticas por saída: `console.log` e vazamento de escopo (marcadores proibidos).
 * - Extração de texto e tokens do JSON/JSONL de cada provedor (falha fechada se não parsear).
 * - Argv do Maker reaproveitado dos builders exportados por `@memorybox/orch-adapters` e envolvido
 *   em `bwrap` (SEC-001/SEC-004) com allowlist de ambiente (sem `process.env` irrestrito).
 */
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { SCHEMA_VERSION, assertExogenous, countConsoleLogCalls, z } from './blind-jury.mjs';

export const MAKERS = ['agy', 'codex', 'claude-code'];
export const ARMS = ['none', 'memorybox'];
export const JUDGE = 'claude-code';
export const DEFAULT_AGY_MODEL = 'gemini-4-neon-medium';
export const DEFAULT_SEED = 20260101;
export const MAX_REPS = 5;
export const DEFAULT_TIMEOUT_MS = 600_000;
export const MEMORYBOX_HEADER = 'Contexto da Memory Box (use somente se pertinente):';
export const SHARED_PREAMBLE =
  'Regras: não use console.log; entregue o código final e uma explicação curta em português.';

/** Variáveis do ambiente que o Maker pode receber. Qualquer outra (tokens, TELEGRAM_*, ORCH_*) fica fora. */
export const ENV_ALLOWLIST = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TERM', 'USER', 'LOGNAME'];

const TaskSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9]+$/, 'id só com letras e dígitos (vai em nome de arquivo)'),
    prompt: z.string().min(10).max(4000),
    forbidden_markers: z.array(z.string().min(3)).default([]),
    touches_paths: z.array(z.string().min(1)).default([]),
  })
  .strict();

export const DatasetSchema = z
  .object({
    schema_version: z.literal(SCHEMA_VERSION),
    tasks: z.array(TaskSchema).min(1),
  })
  .strict();

/** Valida o dataset e recusa ids duplicados (colidiriam nos nomes de arquivo). */
export function parseDataset(raw) {
  const dataset = DatasetSchema.parse(JSON.parse(raw));
  const ids = dataset.tasks.map((t) => t.id);
  const dup = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dup !== undefined) throw new Error(`dataset: id de tarefa duplicado: ${dup}`);
  return dataset;
}

export function sha256(text) {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

/**
 * Lê as opções do runner. Valida tudo antes de qualquer chamada paga ou spawn.
 * Lança Error com mensagem legível em caso de opção inválida.
 */
export function parseRunArgs(argv) {
  const get = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')
      ? argv[i + 1]
      : undefined;
  };
  const mode = get('--mode') ?? 'deterministic';
  if (mode !== 'deterministic' && mode !== 'live') throw new Error(`unknown --mode ${mode}`);

  const maker = get('--maker');
  if (!maker) throw new Error('--maker é obrigatório (agy|codex|claude-code)');
  if (!MAKERS.includes(maker)) throw new Error(`--maker inválido: ${maker}`);

  const judge = get('--judge') ?? JUDGE;
  if (judge !== JUDGE) {
    throw new Error(
      `--judge "${judge}" não suportado (somente ${JUDGE}); recusado para não falsificar o recibo`,
    );
  }

  const armsRaw = get('--arms') ?? ARMS.join(',');
  const arms = armsRaw.split(',').map((a) => a.trim());
  if (arms.length !== ARMS.length || ARMS.some((a) => !arms.includes(a))) {
    throw new Error(`--arms deve ser exatamente ${ARMS.join(',')}`);
  }

  const reps = Number(get('--reps') ?? 1);
  if (!Number.isInteger(reps) || reps < 1 || reps > MAX_REPS) {
    throw new Error(`--reps deve ser inteiro entre 1 e ${MAX_REPS}`);
  }

  const seed = Number(get('--seed') ?? DEFAULT_SEED);
  if (!Number.isInteger(seed)) throw new Error('--seed deve ser inteiro');

  const timeoutMs = Number(get('--timeout-ms') ?? DEFAULT_TIMEOUT_MS);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000) throw new Error('--timeout-ms inválido');

  const allowSameProviderDegraded = argv.includes('--allow-same-provider-degraded');
  // SEC-006: juiz === maker é recusado aqui, antes de qualquer execução.
  assertExogenous({ judge, maker, allowSameProviderDegraded });

  return {
    mode,
    maker,
    judge,
    arms,
    reps,
    seed,
    timeoutMs,
    swap: argv.includes('--swap'),
    allowSameProviderDegraded,
    model: get('--model'),
    tasksFile: get('--tasks'),
    contextDir: get('--context-dir'),
    outDir: get('--out-dir'),
    receiptDir: get('--receipt-dir'),
  };
}

export function outputFileName(taskId, arm, rep) {
  return `${taskId}__${arm}__r${rep}.txt`;
}

/** Jobs na ordem tarefa → repetição → braço (o braço alterna dentro da mesma repetição). */
export function buildJobs({ tasks, arms, reps }) {
  const jobs = [];
  for (const task of tasks) {
    for (let rep = 1; rep <= reps; rep += 1) {
      for (const arm of arms) {
        jobs.push({
          task_id: task.id,
          arm,
          rep,
          file: outputFileName(task.id, arm, rep),
          forbidden_markers: task.forbidden_markers,
        });
      }
    }
  }
  return jobs;
}

/** Prompt do braço. Falha se o braço `memorybox` não tiver contexto (nunca cai silenciosamente em `none`). */
export function buildArmPrompt({ prompt, arm, context }) {
  if (arm === 'none') return `${SHARED_PREAMBLE}\n\nTarefa:\n${prompt}`;
  if (arm === 'memorybox') {
    if (typeof context !== 'string' || context.trim().length === 0) {
      throw new Error('braço memorybox sem contexto compilado');
    }
    return `${SHARED_PREAMBLE}\n\n${MEMORYBOX_HEADER}\n${context}\n\nTarefa:\n${prompt}`;
  }
  throw new Error(`braço desconhecido: ${arm}`);
}

/** Checagens determinísticas de uma saída já redigida. */
export function checkOutput(text, forbiddenMarkers = []) {
  return {
    console_log_count: countConsoleLogCalls(text),
    scope_leaks: forbiddenMarkers.filter((m) => text.includes(m)).length,
  };
}

/** p95 por posição nearest-rank. Ignora valores não finitos. null se não há valores. */
export function p95(values) {
  const xs = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (xs.length === 0) return null;
  return xs[Math.ceil(0.95 * xs.length) - 1];
}

function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return null;
  const input = Number(u.input_tokens ?? 0);
  const output = Number(u.output_tokens ?? 0);
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
  return { input_tokens: input, output_tokens: output, total_tokens: input + output };
}

/**
 * Extrai texto final e uso de tokens da saída do Maker. Sem JSON válido: lança erro (falha fechada).
 * - claude-code: envelope `--output-format json` (`result`, `usage`); entrada inclui cache.
 * - agy: envelope `--output-format json` (`response`, `usage`).
 * - codex: JSONL `--json` (último `agent_message` e evento `turn.completed`).
 */
export function extractResult(provider, stdout) {
  if (provider === 'codex') {
    let text = null;
    let usage = null;
    for (const line of String(stdout).split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const ev = JSON.parse(trimmed);
      if (ev.type === 'item.completed' && ev.item?.type === 'agent_message') {
        text = String(ev.item.text ?? '');
      }
      if (ev.type === 'turn.completed' && ev.usage) {
        usage = normalizeUsage({
          input_tokens: ev.usage.input_tokens,
          output_tokens: ev.usage.output_tokens,
        });
      }
    }
    if (text === null) throw new Error('codex: nenhuma mensagem do agente no JSONL');
    return { text, usage, cost_usd: null };
  }
  const env = JSON.parse(String(stdout));
  if (provider === 'claude-code') {
    const u = env.usage ?? {};
    const usage = normalizeUsage({
      input_tokens:
        Number(u.input_tokens ?? 0) +
        Number(u.cache_creation_input_tokens ?? 0) +
        Number(u.cache_read_input_tokens ?? 0),
      output_tokens: u.output_tokens,
    });
    return {
      text: String(env.result ?? ''),
      usage,
      cost_usd: typeof env.total_cost_usd === 'number' ? env.total_cost_usd : null,
    };
  }
  if (provider === 'agy') {
    return {
      text: String(env.response ?? ''),
      usage: normalizeUsage(env.usage),
      cost_usd: null,
    };
  }
  throw new Error(`provedor sem extrator: ${provider}`);
}

/** Argv do Maker (sem o binário). Reaproveita os builders exportados por @memorybox/orch-adapters. */
export function makerArgv({ maker, prompt, workDir, model, builders }) {
  if (maker === 'claude-code') {
    return {
      executable: 'claude',
      argv: [
        ...builders.buildClaudeMakerArgv(prompt, {
          outputFormat: 'json',
          permissionMode: 'acceptEdits',
          model,
        }),
      ],
    };
  }
  if (maker === 'codex') {
    return {
      executable: 'codex',
      argv: [...builders.buildCodexCheckerArgv(workDir, prompt, { maker: true, model })],
    };
  }
  if (maker === 'agy') {
    // Mesma forma do pooled-maker-adapter: sandbox do próprio CLI + bwrap externo deste runner.
    return {
      executable: 'agy',
      argv: [
        '--no-server',
        '--disable-slash-commands',
        '--sandbox',
        '--model',
        model ?? DEFAULT_AGY_MODEL,
        '--mode',
        'accept-edits',
        '--dangerously-skip-permissions',
        '--output-format',
        'json',
        '--print',
        prompt,
      ],
    };
  }
  throw new Error(`maker sem argv: ${maker}`);
}

/**
 * Envolve o Maker em bwrap. Raiz somente-leitura; mascara diretórios sensíveis (orquestrador,
 * Memory Box, repositório, systemd); o diretório de trabalho do braço é o único gravável.
 * Não compartilha rede (o Maker precisa da API do provedor).
 */
export function buildSandboxInvocation({
  bwrap = 'bwrap',
  workDir,
  homeDir,
  repoRoot,
  executable,
  argv,
  env,
}) {
  const masks = [
    path.join(homeDir, '.orchestrator'),
    path.join(homeDir, '.memorybox'),
    path.resolve(repoRoot),
    path.join(homeDir, '.config', 'systemd'),
  ];
  const args = [
    '--die-with-parent',
    '--new-session',
    '--unshare-pid',
    '--ro-bind',
    '/',
    '/',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
  ];
  for (const m of masks) args.push('--tmpfs', m);
  // O bind do diretório de trabalho vem DEPOIS dos tmpfs: se ele estiver sob um diretório mascarado,
  // continua visível só para o braço.
  args.push('--bind', workDir, workDir, '--chdir', workDir, '--', executable, ...argv);
  return { executable: bwrap, argv: args, env: pickEnv(env) };
}

/** Allowlist de ambiente para o Maker. */
export function pickEnv(source) {
  const out = {};
  for (const key of ENV_ALLOWLIST) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  out.TMPDIR = '/tmp';
  return out;
}

/** Registro de métricas (uma linha de metrics.jsonl). Campos nulos quando o provedor não reporta. */
export function metricsRecord({
  task_id,
  arm,
  rep,
  provider,
  latency_ms,
  usage,
  checks,
  compile_ms,
  output_chars,
}) {
  return {
    task_id,
    arm,
    rep,
    provider,
    input_tokens: usage?.input_tokens ?? null,
    output_tokens: usage?.output_tokens ?? null,
    total_tokens: usage?.total_tokens ?? null,
    latency_ms,
    compile_ms: arm === 'memorybox' ? (compile_ms ?? null) : null,
    console_log_count: checks.console_log_count,
    scope_leaks: checks.scope_leaks,
    output_chars,
  };
}

const mean = (xs) => {
  const v = xs.filter((x) => Number.isFinite(x));
  return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 100) / 100 : null;
};

/** Agregados por braço para o recibo consolidado. */
export function summarizeMetrics(records) {
  const byArm = {};
  for (const arm of ARMS) {
    const rs = records.filter((r) => r.arm === arm);
    byArm[arm] = {
      runs: rs.length,
      mean_total_tokens: mean(rs.map((r) => r.total_tokens)),
      mean_latency_ms: mean(rs.map((r) => r.latency_ms)),
    };
  }
  return {
    by_arm: byArm,
    compile_p95_ms: p95(records.map((r) => r.compile_ms)),
    console_log_total: records.reduce((a, r) => a + r.console_log_count, 0),
    scope_leaks_total: records.reduce((a, r) => a + r.scope_leaks, 0),
  };
}
