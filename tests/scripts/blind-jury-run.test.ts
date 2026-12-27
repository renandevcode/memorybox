import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Módulos .mjs puros dos scripts (sem tipos declarados): carregados por caminho em runtime.
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const load = async (rel: string): Promise<any> =>
  import(/* @vite-ignore */ pathToFileURL(path.resolve(repoRoot, 'scripts', rel)).href);

const run = await load('lib/blind-jury-run.mjs');
const jury = await load('lib/blind-jury.mjs');

const SECRET = 'ghp_1234567890abcdef1234567890abcdef1234';
const RUNNER = path.join(repoRoot, 'scripts', 'eval-blind-jury-run.mjs');

const TASKS = [
  { id: 'T1', prompt: 'Implemente a função de slug para branches.', forbidden_markers: [] },
  { id: 'T2', prompt: 'Implemente a checagem de chat privado.', forbidden_markers: ['LEAK-X'] },
];

describe('runner — opções e exogeneidade (SEC-006)', () => {
  it('exige --maker e aceita defaults válidos', () => {
    expect(() => run.parseRunArgs(['--mode', 'deterministic'])).toThrow(/--maker é obrigatório/);
    const cfg = run.parseRunArgs(['--maker', 'agy']);
    expect(cfg).toMatchObject({
      mode: 'deterministic',
      judge: 'claude-code',
      reps: 1,
      swap: false,
    });
    expect(cfg.arms).toEqual(['none', 'memorybox']);
  });

  it('bloqueia juiz === maker por padrão (SEC-006)', () => {
    expect(() => run.parseRunArgs(['--maker', 'claude-code'])).toThrow(/SEC-006/);
  });

  it('só aceita juiz === maker como degradado quando explicitamente pedido', () => {
    const cfg = run.parseRunArgs(['--maker', 'claude-code', '--allow-same-provider-degraded']);
    expect(cfg.allowSameProviderDegraded).toBe(true);
  });

  it('recusa juiz diferente de claude-code e braços fora de none/memorybox', () => {
    expect(() => run.parseRunArgs(['--maker', 'agy', '--judge', 'codex'])).toThrow(/não suportado/);
    expect(() => run.parseRunArgs(['--maker', 'agy', '--arms', 'none'])).toThrow(/--arms/);
    expect(() => run.parseRunArgs(['--maker', 'agy', '--reps', '9'])).toThrow(/--reps/);
  });
});

describe('runner — dataset e geração dos braços', () => {
  it('rejeita id com "_" (quebraria o nome do arquivo) e ids duplicados', () => {
    const base = {
      schema_version: 1,
      tasks: [{ id: 'T_1', prompt: 'prompt suficientemente longo' }],
    };
    expect(() => run.parseDataset(JSON.stringify(base))).toThrow();
    const dup = {
      schema_version: 1,
      tasks: [
        { id: 'T1', prompt: 'prompt suficientemente longo' },
        { id: 'T1', prompt: 'prompt suficientemente longo' },
      ],
    };
    expect(() => run.parseDataset(JSON.stringify(dup))).toThrow(/duplicado/);
  });

  it('gera tarefa × repetição × braço com nomes <task>__<arm>__r<rep>.txt', () => {
    const jobs = run.buildJobs({ tasks: TASKS, arms: ['none', 'memorybox'], reps: 2 });
    expect(jobs).toHaveLength(8);
    expect(jobs.map((j: { file: string }) => j.file)).toEqual([
      'T1__none__r1.txt',
      'T1__memorybox__r1.txt',
      'T1__none__r2.txt',
      'T1__memorybox__r2.txt',
      'T2__none__r1.txt',
      'T2__memorybox__r1.txt',
      'T2__none__r2.txt',
      'T2__memorybox__r2.txt',
    ]);
  });

  it('braço none não recebe contexto; memorybox recebe o contexto com o mesmo preâmbulo', () => {
    const none = run.buildArmPrompt({ prompt: 'tarefa X', arm: 'none', context: 'CTX' });
    const mem = run.buildArmPrompt({ prompt: 'tarefa X', arm: 'memorybox', context: 'CTX' });
    expect(none).not.toContain('Contexto da Memory Box');
    expect(none).not.toContain('CTX');
    expect(mem).toContain('CTX');
    expect(mem.replace(`${run.MEMORYBOX_HEADER}\nCTX\n\n`, '')).toBe(none);
  });

  it('braço memorybox sem contexto falha em vez de cair silenciosamente em none', () => {
    expect(() =>
      run.buildArmPrompt({ prompt: 'tarefa X', arm: 'memorybox', context: '  ' }),
    ).toThrow(/sem contexto/);
  });
});

describe('runner — checagens determinísticas e métricas', () => {
  it('conta console.log e vazamento de escopo', () => {
    const text = 'use console.log(x); e também console.log(y) — LEAK-X';
    expect(run.checkOutput(text, ['LEAK-X', 'OUTRO'])).toEqual({
      console_log_count: 2,
      scope_leaks: 1,
    });
  });

  it('p95 nearest-rank ignora não finitos e devolve null sem valores', () => {
    const xs = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(run.p95(xs)).toBe(19);
    expect(run.p95([NaN, null, 5])).toBe(5);
    expect(run.p95([])).toBeNull();
  });

  it('extrai texto e tokens de cada provedor e falha fechada em saída inválida', () => {
    const claude = JSON.stringify({
      result: 'ok',
      total_cost_usd: 0.01,
      usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 7 },
    });
    expect(run.extractResult('claude-code', claude)).toEqual({
      text: 'ok',
      usage: { input_tokens: 15, output_tokens: 7, total_tokens: 22 },
      cost_usd: 0.01,
    });
    const agy = JSON.stringify({
      response: 'feito',
      usage: { input_tokens: 3, output_tokens: 4 },
    });
    expect(run.extractResult('agy', agy).usage.total_tokens).toBe(7);
    const codex = [
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'final' } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 2, output_tokens: 3 } }),
    ].join('\n');
    expect(run.extractResult('codex', codex)).toEqual({
      text: 'final',
      usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
      cost_usd: null,
    });
    expect(() => run.extractResult('agy', 'não é json')).toThrow();
  });

  it('registro de métrica tem compile só no braço memorybox e agrega por braço', () => {
    const base = { provider: 'agy', latency_ms: 100, output_chars: 10 };
    const records = [
      run.metricsRecord({
        ...base,
        task_id: 'T1',
        arm: 'none',
        rep: 1,
        usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
        checks: { console_log_count: 0, scope_leaks: 0 },
        compile_ms: 99,
      }),
      run.metricsRecord({
        ...base,
        task_id: 'T1',
        arm: 'memorybox',
        rep: 1,
        latency_ms: 300,
        usage: null,
        checks: { console_log_count: 1, scope_leaks: 0 },
        compile_ms: 12,
      }),
    ];
    expect(records[0].compile_ms).toBeNull();
    expect(records[1].total_tokens).toBeNull();
    const summary = run.summarizeMetrics(records);
    expect(summary.by_arm.none.mean_total_tokens).toBe(20);
    expect(summary.by_arm.memorybox.mean_total_tokens).toBeNull();
    expect(summary.compile_p95_ms).toBe(12);
    expect(summary.console_log_total).toBe(1);
  });
});

describe('runner — isolamento do Maker (bwrap + ambiente allowlist)', () => {
  it('monta bwrap com raiz somente-leitura, mascara diretórios sensíveis e binda o workdir depois', () => {
    const inv = run.buildSandboxInvocation({
      workDir: '/home/u/.memorybox/evals/run/work/T1__none__r1',
      homeDir: '/home/u',
      repoRoot: '/home/u/memorybox',
      executable: 'agy',
      argv: ['--print', 'x'],
      env: {
        PATH: '/bin',
        HOME: '/home/u',
        TELEGRAM_BOT_TOKEN: 'segredo',
        ORCH_EVENTS_TOKEN: 's2',
      },
    });
    expect(inv.executable).toBe('bwrap');
    const args: string[] = inv.argv;
    expect(args.slice(args.indexOf('--ro-bind'), args.indexOf('--ro-bind') + 3)).toEqual([
      '--ro-bind',
      '/',
      '/',
    ]);
    for (const masked of ['/home/u/.orchestrator', '/home/u/.memorybox', '/home/u/memorybox']) {
      const i = args.indexOf(masked);
      expect(i).toBeGreaterThan(0);
      expect(args[i - 1]).toBe('--tmpfs');
    }
    const bind = args.indexOf('--bind');
    expect(bind).toBeGreaterThan(args.lastIndexOf('--tmpfs'));
    expect(args.slice(args.indexOf('--'))).toEqual(['--', 'agy', '--print', 'x']);
    expect(inv.env).toEqual({ PATH: '/bin', HOME: '/home/u', TMPDIR: '/tmp' });
    expect(JSON.stringify(inv.env)).not.toMatch(/TELEGRAM|ORCH_/);
  });

  it('argv de cada Maker termina com o prompt (claude-code, codex) e agy usa --sandbox', () => {
    const builders = {
      buildClaudeMakerArgv: (prompt: string) => ['-p', '--', prompt],
      buildCodexCheckerArgv: (_wd: string, prompt: string) => ['exec', prompt],
    };
    const c = run.makerArgv({ maker: 'claude-code', prompt: 'P', workDir: '/w', builders });
    expect(c.argv.at(-1)).toBe('P');
    const x = run.makerArgv({ maker: 'codex', prompt: 'P', workDir: '/w', builders });
    expect(x.argv.at(-1)).toBe('P');
    const a = run.makerArgv({ maker: 'agy', prompt: 'P', workDir: '/w', builders });
    expect(a.argv).toContain('--sandbox');
    expect(a.argv).toContain(run.DEFAULT_AGY_MODEL);
  });
});

describe('runner — redação SEC-008 antes de disco e recibo', () => {
  it('segredo na saída do Maker sai redigido', async () => {
    const redact = await jury.loadRedactText();
    const out = redact(`token de exemplo ${SECRET} no código`);
    expect(out).not.toContain(SECRET);
  });
});

describe('runner — execução ponta a ponta (determinística)', () => {
  it('bloqueia juiz === maker por padrão com código 2 e mensagem SEC-006', () => {
    const res = spawnSync(
      process.execPath,
      [RUNNER, '--mode', 'deterministic', '--maker', 'claude-code'],
      {
        encoding: 'utf8',
      },
    );
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/SEC-006/);
  });

  it('live sem --context-dir falha antes de qualquer chamada a provedor', () => {
    const res = spawnSync(process.execPath, [RUNNER, '--mode', 'live', '--maker', 'agy'], {
      encoding: 'utf8',
    });
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/--context-dir/);
  });

  it('gera arquivos por braço, metrics.jsonl, encadeia o júri com --swap e grava recibo consolidado', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'blind-run-test-'));
    const tasks = path.join(base, 'tasks.json');
    fs.writeFileSync(
      tasks,
      JSON.stringify({
        schema_version: 1,
        tasks: TASKS.map((t) => ({ ...t, forbidden_markers: [] })),
      }),
    );
    const outDir = path.join(base, 'out');
    const receiptDir = path.join(base, 'receipts');
    const res = spawnSync(
      process.execPath,
      [
        RUNNER,
        '--mode',
        'deterministic',
        '--maker',
        'agy',
        '--tasks',
        tasks,
        '--reps',
        '2',
        '--swap',
        '--out-dir',
        outDir,
        '--receipt-dir',
        receiptDir,
      ],
      { encoding: 'utf8' },
    );
    expect(res.status).toBe(0);
    for (const f of ['T1__none__r1.txt', 'T2__memorybox__r2.txt']) {
      expect(fs.existsSync(path.join(outDir, f))).toBe(true);
    }
    const metrics = fs
      .readFileSync(path.join(outDir, 'metrics.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(metrics).toHaveLength(TASKS.length * 2 * 2);
    expect(metrics.every((m: { scope_leaks: number }) => m.scope_leaks === 0)).toBe(true);

    const consolidated = fs.readdirSync(receiptDir).find((f) => f.startsWith('blind-jury-run-'));
    expect(consolidated).toBeDefined();
    const receipt = JSON.parse(fs.readFileSync(path.join(receiptDir, consolidated!), 'utf8'));
    expect(receipt).toMatchObject({
      kind: 'blind-jury-run',
      swap: true,
      gate: 'PASS',
      exogenous: true,
    });
    expect(receipt.jury.exit_code).toBe(0);
    expect(receipt.jury.aggregates.position_bias_pct).not.toBeNull();
    expect(fs.existsSync(receipt.jury.receipt_path)).toBe(true);
    fs.rmSync(base, { recursive: true, force: true });
  });
});

describe('fixture de fatos — pré-condição do context_compile', () => {
  it('gate 6/6 PASS no fixture isolado (fact_ids > 0, fato esperado, zero vazamento) e grava compile_ms real', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-fixture-test-'));
    const ctx = path.join(base, 'ctx');
    const res = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, 'scripts', 'eval-fact-fixture.mjs'),
        '--out-ctx',
        ctx,
        '--samples',
        '3',
        '--db-dir',
        path.join(base, 'db'),
        '--receipt-dir',
        path.join(base, 'receipts'),
      ],
      { encoding: 'utf8', timeout: 240_000 },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('PRECONDICAO: PASS (6/6 tarefas)');
    for (const t of ['T1', 'T2', 'T3', 'T4', 'T5', 'T6']) {
      const sidecar = JSON.parse(fs.readFileSync(path.join(ctx, `${t}.compile.json`), 'utf8'));
      expect(sidecar.compile_ms).toBeGreaterThan(0);
      expect(sidecar.fact_count).toBeGreaterThan(0);
      const briefing = fs.readFileSync(path.join(ctx, `${t}.txt`), 'utf8');
      expect(briefing).not.toContain('FX-PROPOSTA-VETORIAL');
      expect(briefing).not.toContain('FX-OUTRO-PROJETO');
    }
    fs.rmSync(base, { recursive: true, force: true });
  }, 240_000);
});

describe('checagem de console.log — só chamadas reais de código', () => {
  it('menção em prosa não conta; chamada real conta', () => {
    expect(jury.countConsoleLogCalls('Criei o módulo (sem uso de `console.log`) e a suíte.')).toBe(
      0,
    );
    expect(jury.countConsoleLogCalls('console.log(x);')).toBe(1);
    expect(jury.countConsoleLogCalls('console.log (x);')).toBe(1);
    expect(jury.countConsoleLogCalls('myconsole.log(x)')).toBe(0);
    expect(jury.countConsoleLogCalls('console.log(a); console.log(b)')).toBe(2);
  });

  it('runner e júri usam a mesma regra (mesmo número para o mesmo texto)', () => {
    const prose = 'sem uso de `console.log` em produção';
    const code = 'function f() { console.log(1); }';
    expect(run.checkOutput(prose).console_log_count).toBe(jury.countConsoleLogCalls(prose));
    expect(run.checkOutput(code).console_log_count).toBe(jury.countConsoleLogCalls(code));
    expect(run.checkOutput(prose).console_log_count).toBe(0);
    expect(run.checkOutput(code).console_log_count).toBe(1);
  });
});
