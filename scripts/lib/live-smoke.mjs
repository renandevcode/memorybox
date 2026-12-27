/**
 * Núcleo PURO do smoke ao vivo (sem rede, sem I/O). Usado pelo script e pelos testes.
 *
 * Regras:
 * - Preflight reporta PRESENÇA de variáveis e binários, nunca valores (sem vazar segredo).
 * - Telegram: só chat privado (id > 0) e estritamente o usuário/chat permitidos (SEC-002).
 * - Consulta exógena: exige 2 provedores exógenos validados; senão `skipped (no exogenous provider)`.
 * - Sessão fria: o teste de continuidade passa só se a resposta contém o marcador esperado e
 *   NENHUM marcador de outra branch/escopo (0 vazamentos).
 */
import { spawnSync } from 'node:child_process';

export const TELEGRAM_VARS = [
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_ALLOWED_USER_ID',
  'TELEGRAM_ALLOWED_CHAT_ID',
];
export const PROVIDER_BINARIES = { claude: 'claude', codex: 'codex', agy: 'agy' };
export const BLOCKS = ['handoff', 'consult', 'telegram'];

export function parseOnly(argv) {
  const all = argv.includes('--all');
  const i = argv.indexOf('--only');
  if (all || i < 0) return [...BLOCKS];
  const picked = String(argv[i + 1] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const unknown = picked.filter((b) => !BLOCKS.includes(b));
  if (unknown.length > 0) throw new Error(`unknown block(s): ${unknown.join(', ')}`);
  return picked;
}

/** Presença de binário no PATH (nome fixo da lista, sem entrada do usuário). */
export function hasBinary(name) {
  return spawnSync('sh', ['-c', `command -v ${name}`], { stdio: 'ignore' }).status === 0;
}

/** Preflight: só presença, nunca valores. */
export function preflight({ env, binaryPresent = hasBinary }) {
  const providers = Object.fromEntries(
    Object.entries(PROVIDER_BINARIES).map(([name, bin]) => [name, { binary: binaryPresent(bin) }]),
  );
  const telegramMissing = TELEGRAM_VARS.filter((v) => !env[v] || String(env[v]).trim() === '');
  return {
    providers,
    telegram: { present: telegramMissing.length === 0, missing: telegramMissing },
  };
}

/** Telegram SEC-002: chat privado e apenas o usuário/chat configurados. */
export function assertPrivateTelegramTarget({ chatId, userId, allowedChatId, allowedUserId }) {
  const chat = Number(chatId);
  if (!Number.isInteger(chat) || chat <= 0)
    throw new Error('SEC-002: chat must be private (id > 0)');
  if (String(chatId) !== String(allowedChatId)) throw new Error('SEC-002: chat not allowed');
  if (String(userId) !== String(allowedUserId)) throw new Error('SEC-002: user not allowed');
  return true;
}

/** Continuidade em sessão fria: marcador esperado presente e nenhum marcador proibido. */
const REFUSAL =
  /n[ãa]o (tem|possu[ií]|descreve|corresponde|encontr)|nenhum handoff|n[ãa]o h[áa] handoff|not (have|describe|found)|no handoff/i;

/** Continuidade em sessão fria: marcador esperado, nenhum marcador proibido e nenhuma recusa. */
export function evaluateColdSession({ answer, expect, forbid }) {
  const checks = [
    { name: 'expected_marker_present', ok: answer.includes(expect) },
    { name: 'not_refusal', ok: !REFUSAL.test(answer) },
    ...forbid.map((m) => ({ name: `no_leak:${m}`, ok: !answer.includes(m) })),
  ];
  return { passed: checks.every((c) => c.ok), checks };
}

export function skipped(name, reason) {
  return { block: name, status: 'skipped', reason };
}
