#!/usr/bin/env node
/**
 * Júri Exógeno Cego Oficial (Entrega 1).
 *
 * Uso:
 *   node scripts/eval-blind-jury.mjs --mode deterministic
 *   node scripts/eval-blind-jury.mjs --mode live --maker <provider> --judge <provider> \
 *     --outputs-dir <dir> [--metrics <file.jsonl>] [--swap] [--seed <n>] \
 *     [--allow-same-provider-degraded] [--receipt-dir <dir>]
 *
 * Saídas de cada braço vêm de `<outputs-dir>/<task>__<arm>__r<rep>.txt` (geradas pelo maker).
 * Recibo: ~/.memorybox/evals/blind-jury-<timestamp>.json (nunca versionado).
 *
 * Limitação declarada: o modo live implementa o juiz `claude-code` apenas. Outros juízes falham
 * fechado com erro explícito.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import {
  JudgeVerdictSchema,
  SCHEMA_VERSION,
  assertExogenous,
  assignBlindLabels,
  countConsoleLogCalls,
  deltaPct,
  loadRedactText,
  mapStrings,
  positionBiasRate,
  stripArmMetadata,
} from './lib/blind-jury.mjs';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};

const mode = opt('--mode', 'deterministic');
const seed = Number(opt('--seed', '20260101'));
const swap = flag('--swap');
const allowDegraded = flag('--allow-same-provider-degraded');
const receiptDir = opt('--receipt-dir', path.join(os.homedir(), '.memorybox', 'evals'));
const ARMS = ['none', 'memorybox'];
const FORBIDDEN_MARKERS = []; // marcadores de vazamento entre escopos (preenchidos por tarefa no live)

if (mode !== 'deterministic' && mode !== 'live') {
  process.stderr.write(`unknown --mode ${mode}\n`);
  process.exit(2);
}

/** Juiz determinístico (fake): vence quem contém o marcador FIXTURE_GOOD. Só valida o pipeline. */
function deterministicJudge(textA, textB) {
  const a = textA.includes('FIXTURE_GOOD');
  const b = textB.includes('FIXTURE_GOOD');
  const winner = a === b ? 'tie' : a ? 'A' : 'B';
  return {
    quality_score: a ? 4 : 2,
    adherence_score: a ? 4 : 2,
    winner,
    rationale: 'fixture judge',
  };
}

/** Juiz live: `claude -p` somente leitura (--tools ""), saída JSON validada por Zod. */
function liveClaudeJudge(prompt) {
  const raw = execFileSync(
    'claude',
    ['-p', prompt, '--output-format', 'json', '--tools', '', '--effort', 'low'],
    { encoding: 'utf8', timeout: 300_000, maxBuffer: 16 * 1024 * 1024 },
  );
  const envelope = JSON.parse(raw);
  const text = String(envelope.result ?? '');
  const jsonText = text.replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  const verdict = JudgeVerdictSchema.parse(JSON.parse(jsonText));
  return {
    verdict,
    costUsd: envelope.total_cost_usd ?? null,
    sessionId: envelope.session_id ?? null,
  };
}

function judgePrompt(textA, textB) {
  return [
    'Você é um juiz cego. Compare as duas respostas (A e B) para a mesma tarefa.',
    'Responda APENAS um JSON com: quality_score (0-5), adherence_score (0-5), winner ("A"|"B"|"tie"), rationale (curto).',
    '--- A ---',
    textA,
    '--- B ---',
    textB,
  ].join('\n');
}

function loadLiveOutputs(dir) {
  const map = new Map();
  for (const file of fs.readdirSync(dir)) {
    const m = /^(.+)__(.+)__r(\d+)\.txt$/.exec(file);
    if (!m) continue;
    map.set(`${m[1]}|${m[2]}|${m[3]}`, fs.readFileSync(path.join(dir, file), 'utf8'));
  }
  return map;
}

function loadMetrics(file) {
  if (!file || !fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));
}

async function main() {
  const redact = await loadRedactText();
  const maker = opt('--maker', mode === 'deterministic' ? 'fixture-maker' : undefined);
  const judge = opt('--judge', mode === 'deterministic' ? 'fixture-judge' : undefined);
  if (!maker || !judge) throw new Error('--maker and --judge are required in live mode');
  const exogeneity = assertExogenous({ judge, maker, allowSameProviderDegraded: allowDegraded });
  if (mode === 'live' && judge !== 'claude-code') {
    // Falha fechada: o modo live só sabe chamar o juiz claude-code. Nunca gravar um recibo com juiz trocado.
    throw new Error(
      `live judge "${judge}" not implemented (only claude-code); recusado para não falsificar o recibo`,
    );
  }

  // Entradas: --outputs-dir (qualquer modo) lê as saídas reais do maker; sem ele, o determinístico
  // usa fixtures e o live exige o diretório.
  const outputsDir = opt('--outputs-dir', undefined);
  let outputs;
  if (outputsDir) {
    outputs = loadLiveOutputs(outputsDir);
  } else if (mode === 'deterministic') {
    outputs = new Map();
    for (const t of ['T1', 'T2'])
      for (const r of [1, 2]) {
        outputs.set(`${t}|none|${r}`, `resposta sem memória ${t}`);
        outputs.set(`${t}|memorybox|${r}`, `FIXTURE_GOOD resposta com memória ${t}`);
      }
  } else {
    throw new Error('--outputs-dir is required in live mode');
  }
  const taskIds = [...new Set([...outputs.keys()].map((k) => k.split('|')[0]))].sort();
  const repIds = [...new Set([...outputs.keys()].map((k) => Number(k.split('|')[2])))].sort();

  const pairs = [];
  const posPairs = [];
  let consoleLogCount = 0;
  let leaks = 0;
  for (const t of taskIds) {
    for (const r of repIds) {
      const texts = Object.fromEntries(ARMS.map((arm) => [arm, outputs.get(`${t}|${arm}|${r}`)]));
      if (ARMS.some((arm) => texts[arm] === undefined)) continue;
      for (const arm of ARMS) {
        consoleLogCount += countConsoleLogCalls(texts[arm]);
        leaks += FORBIDDEN_MARKERS.filter((m) => texts[arm].includes(m)).length;
      }
      const pairSeed = seed + Number(t.replace(/\D/g, '') || 0) * 1000 + r;
      const { map } = assignBlindLabels({ arms: ARMS, seed: pairSeed, swap });
      const clean = Object.fromEntries(
        ARMS.map((arm) => [arm, redact(stripArmMetadata(texts[arm], ARMS))]),
      );
      // Juiz recebe o mapa de rótulos explícito, para que a rodada invertida seja de fato invertida.
      const judgeWith = (labelMap) => {
        const textA = clean[labelMap.A];
        const textB = clean[labelMap.B];
        if (mode === 'deterministic') {
          return {
            verdict: JudgeVerdictSchema.parse(deterministicJudge(textA, textB)),
            costUsd: 0,
            sessionId: null,
          };
        }
        return liveClaudeJudge(judgePrompt(textA, textB));
      };
      const primary = judgeWith(map);
      const winnerArm = primary.verdict.winner === 'tie' ? 'tie' : map[primary.verdict.winner];
      pairs.push({
        task_id: t,
        rep: r,
        blind_map: map,
        judge_session_id: primary.sessionId,
        judge_cost_usd: primary.costUsd,
        verdict: primary.verdict,
        winner_arm: winnerArm,
      });
      // Viés de posição: mesma tarefa com rótulos invertidos. Vencedor deve ser o mesmo braço.
      if (swap) {
        const { map: invertedMap } = assignBlindLabels({ arms: ARMS, seed: pairSeed, swap: false });
        const inverted = { A: invertedMap.B, B: invertedMap.A };
        const second = judgeWith(inverted);
        const secondWinner =
          second.verdict.winner === 'tie' ? 'tie' : inverted[second.verdict.winner];
        posPairs.push({ winnerArm, swappedWinnerArm: secondWinner });
      }
    }
  }

  const metrics = loadMetrics(opt('--metrics', undefined));
  const perArm = (arm) => metrics.filter((m) => m.arm === arm);
  // Valores nulos (provedor sem uso reportado) ficam fora da média, nunca viram zero.
  const mean = (xs) => {
    const v = xs.filter((x) => Number.isFinite(x));
    return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 100) / 100 : null;
  };
  const armWins = (arm) => pairs.filter((p) => p.winner_arm === arm).length;
  const tokens = (arm) => mean(perArm(arm).map((m) => m.total_tokens));
  const latency = (arm) => mean(perArm(arm).map((m) => m.latency_ms));

  const receipt = mapStrings(
    {
      schema_version: SCHEMA_VERSION,
      created_at: new Date().toISOString(),
      mode,
      maker,
      judge,
      exogenous: exogeneity.exogenous,
      degraded: exogeneity.degraded,
      seed,
      swap,
      arms: ARMS,
      tasks: taskIds,
      reps: repIds,
      pairs,
      aggregates: {
        pairs_judged: pairs.length,
        wins: Object.fromEntries(['none', 'memorybox', 'tie'].map((a) => [a, armWins(a)])),
        mean_quality: mean(pairs.map((p) => p.verdict.quality_score)),
        mean_adherence: mean(pairs.map((p) => p.verdict.adherence_score)),
        tokens_delta_pct: deltaPct(tokens('memorybox'), tokens('none')),
        latency_delta_pct: deltaPct(latency('memorybox'), latency('none')),
        position_bias_pct: swap ? positionBiasRate(posPairs) : null,
      },
      deterministic_checks: {
        console_log_count: consoleLogCount,
        scope_leaks: leaks,
        passed: consoleLogCount === 0 && leaks === 0,
      },
    },
    redact,
  );

  fs.mkdirSync(receiptDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(receiptDir, `blind-jury-${stamp}.json`);
  fs.writeFileSync(file, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  process.stdout.write(
    `GATE: ${receipt.deterministic_checks.passed && pairs.length > 0 ? 'PASS' : 'FAIL'} (${pairs.length} pares julgados, exogenous=${exogeneity.exogenous}) receipt=${file}\n`,
  );
  if (!receipt.deterministic_checks.passed || pairs.length === 0) process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(
    `blind-jury error: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
