#!/usr/bin/env node
/**
 * Etapa 1 — Harness E2E dos guardrails declarativos (modo warn).
 *
 * Tudo roda em diretórios temporários com --base-dir próprio: zero toque em ~/.memorybox.
 * Medições:
 *   A. Precision / Recall / FP rate das 5 regras sobre evals/stage1-guardrails-labeled.json
 *      (casos escritos à mão; ver `provenance` no arquivo).
 *   B. Latência p50/p95: (i) avaliação in-process; (ii) hook real via processo `node` (wall clock).
 *   C. Reversibilidade: guard init -> doctor -> uninstall restaura o estado original.
 *   D. Hooks SessionStart (startup e compact) devolvem JSON válido com additionalContext.
 *   E. AGENTS.md idempotente, preserva conteúdo manual e recusa marcadores malformados.
 *   F. Zero vazamento: segredo sintético plantado na constituição não aparece em saídas/AGENTS.md.
 *
 * Exit code: 0 somente se FP rate < 5% e todas as checagens funcionais passam.
 * Metas de latência são reportadas separadamente (ver resumo).
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_DIST = path.join(ROOT, 'packages', 'cli', 'dist');
const HOOK_BIN = path.join(CLI_DIST, 'guard-hook.js');
const DATASET = path.join(ROOT, 'evals', 'stage1-guardrails-labeled.json');
const FP_MAX = 0.05;
const LATENCY_BUDGET_MS = 20;

if (!fs.existsSync(path.join(CLI_DIST, 'index.js'))) {
  process.stderr.write('Build ausente: rode `pnpm build` antes do harness.\n');
  process.exit(2);
}

const cli = await import(path.join(CLI_DIST, 'index.js'));
const { evaluateShellCommandGuardrails, evaluateGitDiffGuardrails, runCli } = cli;

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok, detail });
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function round(n) {
  return Math.round(n * 100) / 100;
}

function buildDiff(caseItem) {
  if (!caseItem.path) return '';
  const lines = [
    `diff --git a/${caseItem.path} b/${caseItem.path}`,
    `--- a/${caseItem.path}`,
    `+++ b/${caseItem.path}`,
    `@@ -0,0 +1,${caseItem.added.length} @@`,
    ...caseItem.added.map((l) => `+${l}`),
  ];
  return `${lines.join('\n')}\n`;
}

function evaluateCase(caseItem) {
  if (caseItem.surface === 'shell_command') {
    return evaluateShellCommandGuardrails({
      command: caseItem.command,
      hasPackageJson: caseItem.hasPackageJson,
      env: {},
    });
  }
  return evaluateGitDiffGuardrails({
    diffText: buildDiff(caseItem),
    changedPaths: caseItem.changed_paths ?? [],
  });
}

// ------------------------------------------------------------------ A. labeled eval
const dataset = JSON.parse(fs.readFileSync(DATASET, 'utf8'));
const perRule = new Map();
const perCaseTimes = [];
const misses = [];

for (const caseItem of dataset.cases) {
  const t0 = performance.now();
  const result = evaluateCase(caseItem);
  perCaseTimes.push(performance.now() - t0);
  const predicted = result.warnings.some((w) => w.rule_id === caseItem.rule_id);
  const actual = caseItem.label === 'violation';
  const bucket = perRule.get(caseItem.rule_id) ?? { tp: 0, fp: 0, fn: 0, tn: 0 };
  if (predicted && actual) bucket.tp += 1;
  else if (predicted && !actual) bucket.fp += 1;
  else if (!predicted && actual) bucket.fn += 1;
  else bucket.tn += 1;
  perRule.set(caseItem.rule_id, bucket);
  if (predicted !== actual)
    misses.push({ id: caseItem.id, expected: actual ? 'violation' : 'clean' });
}

const totals = { tp: 0, fp: 0, fn: 0, tn: 0 };
const ruleRows = [];
for (const [ruleId, b] of [...perRule.entries()].sort()) {
  totals.tp += b.tp;
  totals.fp += b.fp;
  totals.fn += b.fn;
  totals.tn += b.tn;
  ruleRows.push({
    rule_id: ruleId,
    tp: b.tp,
    fp: b.fp,
    fn: b.fn,
    tn: b.tn,
    precision: b.tp + b.fp === 0 ? null : round(b.tp / (b.tp + b.fp)),
    recall: b.tp + b.fn === 0 ? null : round(b.tp / (b.tp + b.fn)),
    fp_rate: b.fp + b.tn === 0 ? null : round(b.fp / (b.fp + b.tn)),
  });
}
const negatives = totals.fp + totals.tn;
const fpRate = negatives === 0 ? 1 : totals.fp / negatives;
check(
  'labeled_fp_rate_below_5pct',
  fpRate < FP_MAX,
  `FP rate ${(fpRate * 100).toFixed(2)}% (${totals.fp}/${negatives} negativos)`,
);

const sortedEval = [...perCaseTimes].sort((a, b) => a - b);

// ------------------------------------------------------------------ helpers for CLI runs
function makeRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `mb-stage1-${prefix}-`));
  const repo = path.join(dir, 'repo');
  const base = path.join(dir, 'base');
  fs.mkdirSync(path.join(repo, '.memorybox', 'constitution'), { recursive: true });
  fs.mkdirSync(base, { recursive: true });
  // Synthetic fixture secret, assembled at runtime so no scanner matches the source file.
  const fakeSecret = `ghp_${'Q'.repeat(36)}`;
  fs.writeFileSync(
    path.join(repo, '.memorybox', 'constitution', '00-core.md'),
    `# Regras\n- Use pnpm.\n- Token de teste: ${fakeSecret}\n`,
  );
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Projeto\nConteúdo manual do time.\n');
  const git = (args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git(['init', '-q']);
  git(['config', 'user.email', 'harness@localhost']);
  git(['config', 'user.name', 'harness']);
  git(['add', '-A']);
  git(['commit', '-qm', 'base']);
  return { dir, repo, base, fakeSecret, git };
}

async function runMb(args, { cwd, stdin = '' } = {}) {
  let out = '';
  let err = '';
  const env = { ...process.env };
  delete env.MEMORYBOX_ROLE;
  const code = await runCli(args, {
    cwd: cwd ?? ROOT,
    env,
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      err += t;
    },
    readStdin: async () => stdin,
  });
  return { code, out, err };
}

function removeTemp(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// ------------------------------------------------------------------ C/D/E/F functional
const fixture = makeRepo('func');
try {
  const settingsPath = path.join(fixture.repo, '.claude', 'settings.local.json');
  const agentsPath = path.join(fixture.repo, 'AGENTS.md');
  const originalAgents = fs.readFileSync(agentsPath, 'utf8');

  // C. init
  const init = await runMb(['guard', 'init', '--repo', fixture.repo, '--base-dir', fixture.base]);
  check('guard_init_exit_0', init.code === 0, init.err || init.out.trim());
  const settings = fs.existsSync(settingsPath)
    ? JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
    : {};
  const managedCount = JSON.stringify(settings).split('MB_GUARD_MANAGED=1').length - 1;
  check('guard_init_four_managed_hooks', managedCount === 4, `managed=${managedCount}`);
  const compactEntry = (settings.hooks?.SessionStart ?? []).some((g) => g.matcher === 'compact');
  check('session_start_compact_matcher_present', compactEntry, 'matcher compact');

  // C. doctor
  const doctor = await runMb([
    'guard',
    'doctor',
    '--repo',
    fixture.repo,
    '--base-dir',
    fixture.base,
  ]);
  check(
    'guard_doctor_no_fail',
    doctor.code === 0,
    doctor.out.split('\n').find((l) => l.includes('[FAIL]')) ?? 'ok',
  );

  // D. SessionStart (startup and compact) via hook entrypoint with stdin payload
  for (const source of ['startup', 'compact']) {
    const payload = JSON.stringify({ hook_event_name: 'SessionStart', source, cwd: fixture.repo });
    const res = await runMb(
      ['guard', 'hook', 'session-start', '--repo', fixture.repo, '--base-dir', fixture.base],
      {
        cwd: fixture.repo,
        stdin: payload,
      },
    );
    let parsed = null;
    try {
      parsed = JSON.parse(res.out);
    } catch {
      parsed = null;
    }
    const ctx = parsed?.hookSpecificOutput?.additionalContext;
    check(
      `session_start_${source}_json_additional_context`,
      res.code === 0 &&
        parsed?.hookSpecificOutput?.hookEventName === 'SessionStart' &&
        typeof ctx === 'string' &&
        ctx.length > 0,
      `exit=${res.code}`,
    );
    check(
      `session_start_${source}_no_secret_leak`,
      !res.out.includes(fixture.fakeSecret) && res.out.includes('[REDACTED'),
      'segredo sintético ausente da saída',
    );
  }

  // E. idempotent AGENTS.md with manual content preserved
  const exp1 = await runMb(['export-agents', '--repo', fixture.repo]);
  const agentsAfterFirst = fs.readFileSync(agentsPath, 'utf8');
  const exp2 = await runMb(['export-agents', '--repo', fixture.repo]);
  const agentsAfterSecond = fs.readFileSync(agentsPath, 'utf8');
  check(
    'export_agents_idempotent',
    exp1.code === 0 &&
      exp2.code === 0 &&
      agentsAfterFirst === agentsAfterSecond &&
      exp2.out.includes('unchanged'),
    'segunda execução = unchanged',
  );
  check(
    'export_agents_preserves_manual_content',
    agentsAfterSecond.startsWith('# Projeto\nConteúdo manual do time.\n'),
    'conteúdo manual no topo preservado',
  );
  check(
    'export_agents_no_secret_leak',
    !agentsAfterSecond.includes(fixture.fakeSecret),
    'AGENTS.md sem segredo',
  );
  const gitStatus = fixture.git(['status', '--porcelain']).stdout;
  check(
    'no_git_add_of_agents_or_settings',
    !gitStatus.split('\n').some((l) => l.startsWith('A ')) &&
      !gitStatus.includes('settings.local.json'),
    'nada staged; settings fora do Git',
  );

  // F. malformed markers are refused without touching the file
  fs.writeFileSync(agentsPath, `${agentsAfterSecond}\n<!-- memorybox:start -->\nsem fim\n`);
  const brokenBefore = fs.readFileSync(agentsPath, 'utf8');
  const broken = await runMb(['export-agents', '--repo', fixture.repo]);
  check(
    'malformed_markers_refused',
    broken.code !== 0 && fs.readFileSync(agentsPath, 'utf8') === brokenBefore,
    'exit != 0 e arquivo intacto',
  );
  fs.writeFileSync(agentsPath, agentsAfterSecond);

  // C. uninstall reverses everything
  const uninstall = await runMb(['guard', 'uninstall', '--repo', fixture.repo]);
  check('guard_uninstall_exit_0', uninstall.code === 0, uninstall.err || uninstall.out.trim());
  check(
    'uninstall_removes_settings_created_by_us',
    !fs.existsSync(settingsPath),
    'settings.local.json removido',
  );
  check(
    'uninstall_restores_agents_byte_for_byte',
    fs.readFileSync(agentsPath, 'utf8') === originalAgents,
    'AGENTS.md idêntico ao original',
  );
} finally {
  removeTemp(fixture.dir);
}

// Reversibilidade com settings preexistente do usuário (hooks próprios devem ser preservados)
const userFixture = makeRepo('user');
try {
  const settingsPath = path.join(userFixture.repo, '.claude', 'settings.local.json');
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  const userSettings = {
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-hook' }] }],
    },
    permissions: { allow: ['Bash(ls:*)'] },
  };
  fs.writeFileSync(settingsPath, `${JSON.stringify(userSettings, null, 2)}\n`);
  await runMb([
    'guard',
    'init',
    '--repo',
    userFixture.repo,
    '--base-dir',
    userFixture.base,
    '--no-agents-md',
  ]);
  const withUser = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  const userHookKept = JSON.stringify(withUser).includes('echo user-hook');
  check('user_hooks_preserved_on_install', userHookKept, 'hook do usuário presente após init');
  await runMb(['guard', 'uninstall', '--repo', userFixture.repo]);
  const restored = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  check(
    'uninstall_restores_user_settings_exactly',
    JSON.stringify(restored) === JSON.stringify(userSettings),
    'settings do usuário idênticos ao original',
  );
} finally {
  removeTemp(userFixture.dir);
}

// ------------------------------------------------------------------ B. latency
const hookRepo = makeRepo('lat');
let hookWall = [];
try {
  const payloadPre = JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'python3 scripts/run_gate.py' },
    cwd: hookRepo.repo,
  });
  for (let i = 0; i < 30; i += 1) {
    const t0 = performance.now();
    spawnSync(
      process.execPath,
      [HOOK_BIN, 'pre-tool-use', '--repo', hookRepo.repo, '--base-dir', hookRepo.base],
      {
        input: payloadPre,
        encoding: 'utf8',
        timeout: 5000,
      },
    );
    hookWall.push(performance.now() - t0);
  }
} finally {
  removeTemp(hookRepo.dir);
}
hookWall = hookWall.sort((a, b) => a - b);

const inProcessP50 = percentile(sortedEval, 50);
const inProcessP95 = percentile(sortedEval, 95);
const hookP50 = percentile(hookWall, 50);
const hookP95 = percentile(hookWall, 95);

// ------------------------------------------------------------------ report
const functional = checks.filter((c) => c.name !== 'labeled_fp_rate_below_5pct');
const functionalOk = functional.every((c) => c.ok);
const gateOk = fpRate < FP_MAX && functionalOk;

const report = {
  dataset: {
    path: path.relative(ROOT, DATASET),
    cases: dataset.cases.length,
    provenance: 'hand-authored',
  },
  rules: ruleRows,
  totals: {
    ...totals,
    precision: totals.tp + totals.fp === 0 ? null : round(totals.tp / (totals.tp + totals.fp)),
    recall: totals.tp + totals.fn === 0 ? null : round(totals.tp / (totals.tp + totals.fn)),
    fp_rate: round(fpRate * 100) / 100,
  },
  misses,
  latency_ms: {
    in_process_eval_p50: round(inProcessP50),
    in_process_eval_p95: round(inProcessP95),
    in_process_meta_met: inProcessP95 < LATENCY_BUDGET_MS,
    hook_process_wall_p50: round(hookP50),
    hook_process_wall_p95: round(hookP95),
    hook_process_meta_met: hookP95 < LATENCY_BUDGET_MS,
    hook_samples: hookWall.length,
    budget_ms: LATENCY_BUDGET_MS,
  },
  checks,
  gate_pass: gateOk,
};

if (process.argv.includes('--json')) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  const lines = [];
  lines.push('== Stage 1 E2E — guardrails declarativos (warn) ==');
  lines.push(`Dataset: ${report.dataset.cases} casos (${report.dataset.provenance})`);
  lines.push('');
  lines.push('Regra                             TP  FP  FN  TN  Precision  Recall  FP-rate');
  for (const r of ruleRows) {
    lines.push(
      `${r.rule_id.padEnd(33)} ${String(r.tp).padStart(2)}  ${String(r.fp).padStart(2)}  ${String(r.fn).padStart(2)}  ${String(r.tn).padStart(2)}  ${String(r.precision ?? '-').padStart(9)}  ${String(r.recall ?? '-').padStart(6)}  ${String(r.fp_rate ?? '-').padStart(7)}`,
    );
  }
  lines.push(
    `TOTAL                             ${totals.tp}  ${totals.fp}  ${totals.fn}  ${totals.tn}  ${String(report.totals.precision ?? '-').padStart(9)}  ${String(report.totals.recall ?? '-').padStart(6)}  ${(fpRate * 100).toFixed(2)}%`,
  );
  if (misses.length > 0) {
    lines.push(`Erros: ${misses.map((m) => `${m.id}(esperado ${m.expected})`).join(', ')}`);
  }
  lines.push('');
  lines.push(
    `Latência in-process (avaliação): p50=${report.latency_ms.in_process_eval_p50}ms p95=${report.latency_ms.in_process_eval_p95}ms (meta <${LATENCY_BUDGET_MS}ms: ${report.latency_ms.in_process_meta_met ? 'OK' : 'FALHOU'})`,
  );
  lines.push(
    `Latência hook (processo node, wall clock, n=${hookWall.length}): p50=${report.latency_ms.hook_process_wall_p50}ms p95=${report.latency_ms.hook_process_wall_p95}ms (meta <${LATENCY_BUDGET_MS}ms: ${report.latency_ms.hook_process_meta_met ? 'OK' : 'FALHOU'})`,
  );
  lines.push('');
  lines.push('Checagens funcionais:');
  for (const c of checks) {
    lines.push(`  [${c.ok ? 'OK ' : 'FAIL'}] ${c.name} — ${c.detail}`);
  }
  lines.push('');
  lines.push(`GATE: ${gateOk ? 'PASS' : 'FAIL'} (FP < 5% e checagens funcionais)`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

process.exitCode = gateOk ? 0 : 1;
