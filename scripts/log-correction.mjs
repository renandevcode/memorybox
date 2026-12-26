#!/usr/bin/env node
/**
 * Etapa 0 — Coletor local ultraleve de correções reais feitas a IAs.
 *
 * Grava em formato JSONL em `~/.memorybox/evals/corrections-log.jsonl` (modo 0600),
 * passando obrigatoriamente por `@memorybox/redaction` antes de persistir.
 *
 * Modos:
 *   - Interativo: `node scripts/log-correction.mjs`
 *   - One-shot:   `node scripts/log-correction.mjs --client claude-code --repo memorybox --text "..." --repeated true --checkable true --linter false --kind convention --v2-bucket invariant`
 *   - Estatísticas: `node scripts/log-correction.mjs --stats [--json]`
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import * as readline from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { redactText } from '../packages/redaction/dist/index.js';

const CLIENTS = ['claude-code', 'codex', 'antigravity', 'other'];
const KINDS = [
  'style',
  'convention',
  'architecture',
  'workflow',
  'security',
  'tool_usage',
  'domain_rule',
  'other',
];
const V2_BUCKETS = ['invariant', 'negative_memory', 'adr', 'preference', 'one_off'];
const TARGET_SAMPLE_SIZE = 50;

const DEFAULT_LOG_PATH = path.join(os.homedir(), '.memorybox', 'evals', 'corrections-log.jsonl');

const USAGE = `Usage: node scripts/log-correction.mjs [options]

Coletor local ultraleve para registrar correções reais feitas a IAs (Etapa 0).
Destino padrão: ${DEFAULT_LOG_PATH}

Modos:
  (sem --text e sem --stats)  Modo interativo guiado
  --stats                     Exibe progresso (N/50) e métricas das hipóteses
  --text <texto>              Modo one-shot (exige flags obrigatórias abaixo)

Flags one-shot:
  --client <valor>            ${CLIENTS.join(' | ')}
  --repo <nome>               Nome/slug do repositório (default: pasta atual)
  --text <texto>              Descrição curta da correção feita à IA
  --repeated <true|false>     Já teve que corrigir isso antes?
  --checkable <true|false>    Verificável deterministicamente (regex/AST/teste/gate)?
  --linter <true|false>       Já coberto por linter/formatador padrão (ESLint/Prettier/tsc)?
  --kind <valor>              ${KINDS.join(' | ')}
  --v2-bucket <valor>         (opcional) ${V2_BUCKETS.join(' | ')}

Outras opções:
  --file <path>               Caminho alternativo do arquivo JSONL
  --dry-run                   Valida e imprime o registro sem gravar em disco
  --json                      Saída JSON estruturada (para --stats ou --dry-run)
  -h, --help                  Exibe esta ajuda
`;

function assertNotExecutor() {
  if (process.env.MEMORYBOX_ROLE === 'executor') {
    process.stderr.write(
      'Error: log-correction.mjs recusou execução porque MEMORYBOX_ROLE=executor.\n',
    );
    process.exitCode = 1;
    return false;
  }
  return true;
}

function parseBooleanInput(raw, fieldName) {
  if (typeof raw !== 'string') {
    throw new Error(`Campo "${fieldName}" deve ser booleano (true/false ou s/n).`);
  }
  const norm = raw.trim().toLowerCase();
  if (['true', '1', 's', 'sim', 'y', 'yes'].includes(norm)) {
    return true;
  }
  if (['false', '0', 'n', 'nao', 'não', 'no'].includes(norm)) {
    return false;
  }
  throw new Error(`Valor inválido para "${fieldName}": "${raw}". Use true/false ou s/n.`);
}

function parseEnumInput(raw, allowed, fieldName, allowEmpty = false) {
  const trimmed = (raw ?? '').trim();
  if (trimmed.length === 0) {
    if (allowEmpty) {
      return undefined;
    }
    throw new Error(`Campo "${fieldName}" é obrigatório (${allowed.join(' | ')}).`);
  }

  const numeric = Number(trimmed);
  if (Number.isInteger(numeric) && numeric >= 1 && numeric <= allowed.length) {
    return allowed[numeric - 1];
  }

  const lower = trimmed.toLowerCase();
  if (allowed.includes(lower)) {
    return lower;
  }
  throw new Error(
    `Valor inválido para "${fieldName}": "${raw}". Permitidos: ${allowed.join(', ')}`,
  );
}

async function ensureSecureLogDir(filePath) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await fs.chmod(dir, 0o700);
  } catch {
    // Best-effort on filesystems that ignore chmod.
  }
}

async function appendRecord(filePath, record) {
  await ensureSecureLogDir(filePath);
  const line = `${JSON.stringify(record)}\n`;
  await fs.appendFile(filePath, line, { encoding: 'utf8', mode: 0o600 });
  try {
    await fs.chmod(filePath, 0o600);
  } catch {
    // Best-effort on filesystems that ignore chmod.
  }
}

async function readRecords(filePath) {
  let raw;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return { records: [], malformedLines: 0 };
    }
    throw error;
  }

  const records = [];
  let malformedLines = 0;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        records.push(parsed);
      } else {
        malformedLines += 1;
      }
    } catch {
      malformedLines += 1;
    }
  }
  return { records, malformedLines };
}

function pct(count, total) {
  if (total === 0) {
    return '0.0%';
  }
  return `${((100 * count) / total).toFixed(1)}%`;
}

function pctNum(count, total) {
  if (total === 0) {
    return 0;
  }
  return Number(((100 * count) / total).toFixed(1));
}

function computeStats(records, malformedLines, filePath) {
  const total = records.length;
  let repeated = 0;
  let checkable = 0;
  let coveredByLinter = 0;
  let notCoveredByLinter = 0;
  let checkableNotLinter = 0;
  let executableSweetSpot = 0;

  const byClient = Object.fromEntries(CLIENTS.map((c) => [c, 0]));
  const byKind = Object.fromEntries(KINDS.map((k) => [k, 0]));
  const byV2Bucket = Object.fromEntries([...V2_BUCKETS, 'unclassified'].map((b) => [b, 0]));
  const bySource = {};

  for (const r of records) {
    const isRep = r.repeated === true;
    const isChk = r.deterministic_checkable === true;
    const isLint = r.covered_by_standard_linter === true;

    if (isRep) repeated += 1;
    if (isChk) checkable += 1;
    if (isLint) {
      coveredByLinter += 1;
    } else {
      notCoveredByLinter += 1;
    }
    if (isChk && !isLint) checkableNotLinter += 1;
    if (isRep && isChk && !isLint) executableSweetSpot += 1;

    const clientKey = typeof r.client === 'string' && r.client in byClient ? r.client : 'other';
    byClient[clientKey] += 1;

    const kindKey = typeof r.kind === 'string' && r.kind in byKind ? r.kind : 'other';
    byKind[kindKey] += 1;

    const bucketKey =
      typeof r.v2_bucket === 'string' && r.v2_bucket in byV2Bucket ? r.v2_bucket : 'unclassified';
    byV2Bucket[bucketKey] += 1;

    if (typeof r.source === 'string' && r.source.trim().length > 0) {
      bySource[r.source] = (bySource[r.source] ?? 0) + 1;
    }
  }

  const classifiedBucketCount = total - byV2Bucket.unclassified;
  const oneOffCount = byV2Bucket.one_off;
  const durableV2Count =
    byV2Bucket.invariant + byV2Bucket.negative_memory + byV2Bucket.adr + byV2Bucket.preference;

  return {
    file: filePath,
    total,
    target: TARGET_SAMPLE_SIZE,
    remaining: Math.max(0, TARGET_SAMPLE_SIZE - total),
    malformed_lines: malformedLines,
    hypotheses: {
      repeated: { count: repeated, pct: pctNum(repeated, total) },
      deterministic_checkable: { count: checkable, pct: pctNum(checkable, total) },
      covered_by_standard_linter: { count: coveredByLinter, pct: pctNum(coveredByLinter, total) },
      not_covered_by_standard_linter: {
        count: notCoveredByLinter,
        pct: pctNum(notCoveredByLinter, total),
      },
      checkable_and_not_linter: {
        count: checkableNotLinter,
        pct: pctNum(checkableNotLinter, total),
      },
      executable_memory_sweet_spot: {
        count: executableSweetSpot,
        pct: pctNum(executableSweetSpot, total),
      },
    },
    v2_bucket_summary: {
      classified_total: classifiedBucketCount,
      durable_v2_rules: {
        count: durableV2Count,
        pct_of_classified: pctNum(durableV2Count, classifiedBucketCount),
        pct_of_total: pctNum(durableV2Count, total),
      },
      one_off: {
        count: oneOffCount,
        pct_of_classified: pctNum(oneOffCount, classifiedBucketCount),
        pct_of_total: pctNum(oneOffCount, total),
      },
      breakdown: byV2Bucket,
    },
    by_client: byClient,
    by_kind: byKind,
    ...(Object.keys(bySource).length > 0 ? { by_source: bySource } : {}),
  };
}

function formatStatsText(stats) {
  const lines = [];
  lines.push(`# Corrections Log — Etapa 0 (${stats.total}/${stats.target})`);
  lines.push(`Arquivo: ${stats.file}`);
  if (stats.malformed_lines > 0) {
    lines.push(`Aviso: ${stats.malformed_lines} linha(s) malformada(s) ignorada(s).`);
  }
  lines.push('');

  if (stats.total === 0) {
    lines.push('Nenhuma correção registrada ainda.');
    lines.push(
      'Use `node scripts/log-correction.mjs` (interativo) ou `--text ...` para registrar.',
    );
    return `${lines.join('\n')}\n`;
  }

  const h = stats.hypotheses;
  lines.push('## Indicadores de Hipótese');
  lines.push(
    `- Repetidas (repeated=true): ${h.repeated.count}/${stats.total} (${h.repeated.pct}%)`,
  );
  lines.push(
    `- Verificáveis deterministicamente: ${h.deterministic_checkable.count}/${stats.total} (${h.deterministic_checkable.pct}%)`,
  );
  lines.push(
    `- Cobertas por linter padrão: ${h.covered_by_standard_linter.count}/${stats.total} (${h.covered_by_standard_linter.pct}%)`,
  );
  lines.push(
    `- Fora de linter padrão: ${h.not_covered_by_standard_linter.count}/${stats.total} (${h.not_covered_by_standard_linter.pct}%)`,
  );
  lines.push(
    `- Verificáveis e fora de linter: ${h.checkable_and_not_linter.count}/${stats.total} (${h.checkable_and_not_linter.pct}%)`,
  );
  lines.push(
    `- Sweet spot memória executável (repeated && checkable && !linter): ${h.executable_memory_sweet_spot.count}/${stats.total} (${h.executable_memory_sweet_spot.pct}%)`,
  );
  lines.push('');

  const b = stats.v2_bucket_summary;
  lines.push('## Distribuição v2_bucket (Regras Reais v2 vs. Pontuais)');
  lines.push(
    `- Regras duráveis v2 (invariant + negative_memory + adr + preference): ${b.durable_v2_rules.count}/${b.classified_total} classificados (${b.durable_v2_rules.pct_of_classified}%) | ${b.durable_v2_rules.pct_of_total}% do total`,
  );
  lines.push(
    `- Pontuais (one_off): ${b.one_off.count}/${b.classified_total} classificados (${b.one_off.pct_of_classified}%) | ${b.one_off.pct_of_total}% do total`,
  );
  for (const key of [...V2_BUCKETS, 'unclassified']) {
    const count = b.breakdown[key];
    if (count > 0) {
      lines.push(`  - ${key}: ${count} (${pct(count, stats.total)})`);
    }
  }
  lines.push('');

  lines.push('## Por Kind');
  for (const key of KINDS) {
    const count = stats.by_kind[key];
    if (count > 0) {
      lines.push(`- ${key}: ${count} (${pct(count, stats.total)})`);
    }
  }
  lines.push('');

  lines.push('## Por Client');
  for (const key of CLIENTS) {
    const count = stats.by_client[key];
    if (count > 0) {
      lines.push(`- ${key}: ${count} (${pct(count, stats.total)})`);
    }
  }

  if (stats.by_source && Object.keys(stats.by_source).length > 0) {
    lines.push('');
    lines.push('## Por Source');
    for (const [key, count] of Object.entries(stats.by_source)) {
      lines.push(`- ${key}: ${count} (${pct(count, stats.total)})`);
    }
  }

  return `${lines.join('\n')}\n`;
}

function buildSanitizedRecord(input) {
  const textScan = redactText(input.correction_text.trim());
  const repoScan = redactText(input.repo.trim());

  if (textScan.redacted.length === 0) {
    throw new Error('O texto da correção não pode ser vazio.');
  }

  const record = {
    ts: new Date().toISOString(),
    client: input.client,
    repo: repoScan.redacted || 'unknown',
    correction_text: textScan.redacted,
    repeated: input.repeated,
    deterministic_checkable: input.deterministic_checkable,
    covered_by_standard_linter: input.covered_by_standard_linter,
    kind: input.kind,
  };

  if (input.v2_bucket !== undefined) {
    record.v2_bucket = input.v2_bucket;
  }

  const totalFindings = textScan.findings.length + repoScan.findings.length;
  return { record, redactionFindingsCount: totalFindings };
}

async function promptEnum(rl, label, allowed, { allowEmpty = false, defaultValue } = {}) {
  const numbered = allowed.map((v, i) => `${i + 1}=${v}`).join(', ');
  const suffix = allowEmpty
    ? ' [Enter para pular]'
    : defaultValue
      ? ` [default: ${defaultValue}]`
      : '';
  while (true) {
    const answer = await rl.question(`${label} (${numbered})${suffix}: `);
    const effective = answer.trim() === '' && defaultValue ? defaultValue : answer;
    try {
      return parseEnumInput(effective, allowed, label, allowEmpty);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`  ${msg}\n`);
    }
  }
}

async function promptBoolean(rl, label) {
  while (true) {
    const answer = await rl.question(`${label} (s/n): `);
    try {
      return parseBooleanInput(answer, label);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`  ${msg}\n`);
    }
  }
}

async function runInteractive(defaultRepo) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    process.stdout.write('=== Registrar Correção Real (Etapa 0) ===\n');
    const client = await promptEnum(rl, 'client', CLIENTS, { defaultValue: 'claude-code' });
    const repoAns = await rl.question(`repo [default: ${defaultRepo}]: `);
    const repo = repoAns.trim().length > 0 ? repoAns.trim() : defaultRepo;

    let correctionText = '';
    while (correctionText.length === 0) {
      const textAns = await rl.question('correction_text (o que você corrigiu na IA): ');
      correctionText = textAns.trim();
      if (correctionText.length === 0) {
        process.stderr.write('  Texto obrigatório.\n');
      }
    }

    const repeated = await promptBoolean(rl, 'repeated (já corrigiu isso antes?)');
    const deterministicCheckable = await promptBoolean(
      rl,
      'deterministic_checkable (dá para checar por teste/regex/AST/gate?)',
    );
    const coveredByStandardLinter = await promptBoolean(
      rl,
      'covered_by_standard_linter (ESLint/Prettier/tsc já pegariam?)',
    );
    const kind = await promptEnum(rl, 'kind', KINDS);
    const v2Bucket = await promptEnum(rl, 'v2_bucket (opcional)', V2_BUCKETS, {
      allowEmpty: true,
    });

    return {
      client,
      repo,
      correction_text: correctionText,
      repeated,
      deterministic_checkable: deterministicCheckable,
      covered_by_standard_linter: coveredByStandardLinter,
      kind,
      v2_bucket: v2Bucket,
    };
  } finally {
    rl.close();
  }
}

async function main() {
  if (!assertNotExecutor()) {
    return;
  }

  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      options: {
        stats: { type: 'boolean', default: false },
        client: { type: 'string' },
        repo: { type: 'string' },
        text: { type: 'string' },
        repeated: { type: 'string' },
        checkable: { type: 'string' },
        linter: { type: 'string' },
        kind: { type: 'string' },
        'v2-bucket': { type: 'string' },
        file: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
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

  const logPath =
    typeof parsed.values.file === 'string' && parsed.values.file.trim().length > 0
      ? path.resolve(parsed.values.file)
      : DEFAULT_LOG_PATH;

  if (parsed.values.stats === true) {
    const { records, malformedLines } = await readRecords(logPath);
    const stats = computeStats(records, malformedLines, logPath);
    if (parsed.values.json === true) {
      process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`);
    } else {
      process.stdout.write(formatStatsText(stats));
    }
    return;
  }

  const defaultRepo = path.basename(process.cwd()) || 'unknown';
  let input;

  try {
    if (typeof parsed.values.text === 'string') {
      input = {
        client: parseEnumInput(parsed.values.client, CLIENTS, 'client'),
        repo: parsed.values.repo?.trim() || defaultRepo,
        correction_text: parsed.values.text,
        repeated: parseBooleanInput(parsed.values.repeated, 'repeated'),
        deterministic_checkable: parseBooleanInput(parsed.values.checkable, 'checkable'),
        covered_by_standard_linter: parseBooleanInput(parsed.values.linter, 'linter'),
        kind: parseEnumInput(parsed.values.kind, KINDS, 'kind'),
        v2_bucket: parseEnumInput(parsed.values['v2-bucket'], V2_BUCKETS, 'v2-bucket', true),
      };
    } else {
      input = await runInteractive(defaultRepo);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Erro de validação: ${message}\n`);
    process.exitCode = 2;
    return;
  }

  const { record, redactionFindingsCount } = buildSanitizedRecord(input);
  if (redactionFindingsCount > 0) {
    process.stderr.write(
      `Aviso (@memorybox/redaction): ${redactionFindingsCount} possível(is) segredo(s) mascarado(s) antes de gravar.\n`,
    );
  }

  if (parsed.values['dry-run'] === true) {
    process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
    return;
  }

  await appendRecord(logPath, record);
  const { records } = await readRecords(logPath);

  if (parsed.values.json === true) {
    process.stdout.write(
      `${JSON.stringify({ saved: true, file: logPath, count: records.length, target: TARGET_SAMPLE_SIZE, record }, null, 2)}\n`,
    );
  } else {
    process.stdout.write(
      `Salvo em ${logPath} (${records.length}/${TARGET_SAMPLE_SIZE}) | kind=${record.kind}${record.v2_bucket ? ` bucket=${record.v2_bucket}` : ''}\n`,
    );
  }
}

void main();
