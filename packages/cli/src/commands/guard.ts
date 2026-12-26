import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ensureGitInfoExclude } from '@memorybox/daemon';
import { resolveDaemonPaths, shellQuotePosix } from '../setup/index.js';
import {
  applyGuardHooks,
  buildGuardHookCommand,
  GUARD_HOOK_SPECS,
  inspectGuardHooks,
  removeGuardHooks,
  type ClaudeSettingsObject,
  type GuardHookSpec,
} from '../guardrails/claude-hooks.js';
import { removeManagedBlock, AgentsBlockError } from '../guardrails/agents-md.js';
import { evaluateGitDiffGuardrails, evaluateShellCommandGuardrails } from '../guardrails/engine.js';
import { STAGE1_GUARDRAIL_RULES, validateDeclarativeGuardrailRules } from '../guardrails/rules.js';
import { fileExists, readTextOrNull, writeTextAtomic } from '../guardrails/io.js';
import { exportAgentsForRepo } from './export-agents.js';
import { runGuardHook } from '../guardrails/hook-entry.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';

export const GUARD_HELP = `Usage: mb guard <subcommand> --repo <path> [options]

Guardrails declarativos do Memory Box (Etapa 1, modo warn: nunca bloqueia).

Subcommands:
  init       Instala hooks do Claude Code em .claude/settings.local.json e (opcional) AGENTS.md
  uninstall  Remove apenas os hooks e o bloco gerenciado instalados pelo Memory Box
  doctor     Verifica daemon, hooks, escopo, latência local e as 5 regras declarativas
  hook       Entrada interna dos hooks (session-start | pre-tool-use | stop); fail-open

Options:
  -r, --repo <dir>     Repositório alvo (obrigatório para init/uninstall/doctor)
      --no-agents-md   (init) não gera o bloco em AGENTS.md
      --base-dir <dir> Diretório base do Memory Box (default: ~/.memorybox)
  -h, --help           Mostra esta ajuda
`;

const SETTINGS_REL = path.join('.claude', 'settings.local.json');
const STATE_REL = path.join('.claude', 'memorybox-guard.state.json');
const BACKUP_REL = path.join('.claude', 'settings.local.json.memorybox-guard.bak');
const EXCLUDE_ENTRIES = [SETTINGS_REL, STATE_REL, BACKUP_REL];
const LATENCY_BUDGET_MS = 20;

interface GuardState {
  readonly schema_version: 1;
  readonly settings_created: boolean;
  readonly agents_created: boolean;
}

function isExecutor(io: CliIo): boolean {
  return io.env['MEMORYBOX_ROLE'] === 'executor';
}

/** Lightweight hook entry (dist/guard-hook.js); hooks never load the full CLI. */
function cliBinPath(): string {
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    'dist',
    'guard-hook.js',
  );
}

async function resolveRepo(io: CliIo, flag: string | undefined): Promise<string | null> {
  if (flag === undefined) {
    return null;
  }
  const repoPath = path.resolve(io.cwd, flag);
  try {
    const stat = await fs.stat(repoPath);
    return stat.isDirectory() ? await fs.realpath(repoPath) : null;
  } catch {
    return null;
  }
}

function parseSettingsText(text: string | null): ClaudeSettingsObject {
  if (text === null || text.trim().length === 0) {
    return {};
  }
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('settings.local.json não é um objeto JSON');
  }
  return parsed as ClaudeSettingsObject;
}

async function readState(repoPath: string): Promise<GuardState> {
  const text = await readTextOrNull(path.join(repoPath, STATE_REL));
  if (text === null) {
    return { schema_version: 1, settings_created: false, agents_created: false };
  }
  try {
    const parsed = JSON.parse(text) as Partial<GuardState>;
    return {
      schema_version: 1,
      settings_created: parsed.settings_created === true,
      agents_created: parsed.agents_created === true,
    };
  } catch {
    return { schema_version: 1, settings_created: false, agents_created: false };
  }
}

async function writeState(repoPath: string, state: GuardState): Promise<void> {
  await writeTextAtomic(
    path.join(repoPath, STATE_REL),
    `${JSON.stringify(state, null, 2)}\n`,
    0o600,
  );
}

// ---------------------------------------------------------------- init

async function runInit(repoPath: string, io: CliIo, withAgents: boolean): Promise<CliExitCode> {
  const settingsPath = path.join(repoPath, SETTINGS_REL);
  const settingsText = await readTextOrNull(settingsPath);
  let settings: ClaudeSettingsObject;
  try {
    settings = parseSettingsText(settingsText);
  } catch (error) {
    io.stderr(`[guard init] ${settingsPath} inválido; nada foi alterado: ${String(error)}\n`);
    return EXIT_FAILURE;
  }

  const nodeBin = process.execPath;
  const cliBin = cliBinPath();
  const commands = Object.fromEntries(
    GUARD_HOOK_SPECS.map((spec) => [
      spec.subcommand,
      buildGuardHookCommand({
        nodeBin,
        cliBin,
        repoPath,
        subcommand: spec.subcommand,
        shellQuote: shellQuotePosix,
      }),
    ]),
  ) as Record<GuardHookSpec['subcommand'], string>;

  const next = applyGuardHooks(settings, commands);
  const state = await readState(repoPath);
  if (settingsText !== null && !(await fileExists(path.join(repoPath, BACKUP_REL)))) {
    await writeTextAtomic(path.join(repoPath, BACKUP_REL), settingsText, 0o600);
  }
  await writeTextAtomic(settingsPath, `${JSON.stringify(next, null, 2)}\n`, 0o600);

  let agentsCreated = state.agents_created;
  let agentsLine = 'AGENTS.md: não gerado (--no-agents-md)';
  if (withAgents) {
    const agentsPath = path.join(repoPath, 'AGENTS.md');
    const existedBefore = await fileExists(agentsPath);
    const result = await exportAgentsForRepo(repoPath);
    if (!existedBefore && result.action === 'created') {
      agentsCreated = true;
    }
    agentsLine = `AGENTS.md: ${result.action}`;
  }

  const nextState: GuardState = {
    schema_version: 1,
    settings_created: state.settings_created || settingsText === null,
    agents_created: agentsCreated,
  };

  await ensureGitInfoExclude(repoPath, { entries: EXCLUDE_ENTRIES });
  await writeState(repoPath, nextState);

  io.stdout(
    `Guardrails instalados em ${settingsPath} (${GUARD_HOOK_SPECS.length} entradas, modo warn).\n${agentsLine}\nReversão: mb guard uninstall --repo ${repoPath}\n`,
  );
  return EXIT_OK;
}

// ---------------------------------------------------------------- uninstall

async function runUninstall(repoPath: string, io: CliIo): Promise<CliExitCode> {
  const settingsPath = path.join(repoPath, SETTINGS_REL);
  const state = await readState(repoPath);
  const settingsText = await readTextOrNull(settingsPath);
  let removedHooks = 0;

  if (settingsText !== null) {
    let settings: ClaudeSettingsObject;
    try {
      settings = parseSettingsText(settingsText);
    } catch (error) {
      io.stderr(
        `[guard uninstall] ${settingsPath} inválido; nada foi alterado: ${String(error)}\n`,
      );
      return EXIT_FAILURE;
    }
    const removal = removeGuardHooks(settings);
    removedHooks = removal.removed;
    const isEmpty = Object.keys(removal.settings).length === 0;
    if (isEmpty && state.settings_created) {
      await fs.rm(settingsPath, { force: true });
    } else if (removal.removed > 0) {
      await writeTextAtomic(settingsPath, `${JSON.stringify(removal.settings, null, 2)}\n`, 0o600);
    }
  }

  const agentsPath = path.join(repoPath, 'AGENTS.md');
  let agentsResult = 'AGENTS.md: sem bloco gerenciado';
  const agentsText = await readTextOrNull(agentsPath);
  if (agentsText !== null) {
    try {
      const removal = removeManagedBlock(agentsText);
      if (removal.removed) {
        if (removal.text.trim().length === 0 && state.agents_created) {
          await fs.rm(agentsPath, { force: true });
          agentsResult = 'AGENTS.md: removido (criado pelo Memory Box)';
        } else {
          await writeTextAtomic(agentsPath, removal.text, 0o644);
          agentsResult = 'AGENTS.md: bloco gerenciado removido';
        }
      }
    } catch (error) {
      if (error instanceof AgentsBlockError) {
        io.stderr(`[guard uninstall] AGENTS.md: ${error.message} Nada removido.\n`);
        return EXIT_FAILURE;
      }
      throw error;
    }
  }

  await fs.rm(path.join(repoPath, BACKUP_REL), { force: true });
  await fs.rm(path.join(repoPath, STATE_REL), { force: true });
  // Only removes .claude/ when it is empty; never deletes user files.
  await fs.rmdir(path.join(repoPath, '.claude')).catch(() => undefined);

  io.stdout(`Hooks Memory Box removidos: ${removedHooks}. ${agentsResult}.\n`);
  return EXIT_OK;
}

// ---------------------------------------------------------------- doctor

interface DoctorLine {
  readonly check: string;
  readonly status: 'ok' | 'warn' | 'fail';
  readonly detail: string;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)] ?? 0;
}

async function runDoctor(repoPath: string, io: CliIo, baseDirFlag?: string): Promise<CliExitCode> {
  const lines: DoctorLine[] = [];
  const settingsPath = path.join(repoPath, SETTINGS_REL);

  // daemon socket
  const daemonPaths = resolveDaemonPaths(io, { baseDirFlag });
  try {
    const stat = await fs.stat(daemonPaths.socketPath);
    const mode = stat.mode & 0o777;
    lines.push({
      check: 'daemon_socket',
      status: mode === 0o600 ? 'ok' : 'warn',
      detail: `${daemonPaths.socketPath} (modo ${mode.toString(8)})`,
    });
  } catch {
    lines.push({
      check: 'daemon_socket',
      status: 'warn',
      detail: 'daemon offline: hooks seguem fail-open (não dependem do daemon)',
    });
  }

  // hooks
  let settingsObj: ClaudeSettingsObject | null = null;
  try {
    settingsObj = parseSettingsText(await readTextOrNull(settingsPath));
  } catch (error) {
    lines.push({ check: 'hooks', status: 'fail', detail: `settings inválido: ${String(error)}` });
  }
  if (settingsObj !== null) {
    const inspection = inspectGuardHooks(settingsObj);
    lines.push({
      check: 'hooks',
      status: inspection.missing.length === 0 ? 'ok' : 'fail',
      detail:
        inspection.missing.length === 0
          ? `${inspection.installed.length} entradas instaladas`
          : `ausentes: ${inspection.missing.join(', ')} (rode mb guard init)`,
    });
  }
  const binExists = await fileExists(cliBinPath());
  lines.push({
    check: 'hook_executables',
    status: binExists ? 'ok' : 'fail',
    detail: `node ${process.execPath}; cli ${cliBinPath()}${binExists ? '' : ' (não encontrado: rode pnpm build)'}`,
  });

  // escopo
  const scopeOk = await fileExists(path.join(repoPath, '.git'));
  lines.push({
    check: 'scope',
    status: scopeOk ? 'ok' : 'warn',
    detail: `${repoPath}${scopeOk ? ' (git)' : ' (sem .git: diff do Stop não será avaliado)'}`,
  });

  // latência local (in-process; não inclui startup do processo do hook)
  const sampleCommand = 'PYTHONDONTWRITEBYTECODE=1 python3 -m pytest -q';
  const sampleDiff = [
    'diff --git a/packages/orch-mcp/src/server.ts b/packages/orch-mcp/src/server.ts',
    '--- a/packages/orch-mcp/src/server.ts',
    '+++ b/packages/orch-mcp/src/server.ts',
    '@@ -1,1 +1,2 @@',
    ' const x = 1;',
    '+return result({ ...report });',
  ].join('\n');
  const samples: number[] = [];
  for (let i = 0; i < 50; i += 1) {
    const t0 = performance.now();
    evaluateShellCommandGuardrails({ command: sampleCommand, hasPackageJson: false });
    evaluateGitDiffGuardrails({ diffText: sampleDiff });
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  const p95 = percentile(samples, 95);
  lines.push({
    check: 'latency_local',
    status: p95 < LATENCY_BUDGET_MS ? 'ok' : 'warn',
    detail: `p50=${percentile(samples, 50).toFixed(2)}ms p95=${p95.toFixed(2)}ms (meta < ${LATENCY_BUDGET_MS}ms)`,
  });

  // regras
  const validation = validateDeclarativeGuardrailRules(STAGE1_GUARDRAIL_RULES);
  const regexOk = STAGE1_GUARDRAIL_RULES.every((rule) =>
    [
      ...(rule.forbidden_paths ?? []),
      ...(rule.command_patterns ?? []),
      ...(rule.command_allow_patterns ?? []),
      ...(rule.diff_added_patterns ?? []),
      ...(rule.diff_line_allow_patterns ?? []),
      ...(rule.diff_file_allow_patterns ?? []),
    ].every((spec) => {
      try {
        new RegExp(spec.regex, spec.flags ?? '');
        return true;
      } catch {
        return false;
      }
    }),
  );
  lines.push({
    check: 'declarative_rules',
    status: validation.ok && regexOk && STAGE1_GUARDRAIL_RULES.length === 5 ? 'ok' : 'fail',
    detail: `${STAGE1_GUARDRAIL_RULES.length}/5 regras válidas (schema ${validation.ok ? 'ok' : 'inválido'}, regex ${regexOk ? 'ok' : 'inválida'})`,
  });

  const failed = lines.some((line) => line.status === 'fail');
  io.stdout(
    lines.map((line) => `[${line.status.toUpperCase()}] ${line.check}: ${line.detail}`).join('\n') +
      '\n',
  );
  return failed ? EXIT_FAILURE : EXIT_OK;
}

// ---------------------------------------------------------------- dispatch

export async function runGuardCommand(argv: readonly string[], io: CliIo): Promise<CliExitCode> {
  const [sub, ...rest] = argv;
  if (sub === undefined || sub === '-h' || sub === '--help') {
    io.stdout(GUARD_HELP);
    return EXIT_OK;
  }

  if (sub === 'hook') {
    if (isExecutor(io)) {
      return EXIT_OK; // SEC-001: executors never run local hooks.
    }
    return runGuardHook(rest[0], rest.slice(1), io);
  }

  if (isExecutor(io)) {
    io.stderr('[mb guard] recusado: MEMORYBOX_ROLE=executor.\n');
    return EXIT_FAILURE;
  }

  let values: { repo?: string; 'no-agents-md'?: boolean; 'base-dir'?: string; help?: boolean };
  try {
    ({ values } = parseArgs({
      args: [...rest],
      options: {
        repo: { type: 'string', short: 'r' },
        'no-agents-md': { type: 'boolean' },
        'base-dir': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n${GUARD_HELP}`);
    return EXIT_USAGE;
  }
  if (values.help === true) {
    io.stdout(GUARD_HELP);
    return EXIT_OK;
  }

  if (!['init', 'uninstall', 'doctor'].includes(sub)) {
    io.stderr(`Subcomando desconhecido: "${sub}"\n${GUARD_HELP}`);
    return EXIT_USAGE;
  }

  const repoPath = await resolveRepo(io, values.repo);
  if (repoPath === null) {
    io.stderr(`--repo <path> obrigatório e deve ser um diretório existente.\n${GUARD_HELP}`);
    return EXIT_USAGE;
  }

  if (sub === 'init') {
    return runInit(repoPath, io, values['no-agents-md'] !== true);
  }
  if (sub === 'uninstall') {
    return runUninstall(repoPath, io);
  }
  return runDoctor(repoPath, io, values['base-dir']);
}
