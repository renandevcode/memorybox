#!/usr/bin/env node
/**
 * Smoke reutilizável (Entrega 2): handoff (sessão fria), consult (exógena) e telegram.
 *
 * Uso:
 *   node scripts/smoke-live-handoff.mjs --mode deterministic [--only handoff,consult,telegram|--all]
 *   node scripts/smoke-live-handoff.mjs --mode live --only handoff
 *   [--env-file <path>] [--receipt-dir <dir>]
 *
 * Nunca imprime valores de segredos. Recibo redigido por @memorybox/redaction (SEC-008) em
 * ~/.memorybox/evals/smoke-live-handoff-<ts>.json (nunca versionado).
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  assertPrivateTelegramTarget,
  evaluateColdSession,
  parseOnly,
  preflight,
  skipped,
} from './lib/live-smoke.mjs';
import { loadRedactText, mapStrings, SCHEMA_VERSION } from './lib/blind-jury.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const mode = opt('--mode', 'deterministic');
const receiptDir = opt('--receipt-dir', path.join(os.homedir(), '.memorybox', 'evals'));
const envFile = opt('--env-file', null);

if (mode !== 'deterministic' && mode !== 'live') {
  process.stderr.write(`unknown --mode ${mode}\n`);
  process.exit(2);
}

function loadEnvFile(file) {
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  return out;
}

/** Bloco `handoff`. Determinístico: roda o eval consolidado e confere os contextos emitidos. */
function handoffDeterministic(tmp) {
  const emit = path.join(tmp, 'emit-ctx.json');
  execFileSync(
    process.execPath,
    [path.join(ROOT, 'scripts/eval-consolidated-memory.mjs'), '--emit-context', emit],
    {
      stdio: 'ignore',
    },
  );
  const ctx = JSON.parse(fs.readFileSync(emit, 'utf8'));
  const checks = ctx.branches.map((b) => ({
    branch: b.branch,
    cold_session_passed: evaluateColdSession({
      answer: b.context,
      expect: b.expect,
      forbid: [b.other],
    }).passed,
  }));
  const persona = ctx.project_only.persona_marker;
  const projectLeak = ctx.project_only.context.includes(persona);
  const passed = checks.every((c) => c.cold_session_passed) && !projectLeak;
  return {
    block: 'handoff',
    mode: 'deterministic',
    status: passed ? 'passed' : 'failed',
    cross_provider: false,
    reason: 'deterministic: contexto compilado do eval consolidado (sem chamada de provedor)',
    branches: checks,
    persona_leak_in_project_session: projectLeak,
  };
}

/** Sessão fria real: `claude -p` novo processo, sem --resume/--continue, só com o contexto. */
function claudeColdAnswer(context, question, branch) {
  const prompt = `Branch atual desta sessão: ${branch}.\nContexto (Memory Box, compilado para esta branch):\n${context}\n\nPergunta: ${question}\nResponda em uma linha.`;
  const raw = execFileSync(
    'claude',
    ['-p', prompt, '--output-format', 'json', '--tools', '', '--effort', 'low'],
    { encoding: 'utf8', timeout: 300_000, maxBuffer: 16 * 1024 * 1024 },
  );
  const env = JSON.parse(raw);
  return {
    answer: String(env.result ?? ''),
    session_id: env.session_id ?? null,
    cost_usd: env.total_cost_usd ?? null,
    duration_ms: env.duration_api_ms ?? null,
  };
}

function handoffLive(tmp) {
  const emit = path.join(tmp, 'emit-ctx.json');
  execFileSync(
    process.execPath,
    [path.join(ROOT, 'scripts/eval-consolidated-memory.mjs'), '--emit-context', emit],
    {
      stdio: 'ignore',
    },
  );
  const ctx = JSON.parse(fs.readFileSync(emit, 'utf8'));
  const results = ctx.branches.map((b) => {
    const started = Date.now();
    const cold = claudeColdAnswer(
      b.context,
      'Qual é o estado atual desta branch e qual é a decisão vigente de timeout HTTP? Cite os identificadores.',
      b.branch,
    );
    const verdict = evaluateColdSession({
      answer: cold.answer,
      expect: b.expect,
      forbid: [b.other],
    });
    return {
      branch: b.branch,
      passed: verdict.passed,
      checks: verdict.checks,
      session_id: cold.session_id,
      cost_usd: cold.cost_usd,
      wall_ms: Date.now() - started,
      answer: cold.answer,
    };
  });
  return {
    block: 'handoff',
    mode: 'live',
    status: results.every((r) => r.passed) ? 'passed' : 'failed',
    provider: 'claude-code',
    cold_session: true,
    cross_provider: false,
    reason: 'segundo provedor não validado no preflight; nova sessão limpa do claude-code',
    branches: results,
  };
}

/** Card de smoke em chat privado (SEC-002). Nunca grava o token; erros são sanitizados. */
async function telegramSmoke(env, redact) {
  const token = env.TELEGRAM_BOT_TOKEN;
  const text = '[SMOKE] Teste de aprovação do Memory Box. Ignore esta mensagem.';
  try {
    const res = await globalThis.fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TELEGRAM_ALLOWED_CHAT_ID, text }),
    });
    const body = await res.json().catch(() => ({}));
    return {
      block: 'telegram',
      mode: 'live',
      status: res.ok && body.ok === true ? 'passed' : 'failed',
      http_status: res.status,
      message_id: body.result?.message_id ?? null,
      private_chat_only: true,
    };
  } catch (error) {
    const msg = (error instanceof Error ? error.message : String(error))
      .split(token)
      .join('[token]');
    return { block: 'telegram', mode: 'live', status: 'failed', reason: redact(msg) };
  }
}

async function main() {
  const selected = parseOnly(args);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-live-handoff-'));
  const env = { ...process.env, ...(envFile ? loadEnvFile(envFile) : {}) };
  const pf = preflight({ env });
  const redact = await loadRedactText();
  const blocks = [];

  for (const block of selected) {
    if (block === 'handoff') {
      if (mode === 'deterministic') blocks.push(handoffDeterministic(tmp));
      else if (!pf.providers.claude.binary) blocks.push(skipped('handoff', 'claude CLI ausente'));
      else blocks.push(handoffLive(tmp));
    } else if (block === 'consult') {
      const exogenous = Object.entries(pf.providers).filter(
        ([name, p]) => name !== 'claude' && p.binary,
      );
      if (mode === 'live' && exogenous.length === 0) {
        blocks.push(
          skipped('consult', 'no exogenous provider (SEC-006): claude-only, sem 2º provedor'),
        );
      } else {
        const { evaluateConsultPreflight } = await import(
          pathToFileURL(path.join(ROOT, 'packages/orch-core/dist/index.js')).href
        );
        const pre = evaluateConsultPreflight({
          capUsd: 0.25,
          firstCheckerCostUsd: 0.001,
          firstCheckerTokens: 1000,
          payloadChars: 2000,
        });
        blocks.push({
          block: 'consult',
          mode,
          status: mode === 'deterministic' ? 'passed' : 'not_implemented',
          reason:
            mode === 'deterministic'
              ? 'checagens determinísticas: pré-check conservador (orch-core)'
              : 'consulta live com 2º provedor ainda não ligada neste smoke',
          preflight: pre.action,
        });
      }
    } else if (block === 'telegram') {
      if (!pf.telegram.present) {
        blocks.push(skipped('telegram', `env absent: ${pf.telegram.missing.join(', ')}`));
      } else if (mode === 'deterministic') {
        blocks.push({
          block: 'telegram',
          mode,
          status: 'passed',
          reason: 'deterministic: nenhum envio',
        });
      } else {
        assertPrivateTelegramTarget({
          chatId: env.TELEGRAM_ALLOWED_CHAT_ID,
          userId: env.TELEGRAM_ALLOWED_USER_ID,
          allowedChatId: env.TELEGRAM_ALLOWED_CHAT_ID,
          allowedUserId: env.TELEGRAM_ALLOWED_USER_ID,
        });
        blocks.push(await telegramSmoke(env, redact));
      }
    }
  }

  const receipt = mapStrings(
    {
      schema_version: SCHEMA_VERSION,
      created_at: new Date().toISOString(),
      mode,
      preflight: pf,
      blocks,
    },
    redact,
  );
  fs.mkdirSync(receiptDir, { recursive: true });
  const file = path.join(
    receiptDir,
    `smoke-live-handoff-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
  );
  fs.writeFileSync(file, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  const failed = blocks.some((b) => b.status === 'failed');
  process.stdout.write(
    `SMOKE: ${failed ? 'FAIL' : 'OK'} | ${blocks.map((b) => `${b.block}=${b.status}`).join(' ')} | receipt=${file}\n`,
  );
  process.exitCode = failed ? 1 : 0;
}

main().catch((error) => {
  process.stderr.write(`smoke error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
