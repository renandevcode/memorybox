#!/usr/bin/env node
/**
 * F2 — Eval determinístico da Memory Box consolidada.
 *
 * Cobre (sem provedores ao vivo):
 *  1. Troca de agente (claude-code -> codex -> antigravity) e de branch no MESMO repo git real:
 *     cada branch recupera o handoff da própria branch (sem vazar a outra).
 *  2. Persona (`personal`) nunca aparece em sessão sem escopo personal (0 leaks).
 *  3. Orçamentos: handoff <= 450 tokens, total <= 1500 tokens.
 *  4. Latência do compile: p95 <= 20 ms (medida, não suposta).
 *  5. Tokens: total emitido <= baseline naive (todo o material bruto que um agente sem Memory Box
 *     precisaria reler).
 *
 * Fora deste script (exige provedores autenticados no host): Júri Exógeno Cego para qualidade
 * da saída e smokes ao vivo de troca de sessão. Ver /tmp/memorybox-plan-report.md.
 *
 * Uso: node scripts/eval-consolidated-memory.mjs [--receipt <path>]
 * Requer `pnpm build` prévio (usa packages/<pkg>/dist).
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

const core = await load('packages/core/dist/index.js');
const daemon = await load('packages/daemon/dist/index.js');
const storageMod = await load('packages/storage-local/dist/index.js');

const { computeHandoffChecksum, computeMemoryContentHash, generateUlid } = core;
const { ContextCompiler, deriveRepoId, estimateJsonTokens } = daemon;
const { LocalStorage } = storageMod;

const HANDOFF_BUDGET = 450;
const TOTAL_BUDGET = 1500;
const COMPILE_P95_MS = 20;
const ITERATIONS = 30;

const receiptArg = process.argv.indexOf('--receipt');
const receiptPath = receiptArg >= 0 ? process.argv[receiptArg + 1] : null;
// --emit-context <path>: grava o contexto compilado por branch e o da sessão só-projeto (entrada do smoke ao vivo).
const emitArg = process.argv.indexOf('--emit-context');
const emitPath = emitArg >= 0 ? process.argv[emitArg + 1] : null;
const emitted = { branches: [], project_only: null };

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail });
  process.stdout.write(`  [${ok ? 'OK ' : 'FAIL'}] ${name} — ${detail}\n`);
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeHandoff(repoId, branch, agent, summary, createdAt) {
  const base = {
    id: generateUlid(),
    repo_id: repoId,
    agent_from: agent,
    branch,
    head_sha: 'a'.repeat(40),
    diff_stat: '',
    modified_files: [],
    failing_checks: [],
    summary,
    next_steps: ['continuar'],
    open_questions: [],
    blockers: [],
    created_at: createdAt,
  };
  return { ...base, checksum: computeHandoffChecksum(base) };
}

function makeItem(input) {
  const bodyMd = `${input.summary}\nCorpo de ${input.title}.`;
  return {
    id: generateUlid(),
    tenant_id: input.scope === 'personal' ? null : null,
    project_id: input.projectId,
    scope: input.scope,
    epistemic_type: input.epistemicType,
    lifecycle: 'active',
    origin: 'human',
    title: input.title,
    summary: input.summary,
    body_md: bodyMd,
    valid_from: input.updatedAt,
    valid_to: null,
    replaces_id: null,
    related_paths: [],
    commit_sha: null,
    provenance: { author_id: 'eval', source_ref: 'eval-consolidated-memory', session_id: null },
    version: 1,
    content_hash: computeMemoryContentHash({
      title: input.title,
      summary: input.summary,
      body_md: bodyMd,
    }),
    updated_at: input.updatedAt,
  };
}

function session(allowedScopes, clientKind) {
  return {
    token_id: generateUlid(),
    client_kind: clientKind,
    user_id: 'eval-user',
    allowed_scopes: allowedScopes,
    tenant_id: null,
    allowed_project_ids: null,
    created_at: '2026-12-01T00:00:00.000Z',
    revoked_at: null,
  };
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

async function main() {
  process.stdout.write('Memory Box F2 — eval consolidado (determinístico)\n');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-eval-f2-'));
  const repoDir = path.join(work, 'repo');
  fs.mkdirSync(repoDir);
  try {
    // Real git repo with two branches, switched sequentially (same repo_id).
    git(repoDir, ['init', '-q', '-b', 'main']);
    git(repoDir, [
      '-c',
      'user.email=eval@local',
      '-c',
      'user.name=eval',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    ]);
    git(repoDir, ['branch', 'feat/a']);
    git(repoDir, ['branch', 'feat/b']);

    const opened = LocalStorage.open({
      vaultDir: path.join(work, 'personal'),
      dbPath: path.join(work, 'index.sqlite'),
    });
    if (!opened.ok) throw new Error(`storage open failed: ${opened.error.message}`);
    const storage = opened.value;
    try {
      const repoId = deriveRepoId(repoDir);
      const t0 = '2026-12-01T10:00:00.000Z';
      const personalSecret = 'PERSONA-PT-BR-RESPOSTAS-CURTAS';
      const projectDecision = 'DECISAO-TIMEOUT-HTTP-10S';
      const seededItems = [];
      for (const item of [
        makeItem({
          scope: 'personal',
          projectId: null,
          epistemicType: 'constraint',
          title: 'Persona',
          summary: personalSecret,
          updatedAt: t0,
        }),
        makeItem({
          scope: 'project',
          projectId: repoId,
          epistemicType: 'decision',
          title: 'Decisao',
          summary: projectDecision,
          updatedAt: t0,
        }),
      ]) {
        seededItems.push(item);
        const r = storage.upsertIndexedItem(item);
        if (!r.ok) throw new Error(`seed item failed: ${r.error.message}`);
      }

      // Handoffs: each branch has its own state, written by a different agent.
      const hA = makeHandoff(
        repoId,
        'feat/a',
        'claude-code',
        'ESTADO-A-claude',
        '2026-12-02T00:00:00.000Z',
      );
      const hB = makeHandoff(
        repoId,
        'feat/b',
        'codex',
        'ESTADO-B-codex',
        '2026-12-03T00:00:00.000Z',
      );
      if (!storage.saveHandoffPacket(hA).ok || !storage.saveHandoffPacket(hB).ok) {
        throw new Error('seed handoff failed');
      }

      const compiler = new ContextCompiler({
        storage,
        pendingNotificationsProvider: { listPending: () => [] },
      });
      const fullSession = session(['personal', 'project'], 'claude-code');
      const projectOnlySession = session(['project'], 'antigravity');

      // 1. Provider switch on each branch: antigravity resumes the branch's own handoff.
      const runs = [];
      const timings = [];
      const switches = [
        {
          branch: 'feat/a',
          agent: 'claude-code',
          expect: 'ESTADO-A-claude',
          other: 'ESTADO-B-codex',
        },
        { branch: 'feat/b', agent: 'codex', expect: 'ESTADO-B-codex', other: 'ESTADO-A-claude' },
      ];
      for (const sw of switches) {
        git(repoDir, ['checkout', '-q', sw.branch]);
        const res = await compiler.compile(fullSession, 'antigravity', {
          repo_path: repoDir,
          agent: 'antigravity',
        });
        if (!res.ok) throw new Error(`compile failed on ${sw.branch}: ${res.error.message}`);
        const out = res.value;
        const serialized = JSON.stringify(out);
        emitted.branches.push({
          branch: sw.branch,
          expect: sw.expect,
          other: sw.other,
          context: serialized,
        });
        check(
          `troca para antigravity em ${sw.branch} recupera o handoff da própria branch`,
          serialized.includes(sw.expect) && out.handoff?.branch === sw.branch,
          `handoff.branch=${out.handoff?.branch ?? 'null'}`,
        );
        check(
          `sem vazamento de handoff de outra branch em ${sw.branch}`,
          !serialized.includes(sw.other),
          `outra branch ausente=${!serialized.includes(sw.other)}`,
        );
        const handoffTokens = estimateJsonTokens(out.handoff);
        check(
          `handoff <= ${HANDOFF_BUDGET} tokens em ${sw.branch}`,
          handoffTokens <= HANDOFF_BUDGET,
          `${handoffTokens} tokens`,
        );
        check(
          `total <= ${TOTAL_BUDGET} tokens em ${sw.branch}`,
          out.token_estimate <= TOTAL_BUDGET && estimateJsonTokens(out) <= TOTAL_BUDGET,
          `token_estimate=${out.token_estimate}`,
        );
        runs.push({
          branch: sw.branch,
          token_estimate: out.token_estimate,
          handoff_tokens: handoffTokens,
        });

        // Latency: repeated compiles on this branch.
        for (let i = 0; i < ITERATIONS; i += 1) {
          const start = performance.now();
          await compiler.compile(fullSession, 'antigravity', {
            repo_path: repoDir,
            agent: 'antigravity',
          });
          timings.push(performance.now() - start);
        }
      }

      // 2. Persona never leaks into a session without personal scope.
      git(repoDir, ['checkout', '-q', 'feat/a']);
      const projOnly = await compiler.compile(projectOnlySession, 'antigravity', {
        repo_path: repoDir,
        agent: 'antigravity',
      });
      if (!projOnly.ok) throw new Error(`project-only compile failed: ${projOnly.error.message}`);
      const projJson = JSON.stringify(projOnly.value);
      emitted.project_only = { context: projJson, persona_marker: personalSecret };
      check(
        'persona (personal) não vaza para sessão sem escopo personal',
        !projJson.includes(personalSecret),
        'leaks=0',
      );
      check(
        'decisão de projeto continua disponível para sessão de projeto',
        projJson.includes(projectDecision),
        'decisão presente',
      );

      // Latency gate.
      const p95 = percentile(timings, 95);
      check(
        `compile p95 <= ${COMPILE_P95_MS} ms`,
        p95 <= COMPILE_P95_MS,
        `p50=${percentile(timings, 50).toFixed(2)}ms p95=${p95.toFixed(2)}ms (n=${timings.length})`,
      );

      // 3. Tokens vs naive baseline (raw material an agent without the Memory Box would reread).
      // Baseline honesto: registros COMPLETOS sem compressão (corpo, proveniência, checksums),
      // que um agente sem Memory Box precisaria reler. Não é um resumo artificial.
      const baselineTokens = estimateJsonTokens({ memory_items: seededItems, handoffs: [hA, hB] });
      const mbTokens = Math.max(...runs.map((r) => r.token_estimate));
      check(
        'tokens totais <= baseline naive sem Memory Box',
        mbTokens <= baselineTokens,
        `memorybox=${mbTokens} baseline=${baselineTokens}`,
      );
    } finally {
      storage.close();
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }

  const failed = checks.filter((c) => !c.ok);
  const receipt = {
    as_of: new Date().toISOString(),
    gate: failed.length === 0 ? 'PASS' : 'FAIL',
    checks,
    pending_live: [
      'Júri Exógeno Cego (qualidade da saída)',
      'troca de sessão com provedores ao vivo (claude/codex/agy)',
    ],
  };
  process.stdout.write(
    `\nGATE: ${receipt.gate} (${checks.length - failed.length}/${checks.length} checagens)\n`,
  );
  if (receiptPath) fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  if (emitPath) fs.writeFileSync(emitPath, `${JSON.stringify(emitted, null, 2)}\n`);
  process.exitCode = failed.length === 0 ? 0 : 1;
}

main().catch((error) => {
  process.stderr.write(
    `eval-consolidated-memory failed: ${error instanceof Error ? error.stack : String(error)}\n`,
  );
  process.exitCode = 1;
});
