#!/usr/bin/env node
/**
 * Etapa 0 — Minerador estritamente somente-leitura das 50 correções reais mais recentes.
 *
 * Fontes somente-leitura inspecionadas (pula graciosamente as ausentes):
 *   1. Git (`git log --no-merges` para commits `fix:` / `revert:`) em `/home/renan/memorybox`
 *      e `/home/renan/projetos/meu-app`.
 *   2. Orquestrador (`~/.orchestrator/state.sqlite` aberto com `{ readonly: true }`):
 *      falhas de gate (`gate_runs`), `CONCERNS`/`REJECTED`/`UNAVAILABLE` do Checker (`reviews`)
 *      e bloqueios reais em `task_runs`.
 *   3. Histórico local de sessões de chat (`~/.claude/history.jsonl`, `~/.codex/history.jsonl`,
 *      `~/.gemini/antigravity-cli/history.jsonl`): turnos explícitos em que o usuário corrigiu a IA.
 *
 * Rigor científico (zero viés de confirmação):
 *   - Nunca gera dados sintéticos.
 *   - Colapsa retries automatizados dentro da mesma run/mesmo padrão para não inflar `repeated`.
 *   - `repeated: true` somente quando o mesmo `pattern_id` ocorre em >= 2 eventos distintos
 *     (com `recurrence_refs` preenchido).
 *   - 100% dos textos passam por `@memorybox/redaction` antes de gravar ou imprimir.
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { redactText } from '../packages/redaction/dist/index.js';

const DEFAULT_OUT_PATH = path.join(
  os.homedir(),
  '.memorybox',
  'evals',
  'corrections-mined-50.jsonl',
);
const DEFAULT_LIMIT = 50;
const DEFAULT_GIT_REPOS = ['/home/renan/memorybox', '/home/renan/projetos/meu-app'];
const DEFAULT_ORCH_DB = path.join(os.homedir(), '.orchestrator', 'state.sqlite');

const USAGE = `Usage: node scripts/mine-corrections.mjs [options]

Minera até 50 correções reais mais recentes de fontes estritamente somente-leitura
(Git, ~/.orchestrator/state.sqlite readonly e histórico local de sessões) e grava
JSONL redigido (modo 0600) em ~/.memorybox/evals/corrections-mined-50.jsonl.

Opções:
  --out <path>       Destino JSONL (default: ${DEFAULT_OUT_PATH})
  --limit <n>        Máximo de correções mais recentes (default: ${DEFAULT_LIMIT})
  --dry-run          Não grava em disco; apenas imprime resumo
  --json             Emite relatório estruturado em JSON
  -h, --help         Exibe esta ajuda
`;

function assertGuards() {
  if (process.env.MEMORYBOX_ROLE === 'executor') {
    process.stderr.write(
      'Erro: mine-corrections.mjs recusou execução porque MEMORYBOX_ROLE=executor.\n',
    );
    process.exitCode = 1;
    return false;
  }

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (!Number.isFinite(nodeMajor) || nodeMajor < 22) {
    process.stderr.write(
      `Erro: mine-corrections.mjs requer Node.js >= 22 LTS (atual: ${process.version}).\n`,
    );
    process.exitCode = 2;
    return false;
  }
  return true;
}

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function stripAnsi(text) {
  let result = '';
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 27 && text[i + 1] === '[') {
      i += 2;
      while (i < text.length && !/[a-zA-Z]/.test(text[i] ?? '')) {
        i += 1;
      }
      i += 1;
      continue;
    }
    result += text[i] ?? '';
    i += 1;
  }
  return result;
}

function sanitizeText(raw, maxLen = 280) {
  const collapsed = stripAnsi(String(raw ?? ''))
    .replace(/\s+/g, ' ')
    .trim();
  const redacted = redactText(collapsed).redacted;
  if (redacted.length <= maxLen) {
    return redacted;
  }
  return `${redacted.slice(0, maxLen - 1)}…`;
}

function normalizeIsoTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
  }
  return new Date(0).toISOString();
}

/**
 * Classificação conservadora e baseada em evidência objetiva.
 *
 * Regras anti-inflação:
 * - `pattern_id` específico; itens pontuais recebem `unique:<evidence_ref>` para nunca inflar `repeated`.
 * - `deterministic_checkable: true` SOMENTE quando uma checagem declarativa objetiva (caminho protegido,
 *   padrão AST/grep, comando/flag proibida, preflight determinístico ou linter) detecta sem LLM.
 * - `covered_by_standard_linter: true` quando ESLint, Prettier, tsc ou Ruff padrão pegam sozinhos.
 */
function classifyEvent({ text, source, evidenceRef, gateId }) {
  const hay = `${gateId ?? ''} ${text}`.toLowerCase();

  // 1. __pycache__/*.pyc poluindo worktree e violando scope_guard
  if (/__pycache__|\.pyc\b|pythondontwritebytecode/.test(hay)) {
    return {
      pattern_id: 'python_bytecode_scope_guard',
      kind: 'workflow',
      deterministic_checkable: true,
      covered_by_standard_linter: false,
      v2_bucket: 'negative_memory',
    };
  }

  // 2. Payload estruturado retornado por MCP/CLI sem passar por safeJson / redactText
  if (
    /safejson|redacttext|unredacted|structured.*field.*redact|\.\.\.report.*without.*safejson/.test(
      hay,
    )
  ) {
    return {
      pattern_id: 'mcp_structured_payload_unredacted',
      kind: 'security',
      deterministic_checkable: true,
      covered_by_standard_linter: false,
      v2_bucket: 'invariant',
    };
  }

  // 3. Reuso indevido do schema Zod `id` para campos não-ID (since datetime, repo_path, socket_path)
  if (
    /reuses.*`?id`?.*validator|reused for.*repo_path|since:\s*id\.optional|id.*zod schema.*reused/.test(
      hay,
    )
  ) {
    return {
      pattern_id: 'zod_id_schema_reused_for_non_id',
      kind: 'convention',
      deterministic_checkable: true,
      covered_by_standard_linter: false,
      v2_bucket: 'negative_memory',
    };
  }

  // 4a. Codex checker indisponível em sandbox read-only (os error 30)
  if (/could not create path aliases: read-only file system|os error 30/.test(hay)) {
    return {
      pattern_id: 'codex_sandbox_readonly_path_alias',
      kind: 'security',
      deterministic_checkable: true,
      covered_by_standard_linter: false,
      v2_bucket: 'invariant',
    };
  }

  // 4b. Sandbox bwrap / worktree sob path mascarado / nesting bwrap / gitdir fora do mount
  if (
    /bwrap|nesting bwrap|masked orchestratorhome|resolved gitdir path|can't mkdir parents.*worktrees/.test(
      hay,
    )
  ) {
    return {
      pattern_id: 'bwrap_sandbox_mount_or_nesting',
      kind: 'security',
      deterministic_checkable: true,
      covered_by_standard_linter: false,
      v2_bucket: 'invariant',
    };
  }

  // 5. Gate pnpm executado em repo Python sem package.json ou unittest com Ran 0 tests
  if (
    /err_pnpm_no_importer_manifest|command "typecheck" not found|prefer unittest on stdlib|zero-test unittest/.test(
      hay,
    )
  ) {
    return {
      pattern_id: 'wrong_ecosystem_gate_or_zero_test',
      kind: 'tool_usage',
      deterministic_checkable: true,
      covered_by_standard_linter: false,
      v2_bucket: 'negative_memory',
    };
  }

  // 6. Maker finalizou com diff vazio
  if (/\[empty_diff\]|empty diff/.test(hay)) {
    return {
      pattern_id: 'maker_empty_diff',
      kind: 'workflow',
      deterministic_checkable: true,
      covered_by_standard_linter: false,
      v2_bucket: 'negative_memory',
    };
  }

  // 7. Variadic CLI flag sem separador `--` (ex.: --allowedTools engolindo prompt)
  if (/separate claude prompt with --|variadic --allowedtools/.test(hay)) {
    return {
      pattern_id: 'cli_variadic_flag_missing_separator',
      kind: 'tool_usage',
      deterministic_checkable: true,
      covered_by_standard_linter: false,
      v2_bucket: 'negative_memory',
    };
  }

  // 8. Teste de redaction usando placeholder '[REDACTED:...]' em vez de segredo sintético real
  if (/pre-formatted placeholder strings.*redacted|\[redacted:github_token\]/.test(hay)) {
    return {
      pattern_id: 'redaction_test_uses_placeholder_instead_of_secret',
      kind: 'convention',
      deterministic_checkable: true,
      covered_by_standard_linter: false,
      v2_bucket: 'negative_memory',
    };
  }

  // 9. Código morto / variável não usada (coberto por linter padrão: Ruff / ESLint)
  if (/código morto|nunca referenciada|unused|definida mas nunca/.test(hay)) {
    return {
      pattern_id: 'dead_code_unused_symbol',
      kind: 'style',
      deterministic_checkable: true,
      covered_by_standard_linter: true,
      v2_bucket: 'one_off',
    };
  }

  // 10a. Teste de daemon em worktree falhando ao subir fixture
  if (/daemon\.test\.ts|daemon fixture did not start/.test(hay)) {
    return {
      pattern_id: 'worktree_daemon_fixture_failure',
      kind: 'architecture',
      deterministic_checkable: false,
      covered_by_standard_linter: false,
      v2_bucket: 'one_off',
    };
  }

  // 10b. Hidratação de worktree (node_modules / dist / check-ignore / prebuild)
  if (
    /hydrated node_modules|hydrate read-only node_modules|better-sqlite3 prebuild hydration/.test(
      hay,
    )
  ) {
    return {
      pattern_id: 'worktree_hydration_and_deps',
      kind: 'architecture',
      deterministic_checkable: false,
      covered_by_standard_linter: false,
      v2_bucket: 'adr',
    };
  }

  // 11. Perda de contexto do Checker/pausa no Telegram (HOLD_FOR_HUMAN / pause reason)
  if (
    /last_gate_feedback.*hold_for_human|telegram pause reason|checker concerns.*telegram/.test(hay)
  ) {
    return {
      pattern_id: 'telegram_pause_or_concerns_context_lost',
      kind: 'workflow',
      deterministic_checkable: false,
      covered_by_standard_linter: false,
      v2_bucket: 'adr',
    };
  }

  // 12a. Estouro de orçamento de chamadas de modelo (loop de execução)
  if (/model call budget exhausted/.test(hay)) {
    return {
      pattern_id: 'model_call_budget_exhausted',
      kind: 'workflow',
      deterministic_checkable: false,
      covered_by_standard_linter: false,
      v2_bucket: 'one_off',
    };
  }

  // 12b. Falha de OAuth / autenticação CLI
  if (/authentication required|oauth|auth error classification/.test(hay)) {
    return {
      pattern_id: 'cli_oauth_auth_failure',
      kind: 'workflow',
      deterministic_checkable: false,
      covered_by_standard_linter: false,
      v2_bucket: 'one_off',
    };
  }

  // 13. Preflight de elegibilidade de worker / matriz de provedores / DAG deadlock
  if (/dag deadlock|preflight worker|worker eligibility|checker isolation/.test(hay)) {
    return {
      pattern_id: 'orchestrator_preflight_or_deadlock',
      kind: 'architecture',
      deterministic_checkable: false,
      covered_by_standard_linter: false,
      v2_bucket: 'adr',
    };
  }

  // 14. Alinhamento visual / layout UI / SVG / PDF (recorrente em sessões de front-end, mas NÃO verificável deterministicamente)
  if (
    /desalinhad|alinhamento|quebras de linha|layout|card de detalhes|svg.*icon|<use href/.test(hay)
  ) {
    return {
      pattern_id: 'ui_visual_alignment_defect',
      kind: 'style',
      deterministic_checkable: false,
      covered_by_standard_linter: false,
      v2_bucket: 'one_off',
    };
  }

  // 15. Truncamento destrutivo / boilerplate no context.compile
  if (/destructive policy truncation|briefing boilerplate/.test(hay)) {
    return {
      pattern_id: 'context_compile_truncation',
      kind: 'domain_rule',
      deterministic_checkable: false,
      covered_by_standard_linter: false,
      v2_bucket: 'adr',
    };
  }

  // 16. Escopo indevido / arquivo ou comportamento não pedido em sessão de chat
  if (/nao era pra|não era pra|não pedi|nao pedi|nao faz assim|não faz assim/.test(hay)) {
    return {
      pattern_id: 'agent_scope_or_behavior_mismatch',
      kind: 'workflow',
      deterministic_checkable: false,
      covered_by_standard_linter: false,
      v2_bucket: 'preference',
    };
  }

  // Default estritamente conservador: evento único (não infla repeated nem deterministic_checkable)
  const fallbackKind =
    source === 'orch_gate_checker'
      ? 'domain_rule'
      : source === 'git_fix'
        ? 'architecture'
        : 'other';

  return {
    pattern_id: `unique:${evidenceRef}`,
    kind: fallbackKind,
    deterministic_checkable: false,
    covered_by_standard_linter: false,
    v2_bucket: 'one_off',
  };
}

function mineGitRepo(repoPath) {
  const repoName = path.basename(repoPath);
  const res = spawnSync(
    'git',
    [
      '-C',
      repoPath,
      'log',
      '--no-merges',
      '--grep=^(fix|revert)(\\(|:)',
      '-E',
      '-i',
      '--format=%H%x1f%aI%x1f%s',
    ],
    { encoding: 'utf8', timeout: 10_000 },
  );

  if (res.status !== 0) {
    return [];
  }

  const items = [];
  for (const line of (res.stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [sha, isoDate, subject] = trimmed.split('\x1f');
    if (!sha || !subject) continue;

    const shortSha = sha.slice(0, 7);
    const evidenceRef = `git:${repoName}@${shortSha}`;
    const text = sanitizeText(subject, 240);
    const cls = classifyEvent({ text, source: 'git_fix', evidenceRef });

    items.push({
      ts: normalizeIsoTimestamp(isoDate),
      client: 'other',
      repo: sanitizeText(repoName, 80),
      correction_text: text,
      source: 'git_fix',
      evidence_ref: evidenceRef,
      dedupe_key: `git:${repoName}:${shortSha}`,
      ...cls,
    });
  }
  return items;
}

function extractVitestFailureLine(outputRedacted) {
  const clean = stripAnsi(outputRedacted ?? '');
  const lines = clean.split(/\r?\n/);
  const important = lines.filter(
    (l) =>
      /^\s*(FAIL|×|AssertionError|TypeError|SyntaxError|ReferenceError|Error:)/.test(l) ||
      /\[OUTSIDE_TOUCHES_PATHS\]|\[EMPTY_DIFF\]|ERR_PNPM_/.test(l),
  );
  if (important.length > 0) {
    return important.slice(0, 3).join(' | ');
  }
  return clean.slice(0, 220);
}

async function mineOrchestratorDb(dbPath) {
  if (!(await pathExists(dbPath))) {
    return [];
  }

  const req = createRequire(
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../packages/orch-persistence/package.json',
    ),
  );
  const Database = req('better-sqlite3');
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });

  const rawItems = [];
  const runsWithSpecificFailure = new Set();

  try {
    // 1. Falhas de gate (gate_runs)
    const failedGates = db
      .prepare(
        `SELECT g.gate_run_id, g.run_id, g.gate_id, g.status, g.failure_fingerprint,
                g.output_redacted, g.created_at, p.repo_path
         FROM gate_runs g
         LEFT JOIN task_runs r ON g.run_id = r.run_id
         LEFT JOIN plans p ON r.plan_id = p.plan_id
         WHERE LOWER(g.status) != 'pass' AND LOWER(g.status) != 'passed'
         ORDER BY g.created_at DESC`,
      )
      .all();

    for (const g of failedGates) {
      runsWithSpecificFailure.add(g.run_id);
      const repoName = g.repo_path ? path.basename(g.repo_path) : 'unknown';
      const detail = extractVitestFailureLine(g.output_redacted);
      const text = sanitizeText(`[gate:${g.gate_id}] ${detail}`, 260);
      const evidenceRef = `orch:gate:${g.gate_run_id}(run=${g.run_id})`;
      const cls = classifyEvent({
        text,
        source: 'orch_gate_checker',
        evidenceRef,
        gateId: g.gate_id,
      });

      rawItems.push({
        ts: normalizeIsoTimestamp(g.created_at),
        client: 'codex',
        repo: sanitizeText(repoName, 80),
        correction_text: text,
        source: 'orch_gate_checker',
        evidence_ref: evidenceRef,
        dedupe_key: `orch_gate:${g.run_id}:${cls.pattern_id}`,
        ...cls,
      });
    }

    // 2. Revisões não-aprovadas do Checker exógeno (CONCERNS, REJECTED_WITH_EVIDENCE, UNAVAILABLE ou scope_compliant=0)
    // Ignora reviews APPROVED para evitar contar notas informativas como defeitos reais.
    const reviews = db
      .prepare(
        `SELECT rv.review_id, rv.run_id, rv.checker_provider, rv.verdict, rv.scope_compliant,
                rv.summary, rv.concerns_json, rv.created_at, p.repo_path
         FROM reviews rv
         LEFT JOIN task_runs r ON rv.run_id = r.run_id
         LEFT JOIN plans p ON r.plan_id = p.plan_id
         WHERE rv.verdict != 'APPROVED' OR rv.scope_compliant = 0
         ORDER BY rv.created_at DESC`,
      )
      .all();

    for (const rv of reviews) {
      runsWithSpecificFailure.add(rv.run_id);
      const repoName = rv.repo_path ? path.basename(rv.repo_path) : 'unknown';
      let concerns = [];
      try {
        const parsed = JSON.parse(rv.concerns_json || '[]');
        if (Array.isArray(parsed)) {
          concerns = parsed.filter((c) => typeof c === 'string' && c.trim().length > 0);
        }
      } catch {
        concerns = [];
      }

      const client =
        rv.checker_provider === 'claude' || rv.checker_provider === 'claude-code'
          ? 'claude-code'
          : rv.checker_provider === 'codex'
            ? 'codex'
            : rv.checker_provider === 'agy' || rv.checker_provider === 'antigravity'
              ? 'antigravity'
              : 'other';

      if (concerns.length > 0) {
        for (let idx = 0; idx < concerns.length; idx += 1) {
          const text = sanitizeText(`[checker:${rv.verdict}] ${concerns[idx]}`, 260);
          const evidenceRef = `orch:review:${rv.review_id}#${idx + 1}(run=${rv.run_id})`;
          const cls = classifyEvent({ text, source: 'orch_gate_checker', evidenceRef });
          rawItems.push({
            ts: normalizeIsoTimestamp(rv.created_at),
            client,
            repo: sanitizeText(repoName, 80),
            correction_text: text,
            source: 'orch_gate_checker',
            evidence_ref: evidenceRef,
            dedupe_key: `orch_review:${rv.run_id}:${cls.pattern_id}`,
            ...cls,
          });
        }
      } else if (
        rv.verdict === 'REJECTED_WITH_EVIDENCE' ||
        rv.verdict === 'UNAVAILABLE' ||
        rv.scope_compliant === 0
      ) {
        const text = sanitizeText(`[checker:${rv.verdict}] ${rv.summary ?? ''}`, 260);
        const evidenceRef = `orch:review:${rv.review_id}(run=${rv.run_id})`;
        const cls = classifyEvent({ text, source: 'orch_gate_checker', evidenceRef });
        rawItems.push({
          ts: normalizeIsoTimestamp(rv.created_at),
          client,
          repo: sanitizeText(repoName, 80),
          correction_text: text,
          source: 'orch_gate_checker',
          evidence_ref: evidenceRef,
          dedupe_key: `orch_review:${rv.run_id}:${cls.pattern_id}`,
          ...cls,
        });
      }
    }

    // 3. Bloqueios relevantes em task_runs (excluindo limpeza operacional de reboot /tmp e skip manual)
    const blockedRuns = db
      .prepare(
        `SELECT r.run_id, r.state, r.blocked_reason, r.last_deny_cause, r.updated_at, p.repo_path
         FROM task_runs r
         LEFT JOIN plans p ON r.plan_id = p.plan_id
         WHERE r.blocked_reason IS NOT NULL
         ORDER BY r.updated_at DESC`,
      )
      .all();

    for (const b of blockedRuns) {
      const reason = String(b.blocked_reason ?? '').trim();
      if (
        !reason ||
        runsWithSpecificFailure.has(b.run_id) ||
        /repo \/tmp removido no reboot|card pulado pelo usuário|checker raised concerns/i.test(
          reason,
        )
      ) {
        continue;
      }
      const repoName = b.repo_path ? path.basename(b.repo_path) : 'unknown';
      const text = sanitizeText(`[blocked:${b.state}] ${reason}`, 260);
      const evidenceRef = `orch:run:${b.run_id}`;
      const cls = classifyEvent({ text, source: 'orch_gate_checker', evidenceRef });
      rawItems.push({
        ts: normalizeIsoTimestamp(b.updated_at),
        client: 'other',
        repo: sanitizeText(repoName, 80),
        correction_text: text,
        source: 'orch_gate_checker',
        evidence_ref: evidenceRef,
        dedupe_key: `orch_blocked:${b.run_id}:${cls.pattern_id}`,
        ...cls,
      });
    }
  } finally {
    db.close();
  }

  return rawItems;
}

const SESSION_CORRECTION_RE =
  /\b(não faz assim|nao faz assim|não faça|nao faca|não era pra|nao era pra|não pedi|nao pedi|corrija\b|corrige\b|corrigir isso|corrija seu erro|você errou|voce errou|errou\b|errado\b|faltou\b|esqueceu\b|quebrou\b|está morrendo|esta morrendo|morrendo com exit|está travado|esta travado|ta travado|desalinhad|de novo\b|reverter\b|desfaça\b|desfaca\b|don't do|wrong\b|you broke|you missed)\b/i;

const SESSION_EXCLUDE_RE =
  /^\/|mine-corrections|Etapa 0 do Roteiro|corrections-log|corrections-mined|^\{|^Error code:|^System check identified|^Buscas e fontes|me de o caminho do report atual para que eu corrija|me de um relatorio de status|nunca tive contato|Vamos criar um CLI|Comece um módulo simples|Vamos fazer um teste completo|Execute a \*\*Fase|# Execução Cirúrgica|Aplique o patch cirúrgico|Pode seguir com a Opção|Vamos pela Opção|Sim, pode aplicar o Patch|Vamos de Opção|atraplahei com o modo voz|veja se relamente os checks/i;

async function mineSessionHistoryFile({ filePath, client, parseRow }) {
  if (!(await pathExists(filePath))) {
    return [];
  }

  const raw = await fs.readFile(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const items = [];
  const seenNormalized = new Set();

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]?.trim() ?? '';
    if (!trimmed) continue;
    let row;
    try {
      row = JSON.parse(trimmed);
    } catch {
      continue;
    }

    const extracted = parseRow(row);
    if (!extracted) continue;

    const textRaw = String(extracted.text ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    if (textRaw.length < 15 || textRaw.length > 700) continue;
    if (SESSION_EXCLUDE_RE.test(textRaw)) continue;
    if (!SESSION_CORRECTION_RE.test(textRaw)) continue;

    // Ignora perguntas puras de entendimento sem correção real
    if (
      /\?$/.test(textRaw) &&
      !/nao era pra|não era pra|errado|quebrou|morrendo|travado|corrija|corrige/i.test(textRaw)
    ) {
      continue;
    }

    const normKey = textRaw.toLowerCase().slice(0, 70);
    if (seenNormalized.has(normKey)) {
      continue;
    }
    seenNormalized.add(normKey);

    const ts = normalizeIsoTimestamp(extracted.ts);
    const repo = sanitizeText(extracted.repo || client, 80);
    const text = sanitizeText(textRaw, 260);
    const evidenceRef = `session:${client}:${ts.slice(0, 19)}Z#${i + 1}`;
    const cls = classifyEvent({ text, source: 'session_log', evidenceRef });

    items.push({
      ts,
      client,
      repo,
      correction_text: text,
      source: 'session_log',
      evidence_ref: evidenceRef,
      dedupe_key: `session:${client}:${normKey}`,
      ...cls,
    });
  }

  return items;
}

function collapseRetries(items) {
  // Ordena mais recente primeiro e colapsa retries automatizados com mesma `dedupe_key`
  const sorted = [...items].sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  const byKey = new Map();

  for (const item of sorted) {
    const existing = byKey.get(item.dedupe_key);
    if (!existing) {
      byKey.set(item.dedupe_key, {
        ...item,
        collapsed_retries: 0,
      });
    } else {
      existing.collapsed_retries += 1;
    }
  }

  return [...byKey.values()];
}

function annotateRecurrence(items) {
  const byPattern = new Map();
  for (const item of items) {
    if (item.pattern_id.startsWith('unique:')) {
      continue;
    }
    const list = byPattern.get(item.pattern_id) ?? [];
    list.push(item.evidence_ref);
    byPattern.set(item.pattern_id, list);
  }

  return items.map((item) => {
    const refs = byPattern.get(item.pattern_id) ?? [];
    const repeated = refs.length >= 2;
    const record = {
      ts: item.ts,
      client: item.client,
      repo: item.repo,
      correction_text: item.correction_text,
      repeated,
      deterministic_checkable: item.deterministic_checkable,
      covered_by_standard_linter: item.covered_by_standard_linter,
      kind: item.kind,
      v2_bucket: item.v2_bucket,
      source: item.source,
      evidence_ref: item.evidence_ref,
      pattern_id: item.pattern_id,
    };

    if (repeated) {
      record.recurrence_refs = refs;
    }
    if (item.collapsed_retries > 0) {
      record.collapsed_retries = item.collapsed_retries;
    }
    return record;
  });
}

function summarizeMined(records, allCollapsedCount, limit) {
  const total = records.length;
  const countWhere = (fn) => records.filter(fn).length;
  const pct = (n) => (total === 0 ? 0 : Number(((100 * n) / total).toFixed(1)));

  const repeated = countWhere((r) => r.repeated);
  const checkable = countWhere((r) => r.deterministic_checkable);
  const linter = countWhere((r) => r.covered_by_standard_linter);
  const checkableNoLinter = countWhere(
    (r) => r.deterministic_checkable && !r.covered_by_standard_linter,
  );
  const sweetSpot = countWhere(
    (r) => r.repeated && r.deterministic_checkable && !r.covered_by_standard_linter,
  );

  const bySource = { git_fix: 0, orch_gate_checker: 0, session_log: 0 };
  const byBucket = { invariant: 0, negative_memory: 0, adr: 0, preference: 0, one_off: 0 };
  const recurringPatterns = new Map();

  for (const r of records) {
    if (r.source in bySource) bySource[r.source] += 1;
    if (r.v2_bucket in byBucket) byBucket[r.v2_bucket] += 1;
    if (r.repeated) {
      const entry = recurringPatterns.get(r.pattern_id) ?? {
        pattern_id: r.pattern_id,
        count: 0,
        deterministic_checkable: r.deterministic_checkable,
        covered_by_standard_linter: r.covered_by_standard_linter,
        kind: r.kind,
        v2_bucket: r.v2_bucket,
        evidence_refs: [],
        sample: r.correction_text,
      };
      entry.count += 1;
      entry.evidence_refs.push(r.evidence_ref);
      recurringPatterns.set(r.pattern_id, entry);
    }
  }

  const topRecurring = [...recurringPatterns.values()].sort((a, b) => b.count - a.count);
  const repeatedPct = pct(repeated);
  const checkableNoLinterPct = pct(checkableNoLinter);

  const passRepeated = repeatedPct >= 30;
  const passCheckableNoLinter = checkableNoLinterPct >= 30;
  const gateVerdict =
    passRepeated && passCheckableNoLinter
      ? 'PASS'
      : passRepeated || passCheckableNoLinter
        ? 'PARCIAL'
        : 'FAIL';

  return {
    total_mined: total,
    total_available_after_dedupe: allCollapsedCount,
    limit,
    gate_verdict: gateVerdict,
    gate_criteria: {
      repeated_ge_30pct: { actual_pct: repeatedPct, passed: passRepeated },
      checkable_no_linter_ge_30pct: {
        actual_pct: checkableNoLinterPct,
        passed: passCheckableNoLinter,
      },
    },
    metrics: {
      repeated: { count: repeated, pct: repeatedPct },
      deterministic_checkable: { count: checkable, pct: pct(checkable) },
      covered_by_standard_linter: { count: linter, pct: pct(linter) },
      checkable_no_linter: { count: checkableNoLinter, pct: checkableNoLinterPct },
      sweet_spot: { count: sweetSpot, pct: pct(sweetSpot) },
    },
    by_source: bySource,
    by_v2_bucket: byBucket,
    top_recurring: topRecurring,
  };
}

function formatSummaryText(summary, outPath, dryRun) {
  const lines = [];
  lines.push(
    `# Mineração Real de Correções — Etapa 0 (${summary.total_mined}/${summary.limit} mais recentes, ${summary.total_available_after_dedupe} disponíveis após colapsar retries)`,
  );
  lines.push(`Destino: ${dryRun ? '(dry-run — não gravado)' : outPath}`);
  lines.push(`Veredito Gate Etapa 0: **${summary.gate_verdict}**`);
  lines.push('');
  lines.push('## Resumo Quantitativo');
  lines.push(
    `- repeated: ${summary.metrics.repeated.count}/${summary.total_mined} (${summary.metrics.repeated.pct}%) [critério >= 30%: ${summary.gate_criteria.repeated_ge_30pct.passed ? 'PASS' : 'FAIL'}]`,
  );
  lines.push(
    `- deterministic_checkable: ${summary.metrics.deterministic_checkable.count}/${summary.total_mined} (${summary.metrics.deterministic_checkable.pct}%)`,
  );
  lines.push(
    `- covered_by_standard_linter: ${summary.metrics.covered_by_standard_linter.count}/${summary.total_mined} (${summary.metrics.covered_by_standard_linter.pct}%)`,
  );
  lines.push(
    `- checkable sem linter padrão: ${summary.metrics.checkable_no_linter.count}/${summary.total_mined} (${summary.metrics.checkable_no_linter.pct}%) [critério >= 30%: ${summary.gate_criteria.checkable_no_linter_ge_30pct.passed ? 'PASS' : 'FAIL'}]`,
  );
  lines.push(
    `- sweet spot (repeated && checkable && !linter): ${summary.metrics.sweet_spot.count}/${summary.total_mined} (${summary.metrics.sweet_spot.pct}%)`,
  );
  lines.push('');
  lines.push('## Fontes');
  for (const [k, v] of Object.entries(summary.by_source)) {
    lines.push(`- ${k}: ${v}`);
  }
  lines.push('');
  lines.push('## Distribuição v2_bucket');
  for (const [k, v] of Object.entries(summary.by_v2_bucket)) {
    lines.push(`- ${k}: ${v}`);
  }
  lines.push('');
  lines.push('## Top Padrões Recorrentes');
  for (const p of summary.top_recurring.slice(0, 10)) {
    lines.push(
      `- [${p.count}x | checkable=${p.deterministic_checkable} | linter=${p.covered_by_standard_linter} | bucket=${p.v2_bucket}] ${p.pattern_id}: ${p.sample.slice(0, 120)} (refs: ${p.evidence_refs.slice(0, 4).join(', ')})`,
    );
  }
  return `${lines.join('\n')}\n`;
}

async function main() {
  if (!assertGuards()) {
    return;
  }

  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      options: {
        out: { type: 'string' },
        limit: { type: 'string' },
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

  const outPath =
    typeof parsed.values.out === 'string' && parsed.values.out.trim().length > 0
      ? path.resolve(parsed.values.out)
      : DEFAULT_OUT_PATH;

  const limit = parsed.values.limit ? Number(parsed.values.limit) : DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    process.stderr.write('Erro: --limit deve ser um inteiro entre 1 e 500.\n');
    process.exitCode = 2;
    return;
  }

  const allRaw = [];

  // Fonte 1: Git (somente leitura)
  for (const repoPath of DEFAULT_GIT_REPOS) {
    if (await pathExists(path.join(repoPath, '.git'))) {
      allRaw.push(...mineGitRepo(repoPath));
    }
  }

  // Fonte 2: Orquestrador state.sqlite (somente leitura)
  allRaw.push(...(await mineOrchestratorDb(DEFAULT_ORCH_DB)));

  // Fonte 3: Histórico local de sessões (somente leitura)
  const home = os.homedir();
  allRaw.push(
    ...(await mineSessionHistoryFile({
      filePath: path.join(home, '.claude', 'history.jsonl'),
      client: 'claude-code',
      parseRow: (r) => ({
        text: r.display,
        ts: r.timestamp,
        repo: r.project ? path.basename(String(r.project)) : 'claude-code',
      }),
    })),
  );
  allRaw.push(
    ...(await mineSessionHistoryFile({
      filePath: path.join(home, '.codex', 'history.jsonl'),
      client: 'codex',
      parseRow: (r) => ({
        text: r.text,
        ts: r.ts,
        repo: 'codex-session',
      }),
    })),
  );
  allRaw.push(
    ...(await mineSessionHistoryFile({
      filePath: path.join(home, '.gemini', 'antigravity-cli', 'history.jsonl'),
      client: 'antigravity',
      parseRow: (r) => ({
        text: r.display,
        ts: r.timestamp,
        repo: r.workspace ? path.basename(String(r.workspace)) : 'antigravity',
      }),
    })),
  );

  // Colapsa retries automatizados dentro do mesmo run/pattern, pega os N mais recentes, e calcula recorrência real
  const collapsed = collapseRetries(allRaw);
  const topN = collapsed.slice(0, limit);
  const records = annotateRecurrence(topN);
  const summary = summarizeMined(records, collapsed.length, limit);

  if (parsed.values['dry-run'] !== true) {
    const dir = path.dirname(outPath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      await fs.chmod(dir, 0o700);
    } catch {
      // Best-effort.
    }
    const content = records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '');
    await fs.writeFile(outPath, content, { encoding: 'utf8', mode: 0o600 });
    try {
      await fs.chmod(outPath, 0o600);
    } catch {
      // Best-effort.
    }
  }

  if (parsed.values.json === true) {
    process.stdout.write(`${JSON.stringify({ out_path: outPath, summary, records }, null, 2)}\n`);
  } else {
    process.stdout.write(formatSummaryText(summary, outPath, parsed.values['dry-run'] === true));
  }
}

void main();
