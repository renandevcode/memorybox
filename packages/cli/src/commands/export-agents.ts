import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { buildGuardBriefingBody } from '../guardrails/hook-runtime.js';
import { upsertManagedBlock, type AgentsUpsertAction } from '../guardrails/agents-md.js';
import { readTextOrNull, writeTextAtomic } from '../guardrails/io.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';

export const EXPORT_AGENTS_HELP = `Usage: mb export-agents --repo <path> [options]

Compila o briefing do projeto (constituição + guardrails) num bloco delimitado de
AGENTS.md: <!-- memorybox:start --> ... <!-- memorybox:end -->.
Idempotente; o conteúdo manual fora dos marcadores é preservado. Nunca executa git add.

Options:
  -r, --repo <dir>   Repositório alvo (obrigatório)
      --dry-run      Mostra a ação sem gravar
  -h, --help         Mostra esta ajuda
`;

export interface ExportAgentsResult {
  readonly path: string;
  readonly action: AgentsUpsertAction;
}

/** Shared by `mb export-agents` and `mb guard init`. Writes AGENTS.md atomically. */
export async function exportAgentsForRepo(
  repoPath: string,
  options: { readonly dryRun?: boolean } = {},
): Promise<ExportAgentsResult> {
  const agentsPath = path.join(repoPath, 'AGENTS.md');
  const existing = await readTextOrNull(agentsPath);
  const body = buildGuardBriefingBody(repoPath);
  const { text, action } = upsertManagedBlock(existing, body);
  if (action !== 'unchanged' && options.dryRun !== true) {
    await writeTextAtomic(agentsPath, text, 0o644);
  }
  return { path: agentsPath, action };
}

export async function runExportAgentsCommand(
  argv: readonly string[],
  io: CliIo,
): Promise<CliExitCode> {
  let values: { repo?: string; 'dry-run'?: boolean; help?: boolean };
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        repo: { type: 'string', short: 'r' },
        'dry-run': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n${EXPORT_AGENTS_HELP}`);
    return EXIT_USAGE;
  }
  if (values.help === true) {
    io.stdout(EXPORT_AGENTS_HELP);
    return EXIT_OK;
  }
  if (values.repo === undefined) {
    io.stderr(`--repo é obrigatório.\n${EXPORT_AGENTS_HELP}`);
    return EXIT_USAGE;
  }
  const repoPath = path.resolve(io.cwd, values.repo);
  try {
    const stat = await fs.stat(repoPath);
    if (!stat.isDirectory()) {
      io.stderr(`Caminho não é diretório: "${repoPath}"\n`);
      return EXIT_FAILURE;
    }
    const result = await exportAgentsForRepo(repoPath, { dryRun: values['dry-run'] === true });
    io.stdout(
      `AGENTS.md (${result.path}): ${result.action}${values['dry-run'] === true ? ' [dry-run]' : ''}\n`,
    );
    return EXIT_OK;
  } catch (error) {
    io.stderr(`[export-agents] ${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT_FAILURE;
  }
}
