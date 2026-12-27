/**
 * Núcleo PURO do Júri Exógeno Cego (sem I/O, sem rede).
 *
 * - Cegueira: rótulos A/B/C atribuídos por embaralhamento com seed registrada; metadados de braço,
 *   provedor e modelo são removidos das saídas antes do juiz.
 * - Redação: toda saída passa por @memorybox/redaction (SEC-008) antes de ir ao juiz e ao recibo.
 * - Exogeneidade (SEC-006): juiz === maker é recusado por padrão; só `allowSameProviderDegraded`
 *   aceita, e então o recibo marca `exogenous: false`.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { z } = createRequire(path.join(ROOT, 'packages/contracts/package.json'))('zod');
export { z };

export const LABELS = ['A', 'B', 'C', 'D'];

/** Veredito do juiz validado por Zod. */
export const JudgeVerdictSchema = z
  .object({
    quality_score: z.number().min(0).max(5),
    adherence_score: z.number().min(0).max(5),
    winner: z.enum(['A', 'B', 'tie']),
    rationale: z.string().min(1).max(600),
  })
  .strict();

/** PRNG determinístico (mulberry32) para embaralhamento reproduzível. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seededShuffle(items, seed) {
  const rand = mulberry32(seed);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Atribui rótulos cegos. `swap` inverte a ordem (checa viés de posição).
 * Retorna o mapeamento rótulo -> braço (guardado no recibo, só revelado após o julgamento).
 */
export function assignBlindLabels({ arms, seed, swap = false }) {
  if (arms.length > LABELS.length) throw new Error(`no more than ${LABELS.length} arms supported`);
  const shuffled = seededShuffle(arms, seed);
  const ordered = swap ? [...shuffled].reverse() : shuffled;
  const map = {};
  ordered.forEach((arm, i) => {
    map[LABELS[i]] = arm;
  });
  return { map, order: ordered };
}

const PROVIDER_TOKENS =
  /\b(claude[-\w.]*|codex|gemini[-\w.]*|gpt[-\w.]*|anthropic|openai|google|antigravity|agy)\b/gi;

/**
 * Remove metadados que identificam o braço ou o provedor. Heurística conservadora: substitui
 * identificadores de braço e nomes de provedor/modelo por `[omitido]`.
 */
export function stripArmMetadata(text, arms) {
  let out = String(text);
  for (const arm of arms) {
    const escaped = arm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`\\b${escaped}\\b`, 'gi'), '[omitido]');
  }
  return out.replace(PROVIDER_TOKENS, '[omitido]');
}

/**
 * Exogeneidade (SEC-006). Retorna { exogenous, degraded }.
 * Juiz === maker: recusado por padrão; com `allowSameProviderDegraded` aceita como degradado.
 */
export function assertExogenous({ judge, maker, allowSameProviderDegraded = false }) {
  if (judge !== maker) return { exogenous: true, degraded: false };
  if (!allowSameProviderDegraded) {
    throw new Error(
      `SEC-006: judge (${judge}) === maker (${maker}); use outro provedor ou --allow-same-provider-degraded (recibo marcará exogenous: false)`,
    );
  }
  return { exogenous: false, degraded: true };
}

/** Delta percentual de `treatment` vs `baseline`. null se a base é zero (não há comparação). */
export function deltaPct(treatment, baseline) {
  if (!Number.isFinite(treatment) || !Number.isFinite(baseline) || baseline === 0) return null;
  return Math.round(((treatment - baseline) / baseline) * 10000) / 100;
}

/** Resultado de viés de posição: mesma tarefa, ordem original vs invertida. */
export function positionBiasRate(pairs) {
  // pairs: [{ winnerArm: 'memorybox'|..., swappedWinnerArm: ... }]
  if (pairs.length === 0) return null;
  const inconsistent = pairs.filter((p) => p.winnerArm !== p.swappedWinnerArm).length;
  return Math.round((inconsistent / pairs.length) * 10000) / 100;
}

/** Recursively applies a string transform to every string in a JSON-like value. */
export function mapStrings(value, fn) {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, fn)]));
  }
  return value;
}

/** Carrega @memorybox/redaction (dist) — SEC-008. */
export async function loadRedactText() {
  const mod = await import(pathToFileURL(path.join(ROOT, 'packages/redaction/dist/index.js')).href);
  return (text) => mod.redactText(text).redacted;
}

export const SCHEMA_VERSION = 1;

/**
 * Conta chamadas REAIS `console.log(` em código. Menções em prosa ("sem uso de `console.log`")
 * não contam: a checagem exige o parêntese logo após o nome, e `\b` impede casar identificadores
 * que terminam em `console.log` (ex.: `myconsole.log(`).
 */
const CONSOLE_LOG_CALL = /\bconsole\.log\s*\(/g;
export function countConsoleLogCalls(text) {
  return (String(text).match(CONSOLE_LOG_CALL) ?? []).length;
}
