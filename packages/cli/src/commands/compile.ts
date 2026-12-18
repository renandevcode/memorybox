import * as path from 'node:path';
import { parseArgs } from 'node:util';
import {
  DEFAULT_CONSTITUTION_DIR,
  DEFAULT_CONSTITUTION_MAX_TOKENS,
  DEFAULT_CONSTITUTION_TARGETS,
  compileConstitution,
  type ConstitutionCompileReport,
} from '@memorybox/daemon';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';

const COMPILE_HELP = `Usage: mb compile [options]

Compile .memorybox/constitution/*.md into AGENTS.md and CLAUDE.md using
idempotent versioned markers while preserving manual sections and symlinks.

Options:
  -r, --repo <dir>         Repository root directory (default: current directory)
  -s, --source <dir>       Constitution source directory (default: ${DEFAULT_CONSTITUTION_DIR})
  -t, --targets <list>     Comma-separated target files (default: ${DEFAULT_CONSTITUTION_TARGETS.join(',')})
      --max-tokens <n>     Maximum compiled token budget (default: ${DEFAULT_CONSTITUTION_MAX_TOKENS})
      --dry-run            Compute changes and print summary without writing files
      --check              Verify targets are up-to-date without writing (exits 1 on drift)
      --json               Print machine-readable JSON output
  -h, --help               Show this help message
`;

function parsePositiveInt(raw: string): number | null {
  if (!/^\d+$/.test(raw.trim())) {
    return null;
  }
  const value = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function formatHumanReport(report: ConstitutionCompileReport): string {
  const lines: string[] = [];
  const modeLabel = report.check ? 'check' : report.dryRun ? 'dry-run' : 'compile';

  lines.push(`Constitution ${modeLabel}: ${report.constitutionHash}`);
  lines.push(
    `Sources (${report.sourceFiles.length}): ${report.sourceFiles.join(', ')} | Tokens: ${report.tokenEstimate}/${report.maxTokens}`,
  );

  for (const target of report.targets) {
    const aliasNote =
      target.deduplicatedSymlinks.length > 0
        ? ` (symlink deduplicated: ${target.deduplicatedSymlinks.join(', ')})`
        : '';
    const diffNote =
      target.status === 'unchanged'
        ? ''
        : ` (+${target.linesAdded}/-${target.linesRemoved} lines${target.written ? ', written' : ''})`;
    lines.push(`  [${target.status}] ${target.relativePhysicalPath}${aliasNote}${diffNote}`);
  }

  if (report.check) {
    if (report.upToDate) {
      lines.push('Status: up-to-date');
    } else {
      lines.push(
        `Status: drift detected in ${report.driftedTargets.join(', ')} — run "mb compile" to update.`,
      );
    }
  }

  return `${lines.join('\n')}\n`;
}

export async function runCompileCommand(args: readonly string[], io: CliIo): Promise<CliExitCode> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        repo: { type: 'string', short: 'r' },
        source: { type: 'string', short: 's' },
        targets: { type: 'string', short: 't' },
        'max-tokens': { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        check: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    io.stderr(
      `Invalid arguments for "mb compile": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    io.stderr(COMPILE_HELP);
    return EXIT_USAGE;
  }

  const values = parsed.values;
  if (values['help'] === true) {
    io.stdout(COMPILE_HELP);
    return EXIT_OK;
  }

  const jsonOutput = values['json'] === true;
  const repoFlag = typeof values['repo'] === 'string' ? values['repo'] : undefined;
  const sourceFlag = typeof values['source'] === 'string' ? values['source'] : undefined;
  const targetsFlag = typeof values['targets'] === 'string' ? values['targets'] : undefined;
  const maxTokensFlag = typeof values['max-tokens'] === 'string' ? values['max-tokens'] : undefined;

  let maxTokens: number | undefined;
  if (maxTokensFlag !== undefined) {
    const parsedMax = parsePositiveInt(maxTokensFlag);
    if (parsedMax === null) {
      io.stderr(`Invalid --max-tokens value "${maxTokensFlag}": expected a positive integer\n`);
      return EXIT_USAGE;
    }
    maxTokens = parsedMax;
  }

  let targets: string[] | undefined;
  if (targetsFlag !== undefined) {
    targets = targetsFlag
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    if (targets.length === 0) {
      io.stderr('Invalid --targets value: expected at least one target file\n');
      return EXIT_USAGE;
    }
  }

  const repoPath = repoFlag !== undefined ? path.resolve(io.cwd, repoFlag) : io.cwd;
  const dryRun = values['dry-run'] === true;
  const check = values['check'] === true;

  const result = await compileConstitution({
    repoPath,
    sourceDir: sourceFlag,
    targets,
    maxTokens,
    dryRun,
    check,
  });

  if (!result.ok) {
    if (jsonOutput) {
      io.stderr(
        `${JSON.stringify({
          ok: false,
          error: {
            code: result.error.code,
            message: result.error.message,
            details: result.error.details,
          },
        })}\n`,
      );
    } else {
      io.stderr(`[${result.error.code}] ${result.error.message}\n`);
    }
    return EXIT_FAILURE;
  }

  const report = result.value;
  if (jsonOutput) {
    io.stdout(`${JSON.stringify({ ok: !check || report.upToDate, report }, null, 2)}\n`);
  } else {
    io.stdout(formatHumanReport(report));
  }

  if (check && !report.upToDate) {
    return EXIT_FAILURE;
  }

  return EXIT_OK;
}
