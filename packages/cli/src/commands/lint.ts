import * as path from 'node:path';
import { parseArgs } from 'node:util';
import {
  EpistemicTypeSchema,
  SearchScopeSchema,
  type EpistemicType,
  type LintFinding,
  type LintRepoOutput,
  type Scope,
  type SearchScope,
} from '@memorybox/core';
import { deriveRepoId, lintRepositoryMemory } from '@memorybox/daemon';
import { LocalStorage } from '@memorybox/storage-local';
import { resolveDaemonPaths } from '../setup/index.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';
import { callDaemonLintRepo, isDaemonSocketActive, resolveCliToken } from '../uds-client.js';

const LINT_HELP = `Usage: mb lint [options]

Read-only commit-verified context lint. Flags active gotchas/decisions whose
related_paths changed (modified, deleted, or renamed) in Git since commit_sha,
active items with expired valid_to, and unsafe/traversal related_paths.
Delegates via UDS when the local Daemon is running (Invariant 1).

Options:
      --repo <dir>               Target repository directory (default: current directory)
      --project <id>             Explicit project_id override (default: derived from --repo)
      --scope <scope>            Scope filter: personal | project | org | all (default: all)
      --types <csv>              Epistemic types for lint (default commit check: gotcha,decision)
      --all-types                Check commit drift across all epistemic types
      --include-global-personal  Include personal items with project_id=null
      --include-working-tree     Include uncommitted working-tree changes in Git diff
      --strict                   Treat warnings (e.g. unknown_commit_sha, not_a_git_repo) as exit 1
      --base-dir <dir>           Memory Box base directory (default: ~/.memorybox)
      --vault <dir>              Personal vault directory override (offline mode unless --socket set)
      --db <file>                SQLite database file override (offline mode unless --socket set)
      --socket <path>            Daemon Unix Domain Socket path
      --token-file <file>        CLI auth token file (0600) for delegating to running Daemon
      --json                     Print machine-readable JSON output
  -h, --help                     Show this help message
`;

const OFFLINE_ALL_SCOPES: readonly Scope[] = ['personal', 'project', 'org'];

function emitError(io: CliIo, jsonOutput: boolean, code: string, message: string): CliExitCode {
  if (jsonOutput) {
    io.stderr(`${JSON.stringify({ ok: false, error: { code, message } })}\n`);
  } else {
    io.stderr(`[${code}] ${message}\n`);
  }
  return EXIT_FAILURE;
}

function formatFindingBadge(finding: LintFinding): string {
  switch (finding.code) {
    case 'stale_related_paths':
      return 'STALE';
    case 'expired_valid_to':
      return 'EXPIRED';
    case 'invalid_related_path':
      return 'INVALID_PATH';
    case 'unknown_commit_sha':
      return 'WARN:UNKNOWN_COMMIT';
    case 'not_a_git_repo':
      return 'WARN:NO_GIT';
    case 'unborn_head':
      return 'WARN:UNBORN_HEAD';
  }
}

function formatHumanLintReport(
  mode: 'daemon-uds' | 'offline',
  report: LintRepoOutput,
  strict: boolean,
): string {
  const headLabel = report.head_sha !== null ? report.head_sha.slice(0, 7) : 'none';
  const lines: string[] = [
    `Memory lint (${mode}): repo=${report.repo_id} | head=${headLabel} | checked=${report.checked_items_count} active item(s)`,
    `  summary: ${report.error_count} error(s) (stale=${report.stale_count}, expired=${report.expired_count}, invalid_path=${report.invalid_path_count}), ${report.warning_count} warning(s)${strict ? ' [strict]' : ''}`,
  ];

  if (report.findings.length === 0) {
    lines.push('  status: OK — all checked active memory items are up to date.');
    return `${lines.join('\n')}\n`;
  }

  for (const finding of report.findings) {
    const badge = formatFindingBadge(finding);
    if (finding.item_id !== null) {
      const typeLabel = finding.epistemic_type ?? 'unknown';
      const scopeLabel = finding.scope ?? 'unknown';
      lines.push(`  [${badge}] ${finding.item_id} (${scopeLabel}/${typeLabel})`);
      if (finding.title !== undefined) {
        lines.push(`    title: ${finding.title}`);
      }
      if (finding.commit_sha !== undefined && finding.commit_sha !== null) {
        lines.push(`    commit_sha: ${finding.commit_sha}`);
      }
      if (finding.valid_to !== undefined && finding.valid_to !== null) {
        lines.push(`    valid_to: ${finding.valid_to}`);
      }
      if (finding.affected_paths.length > 0) {
        lines.push(`    changed_paths: ${finding.affected_paths.join(', ')}`);
      }
      if (finding.invalid_paths.length > 0) {
        lines.push(`    invalid_paths: ${finding.invalid_paths.join(', ')}`);
      }
      lines.push(`    reason: ${finding.message}`);
    } else {
      lines.push(`  [${badge}] ${finding.message}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

function resolveExitCode(report: LintRepoOutput, strict: boolean): CliExitCode {
  if (report.error_count > 0) {
    return EXIT_FAILURE;
  }
  if (strict && report.warning_count > 0) {
    return EXIT_FAILURE;
  }
  return EXIT_OK;
}

export async function runLintCommand(args: readonly string[], io: CliIo): Promise<CliExitCode> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        repo: { type: 'string' },
        project: { type: 'string' },
        scope: { type: 'string' },
        types: { type: 'string' },
        'all-types': { type: 'boolean', default: false },
        'include-global-personal': { type: 'boolean', default: false },
        'include-working-tree': { type: 'boolean', default: false },
        strict: { type: 'boolean', default: false },
        'base-dir': { type: 'string' },
        vault: { type: 'string' },
        db: { type: 'string' },
        socket: { type: 'string' },
        'token-file': { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    io.stderr(
      `Invalid arguments for "mb lint": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    io.stderr(LINT_HELP);
    return EXIT_USAGE;
  }

  const values = parsed.values;
  if (values['help'] === true) {
    io.stdout(LINT_HELP);
    return EXIT_OK;
  }

  const jsonOutput = values['json'] === true;
  const strict = values['strict'] === true;
  const allTypes = values['all-types'] === true;
  const includeGlobalPersonal = values['include-global-personal'] === true;
  const includeWorkingTree = values['include-working-tree'] === true;

  let scopeFilter: SearchScope | undefined;
  if (typeof values['scope'] === 'string') {
    const parsedScope = SearchScopeSchema.safeParse(values['scope'].trim());
    if (!parsedScope.success) {
      io.stderr(
        `Invalid --scope value "${values['scope']}": expected "personal", "project", "org", or "all"\n`,
      );
      return EXIT_USAGE;
    }
    scopeFilter = parsedScope.data;
  }

  let epistemicTypes: EpistemicType[] | undefined;
  if (typeof values['types'] === 'string') {
    const rawParts = values['types']
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (rawParts.length === 0) {
      io.stderr('Invalid --types value: expected a comma-separated list of epistemic types.\n');
      return EXIT_USAGE;
    }
    const validatedTypes: EpistemicType[] = [];
    for (const part of rawParts) {
      const parsedType = EpistemicTypeSchema.safeParse(part);
      if (!parsedType.success) {
        io.stderr(
          `Invalid epistemic type "${part}" in --types: expected observation, proposal, decision, constraint, or gotcha.\n`,
        );
        return EXIT_USAGE;
      }
      if (!validatedTypes.includes(parsedType.data)) {
        validatedTypes.push(parsedType.data);
      }
    }
    epistemicTypes = validatedTypes;
  }

  const repoFlag = typeof values['repo'] === 'string' ? values['repo'] : undefined;
  const projectFlag = typeof values['project'] === 'string' ? values['project'].trim() : undefined;
  const repoPath = path.resolve(io.cwd, repoFlag ?? '.');
  const projectId =
    projectFlag !== undefined && projectFlag.length > 0 ? projectFlag : deriveRepoId(repoPath);

  const baseDirFlag = typeof values['base-dir'] === 'string' ? values['base-dir'] : undefined;
  const vaultFlag = typeof values['vault'] === 'string' ? values['vault'] : undefined;
  const dbFlag = typeof values['db'] === 'string' ? values['db'] : undefined;
  const socketFlag = typeof values['socket'] === 'string' ? values['socket'] : undefined;
  const tokenFileFlag = typeof values['token-file'] === 'string' ? values['token-file'] : undefined;

  const defaults = resolveDaemonPaths(io, { baseDirFlag });
  const vaultDir = vaultFlag !== undefined ? path.resolve(io.cwd, vaultFlag) : defaults.vaultDir;
  const dbPath = dbFlag !== undefined ? path.resolve(io.cwd, dbFlag) : defaults.dbPath;
  const socketPath =
    socketFlag !== undefined ? path.resolve(io.cwd, socketFlag) : defaults.socketPath;

  const hasExplicitVaultOrDb = vaultFlag !== undefined || dbFlag !== undefined;
  const shouldProbeDaemon = socketFlag !== undefined || !hasExplicitVaultOrDb;

  if (shouldProbeDaemon && (await isDaemonSocketActive(socketPath))) {
    // Invariant 1: Never open SQLite directly while the Daemon owns the writer lock.
    const defaultTokenFile = path.join(path.dirname(socketPath), 'cli.token');
    const tokenResult = await resolveCliToken({
      explicitTokenFile: tokenFileFlag,
      defaultTokenFile,
      cwd: io.cwd,
      env: io.env,
    });
    if (!tokenResult.ok) {
      const message = `Daemon is running at "${socketPath}" (Invariant 1 forbids opening SQLite directly). Provide a valid CLI token via --token-file / MEMORYBOX_TOKEN_FILE or stop the daemon first. (${tokenResult.error.message})`;
      return emitError(io, jsonOutput, tokenResult.error.code, message);
    }

    const remote = await callDaemonLintRepo(socketPath, tokenResult.value, {
      repo_path: repoPath,
      project_id: projectId,
      ...(scopeFilter !== undefined ? { scope: scopeFilter } : {}),
      ...(epistemicTypes !== undefined ? { epistemic_types: epistemicTypes } : {}),
      ...(allTypes ? { all_types: true } : {}),
      ...(includeGlobalPersonal ? { include_global_personal: true } : {}),
      ...(includeWorkingTree ? { include_working_tree: true } : {}),
    });
    if (!remote.ok) {
      return emitError(
        io,
        jsonOutput,
        remote.error.remoteCode ?? remote.error.code,
        remote.error.message,
      );
    }

    const exitCode = resolveExitCode(remote.value, strict);
    if (jsonOutput) {
      io.stdout(
        `${JSON.stringify({ ok: exitCode === EXIT_OK, mode: 'daemon-uds', strict, report: remote.value }, null, 2)}\n`,
      );
    } else {
      io.stdout(formatHumanLintReport('daemon-uds', remote.value, strict));
    }
    return exitCode;
  }

  // Offline mode: Daemon is not running on target socket.
  const opened = LocalStorage.open({ vaultDir, dbPath });
  if (!opened.ok) {
    return emitError(io, jsonOutput, opened.error.code, opened.error.message);
  }

  try {
    const scopes: readonly Scope[] =
      scopeFilter === undefined || scopeFilter === 'all' ? OFFLINE_ALL_SCOPES : [scopeFilter];

    const lintResult = await lintRepositoryMemory({
      storage: opened.value,
      repoPath,
      projectId,
      scopes,
      tenantId: null,
      epistemicTypes,
      allTypes,
      includeGlobalPersonal,
      includeWorkingTree,
    });
    if (!lintResult.ok) {
      return emitError(io, jsonOutput, lintResult.error.code, lintResult.error.message);
    }

    const exitCode = resolveExitCode(lintResult.value, strict);
    if (jsonOutput) {
      io.stdout(
        `${JSON.stringify({ ok: exitCode === EXIT_OK, mode: 'offline', strict, report: lintResult.value }, null, 2)}\n`,
      );
    } else {
      io.stdout(formatHumanLintReport('offline', lintResult.value, strict));
    }
    return exitCode;
  } finally {
    opened.value.close();
  }
}
