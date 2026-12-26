#!/usr/bin/env node
/**
 * Etapa 0 — Baseline de Custo Faturado por Tarefa Concluída (Harness Piloto de 3 Braços).
 *
 * Reaproveita os resultados reais do Piloto de 3 Braços (`/tmp/pilot-3arms-v2/results.jsonl`),
 * realiza snapshot imutável em `~/.memorybox/evals/pilot-3arms-v2-snapshot/` (para não perder
 * a linha de base em reboots do `/tmp`) e calcula a decomposição de custo faturado por tarefa
 * concluída (`cost_per_accepted_usd`), custo desperdiçado em falhas, fator de retrabalho,
 * percentis P50/P95 e breakdown de tokens (input, cache_write, cache_read, output, thinking).
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';

const DEFAULT_SOURCE_DIR = '/tmp/pilot-3arms-v2';
const DEFAULT_SNAPSHOT_DIR = path.join(
  os.homedir(),
  '.memorybox',
  'evals',
  'pilot-3arms-v2-snapshot',
);
const DEFAULT_BASELINE_OUT = path.join(os.homedir(), '.memorybox', 'evals', 'cost-baseline.json');

const SNAPSHOT_FILES = [
  'results.jsonl',
  'summary.json',
  'manifest.json',
  'DECISIONS.md',
  'judge-results.json',
  'blind-map.json',
];

const USAGE = `Usage: node scripts/eval-cost-baseline.mjs [options]

Calcula a linha de base de custo faturado por tarefa concluída a partir do harness
do Piloto de 3 Braços (results.jsonl) e arquiva snapshot imutável fora de /tmp.

Opções:
  --input <path>           Caminho explícito do results.jsonl
  --source-dir <dir>       Diretório do piloto (default: ${DEFAULT_SOURCE_DIR})
  --snapshot-dir <dir>     Destino do snapshot persistente (default: ${DEFAULT_SNAPSHOT_DIR})
  --no-snapshot            Não criar/atualizar snapshot em ~/.memorybox/evals
  --force-snapshot         Sobrescreve snapshot existente (default: preserva imutável)
  --save-baseline [path]   Salva baseline JSON (default: ${DEFAULT_BASELINE_OUT})
  --json                   Emite relatório JSON completo em stdout
  -h, --help               Exibe esta ajuda
`;

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function round(value, digits = 4) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentile(values, p) {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx] ?? 0;
}

function mean(values) {
  if (values.length === 0) {
    return 0;
  }
  return values.reduce((acc, v) => acc + v, 0) / values.length;
}

async function createImmutableSnapshot(sourceDir, snapshotDir, force) {
  if (!(await fileExists(sourceDir))) {
    return {
      status: 'source_missing',
      source_dir: sourceDir,
      snapshot_dir: snapshotDir,
      copied: [],
      preserved: [],
    };
  }

  await fs.mkdir(snapshotDir, { recursive: true, mode: 0o700 });
  try {
    await fs.chmod(snapshotDir, 0o700);
  } catch {
    // Best-effort.
  }

  const copied = [];
  const preserved = [];
  const checksums = {};

  for (const filename of SNAPSHOT_FILES) {
    const src = path.join(sourceDir, filename);
    if (!(await fileExists(src))) {
      continue;
    }
    const dst = path.join(snapshotDir, filename);
    const dstExists = await fileExists(dst);
    if (dstExists && !force) {
      const existingBuf = await fs.readFile(dst);
      checksums[filename] = {
        sha256: sha256Hex(existingBuf),
        bytes: existingBuf.length,
      };
      preserved.push(filename);
      continue;
    }

    const buf = await fs.readFile(src);
    await fs.writeFile(dst, buf, { mode: 0o600 });
    try {
      await fs.chmod(dst, 0o600);
    } catch {
      // Best-effort.
    }
    checksums[filename] = {
      sha256: sha256Hex(buf),
      bytes: buf.length,
    };
    copied.push(filename);
  }

  const manifestPath = path.join(snapshotDir, 'snapshot-manifest.json');
  if (copied.length > 0 || !(await fileExists(manifestPath)) || force) {
    const manifest = {
      schema_version: 1,
      created_at: new Date().toISOString(),
      source_dir: sourceDir,
      files: checksums,
    };
    await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
  }

  return {
    status: copied.length > 0 ? 'created_or_updated' : 'preserved_existing',
    source_dir: sourceDir,
    snapshot_dir: snapshotDir,
    copied,
    preserved,
  };
}

async function loadResultsJsonl(filePath) {
  const raw = await fs.readFile(filePath, 'utf8');
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    rows.push(JSON.parse(trimmed));
  }
  return rows;
}

function summarizeArm(armName, rows) {
  const runs = rows.length;
  const acceptedRows = rows.filter((r) => r.accepted_deterministically === true);
  const failedRows = rows.filter((r) => r.accepted_deterministically !== true);

  const costs = rows.map((r) => Number(r.cost_usd ?? 0));
  const acceptedCosts = acceptedRows.map((r) => Number(r.cost_usd ?? 0));
  const failedCosts = failedRows.map((r) => Number(r.cost_usd ?? 0));
  const durations = rows.map((r) => Number(r.duration_ms ?? 0));
  const turns = rows.map((r) => Number(r.num_turns ?? 0));

  const totalCost = costs.reduce((acc, v) => acc + v, 0);
  const acceptedCostTotal = acceptedCosts.reduce((acc, v) => acc + v, 0);
  const wastedCostTotal = failedCosts.reduce((acc, v) => acc + v, 0);
  const costPerAccepted = acceptedRows.length > 0 ? totalCost / acceptedRows.length : null;
  const avgAcceptedRunCost =
    acceptedRows.length > 0 ? acceptedCostTotal / acceptedRows.length : null;
  const reworkMultiplier =
    costPerAccepted !== null && avgAcceptedRunCost !== null && avgAcceptedRunCost > 0
      ? costPerAccepted / avgAcceptedRunCost
      : null;

  const sumField = (field) => rows.reduce((acc, r) => acc + Number(r[field] ?? 0), 0);
  const avgField = (field) => (runs > 0 ? sumField(field) / runs : 0);

  const staleCount = rows.filter((r) => r.used_stale_memory === true).length;

  return {
    arm: armName,
    runs,
    accepted: acceptedRows.length,
    failed: failedRows.length,
    accept_rate_pct: runs > 0 ? round((100 * acceptedRows.length) / runs, 1) : 0,
    stale_memory_count: staleCount,
    total_cost_usd: round(totalCost, 4),
    cost_per_run_usd: round(mean(costs), 4),
    cost_per_accepted_usd: costPerAccepted !== null ? round(costPerAccepted, 4) : null,
    avg_accepted_run_cost_usd: avgAcceptedRunCost !== null ? round(avgAcceptedRunCost, 4) : null,
    wasted_cost_usd: round(wastedCostTotal, 4),
    wasted_cost_pct: totalCost > 0 ? round((100 * wastedCostTotal) / totalCost, 1) : 0,
    rework_multiplier: reworkMultiplier !== null ? round(reworkMultiplier, 3) : null,
    p50_cost_usd: round(percentile(costs, 0.5), 4),
    p95_cost_usd: round(percentile(costs, 0.95), 4),
    avg_duration_ms: Math.round(mean(durations)),
    p50_duration_ms: Math.round(percentile(durations, 0.5)),
    p95_duration_ms: Math.round(percentile(durations, 0.95)),
    avg_turns: round(mean(turns), 2),
    tokens: {
      avg_memory_injected: Math.round(avgField('memory_tokens_injected')),
      avg_input: Math.round(avgField('input_tokens')),
      avg_cache_write: Math.round(avgField('cache_write_tokens')),
      avg_cache_read: Math.round(avgField('cache_read_tokens')),
      avg_output: Math.round(avgField('output_tokens')),
      avg_thinking: Math.round(avgField('thinking_tokens')),
      total_billed_tokens_excl_cache_read:
        sumField('input_tokens') + sumField('cache_write_tokens') + sumField('output_tokens'),
      total_cache_read_tokens: sumField('cache_read_tokens'),
    },
    failures: failedRows.map((r) => ({
      task_id: r.task_id,
      rep: r.rep,
      cost_usd: round(Number(r.cost_usd ?? 0), 4),
      used_stale_memory: r.used_stale_memory === true,
      failure_reason: r.failure_reason ?? 'unknown',
    })),
  };
}

function buildPerTaskSummary(rows, arms) {
  const taskIds = [...new Set(rows.map((r) => r.task_id))].sort();
  const result = {};

  for (const taskId of taskIds) {
    result[taskId] = {};
    for (const arm of arms) {
      const sub = rows.filter((r) => r.task_id === taskId && r.arm === arm);
      const accepted = sub.filter((r) => r.accepted_deterministically === true).length;
      const totalCost = sub.reduce((acc, r) => acc + Number(r.cost_usd ?? 0), 0);
      result[taskId][arm] = {
        runs: sub.length,
        accepted,
        total_cost_usd: round(totalCost, 4),
        cost_per_accepted_usd: accepted > 0 ? round(totalCost / accepted, 4) : null,
        avg_memory_tokens: Math.round(mean(sub.map((r) => Number(r.memory_tokens_injected ?? 0)))),
        avg_turns: round(mean(sub.map((r) => Number(r.num_turns ?? 0))), 1),
      };
    }
  }
  return result;
}

function buildComparisons(armMap) {
  const comparisons = {};
  const mb = armMap.memorybox;
  const none = armMap.none;
  const md = armMap.markdown_30l;

  if (mb && none && mb.cost_per_accepted_usd !== null && none.cost_per_accepted_usd !== null) {
    comparisons.memorybox_vs_none = {
      cost_per_accepted_delta_usd: round(mb.cost_per_accepted_usd - none.cost_per_accepted_usd, 4),
      cost_per_accepted_delta_pct: round(
        (100 * (mb.cost_per_accepted_usd - none.cost_per_accepted_usd)) /
          none.cost_per_accepted_usd,
        1,
      ),
      total_cost_delta_pct: round(
        (100 * (mb.total_cost_usd - none.total_cost_usd)) / none.total_cost_usd,
        1,
      ),
      avg_duration_delta_pct: round(
        (100 * (mb.avg_duration_ms - none.avg_duration_ms)) / none.avg_duration_ms,
        1,
      ),
    };
  }

  if (mb && md && mb.cost_per_accepted_usd !== null && md.cost_per_accepted_usd !== null) {
    comparisons.memorybox_vs_markdown_30l = {
      cost_per_accepted_delta_usd: round(mb.cost_per_accepted_usd - md.cost_per_accepted_usd, 4),
      cost_per_accepted_delta_pct: round(
        (100 * (mb.cost_per_accepted_usd - md.cost_per_accepted_usd)) / md.cost_per_accepted_usd,
        1,
      ),
      total_cost_delta_pct: round(
        (100 * (mb.total_cost_usd - md.total_cost_usd)) / md.total_cost_usd,
        1,
      ),
      memory_tokens_delta_pct:
        md.tokens.avg_memory_injected > 0
          ? round(
              (100 * (mb.tokens.avg_memory_injected - md.tokens.avg_memory_injected)) /
                md.tokens.avg_memory_injected,
              1,
            )
          : 0,
      avg_duration_delta_pct: round(
        (100 * (mb.avg_duration_ms - md.avg_duration_ms)) / md.avg_duration_ms,
        1,
      ),
    };
  }

  return comparisons;
}

function formatUsd(val) {
  if (val === null || val === undefined) {
    return 'N/A';
  }
  return `$${val.toFixed(4)}`;
}

function formatReportMarkdown(report) {
  const lines = [];
  lines.push('# Baseline de Custo Faturado por Tarefa Concluída — Etapa 0');
  lines.push(`- Input: ${report.input_path}`);
  lines.push(`- Runs: ${report.total_runs} | Modelos: ${report.models.join(', ')}`);
  lines.push(`- Snapshot persistente: ${report.snapshot.status} (${report.snapshot.snapshot_dir})`);
  lines.push('');

  lines.push('## Resumo por Braço (Métrica Norte: `cost_per_accepted_usd`)');
  lines.push(
    '| Braço | Aceite | Total USD | USD/Aceita | Rework Mult. | Desperdício USD (%) | P50 / P95 USD | Mem Tokens | Latência Méd. | Turnos | Stale |',
  );
  lines.push(
    '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
  );

  for (const arm of Object.values(report.arms)) {
    lines.push(
      `| \`${arm.arm}\` | ${arm.accepted}/${arm.runs} (${arm.accept_rate_pct}%) | ${formatUsd(arm.total_cost_usd)} | **${formatUsd(arm.cost_per_accepted_usd)}** | ${arm.rework_multiplier ?? 'N/A'}x | ${formatUsd(arm.wasted_cost_usd)} (${arm.wasted_cost_pct}%) | ${formatUsd(arm.p50_cost_usd)} / ${formatUsd(arm.p95_cost_usd)} | ${arm.tokens.avg_memory_injected} | ${arm.avg_duration_ms}ms | ${arm.avg_turns} | ${arm.stale_memory_count} |`,
    );
  }
  lines.push('');

  lines.push('## Decomposição Média de Tokens Faturados por Run');
  lines.push('| Braço | Input | Cache Write | Cache Read | Output | Thinking |');
  lines.push('| :--- | :---: | :---: | :---: | :---: | :---: |');
  for (const arm of Object.values(report.arms)) {
    const t = arm.tokens;
    lines.push(
      `| \`${arm.arm}\` | ${t.avg_input} | ${t.avg_cache_write} | ${t.avg_cache_read} | ${t.avg_output} | ${t.avg_thinking} |`,
    );
  }
  lines.push('');

  if (Object.keys(report.comparisons).length > 0) {
    lines.push('## Comparativos Diretos');
    const cNone = report.comparisons.memorybox_vs_none;
    if (cNone) {
      lines.push(
        `- **memorybox vs. none:** USD/aceita ${cNone.cost_per_accepted_delta_pct}% (${formatUsd(cNone.cost_per_accepted_delta_usd)}), custo total ${cNone.total_cost_delta_pct}%, latência média ${cNone.avg_duration_delta_pct}%.`,
      );
    }
    const cMd = report.comparisons.memorybox_vs_markdown_30l;
    if (cMd) {
      lines.push(
        `- **memorybox vs. markdown_30l:** USD/aceita ${cMd.cost_per_accepted_delta_pct}% (${formatUsd(cMd.cost_per_accepted_delta_usd)}), custo total ${cMd.total_cost_delta_pct}%, tokens de memória ${cMd.memory_tokens_delta_pct}%, latência média ${cMd.avg_duration_delta_pct}%.`,
      );
    }
    lines.push('');
  }

  lines.push('## Falhas Determinísticas (Drivers de Custo Desperdiçado)');
  for (const arm of Object.values(report.arms)) {
    if (arm.failures.length === 0) {
      lines.push(`- \`${arm.arm}\`: 0 falhas.`);
      continue;
    }
    lines.push(`- \`${arm.arm}\` (${arm.failures.length} falha(s)):`);
    for (const f of arm.failures) {
      lines.push(
        `  - ${f.task_id} r${f.rep} (${formatUsd(f.cost_usd)}${f.used_stale_memory ? ', stale' : ''}): ${f.failure_reason.slice(0, 140)}`,
      );
    }
  }
  lines.push('');

  lines.push('## Protocolo para Rodadas Futuras (Reaproveitando o Harness)');
  lines.push(
    '- Manter isolamento via `bwrap` (`buildExecutorSandboxCommand`), `MEMORYBOX_ROLE=executor` e `--strict-mcp-config --setting-sources ""`.',
  );
  lines.push(
    '- Gravar cada run no schema JSONL padrão (`task_id`, `arm`, `rep`, `model`, `accepted_deterministically`, `cost_usd`, `input_tokens`, `cache_write_tokens`, `cache_read_tokens`, `output_tokens`, `thinking_tokens`, `memory_tokens_injected`, `duration_ms`, `num_turns`).',
  );
  lines.push(
    '- Comparar qualquer mudança da Etapa 1+ contra este `cost-baseline.json`: nenhuma feature entra em produção se piorar `cost_per_accepted_usd` ou `accept_rate_pct` sem ganho comprovado.',
  );

  return `${lines.join('\n')}\n`;
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      options: {
        input: { type: 'string' },
        'source-dir': { type: 'string' },
        'snapshot-dir': { type: 'string' },
        'no-snapshot': { type: 'boolean', default: false },
        'force-snapshot': { type: 'boolean', default: false },
        'save-baseline': { type: 'string' },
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

  const sourceDir = parsed.values['source-dir']
    ? path.resolve(parsed.values['source-dir'])
    : DEFAULT_SOURCE_DIR;
  const snapshotDir = parsed.values['snapshot-dir']
    ? path.resolve(parsed.values['snapshot-dir'])
    : DEFAULT_SNAPSHOT_DIR;

  let snapshotInfo = {
    status: 'skipped',
    source_dir: sourceDir,
    snapshot_dir: snapshotDir,
    copied: [],
    preserved: [],
  };

  if (parsed.values['no-snapshot'] !== true) {
    snapshotInfo = await createImmutableSnapshot(
      sourceDir,
      snapshotDir,
      parsed.values['force-snapshot'] === true,
    );
  }

  let inputPath;
  if (parsed.values.input) {
    inputPath = path.resolve(parsed.values.input);
  } else {
    const livePath = path.join(sourceDir, 'results.jsonl');
    const snapPath = path.join(snapshotDir, 'results.jsonl');
    if (await fileExists(livePath)) {
      inputPath = livePath;
    } else if (await fileExists(snapPath)) {
      inputPath = snapPath;
    } else {
      process.stderr.write(
        `Erro: results.jsonl não encontrado em ${livePath} nem em ${snapPath}.\n`,
      );
      process.exitCode = 1;
      return;
    }
  }

  const rows = await loadResultsJsonl(inputPath);
  if (rows.length === 0) {
    process.stderr.write(`Erro: nenhum registro encontrado em ${inputPath}.\n`);
    process.exitCode = 1;
    return;
  }

  const preferredOrder = ['none', 'markdown_30l', 'memorybox'];
  const discoveredArms = [...new Set(rows.map((r) => String(r.arm)))];
  const arms = [
    ...preferredOrder.filter((a) => discoveredArms.includes(a)),
    ...discoveredArms.filter((a) => !preferredOrder.includes(a)).sort(),
  ];

  const armSummaries = {};
  for (const arm of arms) {
    armSummaries[arm] = summarizeArm(
      arm,
      rows.filter((r) => r.arm === arm),
    );
  }

  const report = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    input_path: inputPath,
    total_runs: rows.length,
    models: [...new Set(rows.map((r) => String(r.model ?? 'unknown')))],
    snapshot: snapshotInfo,
    arms: armSummaries,
    comparisons: buildComparisons(armSummaries),
    per_task: buildPerTaskSummary(rows, arms),
  };

  const baselineOutPath =
    typeof parsed.values['save-baseline'] === 'string' && parsed.values['save-baseline'].length > 0
      ? path.resolve(parsed.values['save-baseline'])
      : DEFAULT_BASELINE_OUT;

  await fs.mkdir(path.dirname(baselineOutPath), { recursive: true, mode: 0o700 });
  await fs.writeFile(baselineOutPath, `${JSON.stringify(report, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });

  if (parsed.values.json === true) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatReportMarkdown(report));
    process.stdout.write(`\nBaseline salvo em: ${baselineOutPath}\n`);
  }
}

void main();
