import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  DEFAULT_GATE_CATALOG,
  normalizeRepoRelativePath,
  type GateCatalog,
} from '@memorybox/orch-core';
import { redactText } from '@memorybox/redaction';
import {
  ensureDisposableWorktree,
  removeDisposableWorktree,
  resolveWorktreesRoot,
  runGit,
} from './git-worktree.js';
import { resolveGateCatalogAtCommit } from './repo-stack.js';
import {
  buildExecutorSandboxCommand,
  probeBwrapAvailability,
  type BwrapProbeResult,
} from './sandbox.js';
import type { ProcessSupervisor } from './supervisor.js';

export type CounterexampleStatus = 'confirmed' | 'unconfirmed' | 'skipped_unsafe';

export interface CounterexampleExecutionResult {
  readonly command: string;
  readonly status: CounterexampleStatus;
  readonly exitCode: number | null;
  readonly outputRedacted: string;
}

export interface RunCounterexampleInput {
  readonly commandOrTest: string;
  readonly repoPath: string;
  readonly makerWorktreePath: string;
  readonly orchestratorHome: string;
  readonly runId: string;
  readonly baseSha: string;
  readonly artifactDir: string;
  readonly emptyRoDir: string;
  readonly supervisor: ProcessSupervisor;
  readonly catalog?: GateCatalog;
  readonly timeoutMs?: number;
  readonly bwrapBinary?: string;
  readonly probeBwrap?: (bwrapBinary?: string) => BwrapProbeResult;
  /** Test-only override to run inside ProcessSupervisor without bwrap when validating non-bwrap environments. */
  readonly allowUnsandboxedForTest?: boolean;
}

export interface CounterexampleExecutor {
  execute(input: RunCounterexampleInput): Promise<CounterexampleExecutionResult>;
}

const SHELL_METACHAR_REGEX = /[;&|`$<>\\()\n\r{}*?[\]~'"]/;

export type ParsedCounterexampleCommand =
  | {
      readonly safe: true;
      readonly kind: 'gate' | 'vitest' | 'node_test';
      readonly executable: string;
      readonly argv: readonly string[];
      readonly timeoutMs: number;
    }
  | {
      readonly safe: false;
      readonly reason: string;
    };

/**
 * SEC-005 command validator for Checker-proposed counterexamples:
 * Permits ONLY:
 * 1. A registered command `gate_id` from `GateCatalog` (e.g. `test`, `typecheck`, `lint`)
 * 2. Allowlisted test runner invocations targeting a safe repo-relative path:
 *    - `vitest run <safe-path>` / `pnpm vitest run <safe-path>`
 *    - `node --test <safe-path>`
 * Rejects any shell metacharacters or arbitrary shell commands (`skipped_unsafe`).
 */
export function parseSafeCounterexampleCommand(
  rawCommand: string,
  catalog: GateCatalog = DEFAULT_GATE_CATALOG,
): ParsedCounterexampleCommand {
  const trimmed = rawCommand.trim();
  if (trimmed.length === 0) {
    return { safe: false, reason: 'Empty counterexample command rejected (SEC-005)' };
  }
  if (SHELL_METACHAR_REGEX.test(trimmed)) {
    return {
      safe: false,
      reason: `Counterexample command contains forbidden shell metacharacters (SEC-005): "${trimmed.slice(0, 120)}"`,
    };
  }

  const tokens = trimmed.split(/\s+/);

  // 1. Named GateCatalog ID (single token)
  if (tokens.length === 1) {
    const gateId = tokens[0]!;
    const def = catalog[gateId];
    if (def !== undefined && def.kind === 'command') {
      const built = def.buildCommand();
      return {
        safe: true,
        kind: 'gate',
        executable: built.executable,
        argv: built.argv,
        timeoutMs: def.defaultTimeoutMs,
      };
    }
    return {
      safe: false,
      reason: `Counterexample "${gateId}" is not a registered executable GateCatalog command (SEC-005)`,
    };
  }

  // 2. Allowlisted vitest run <safe-path> (or pnpm vitest run <safe-path>)
  let vitestPath: string | null = null;
  if (tokens.length === 3 && tokens[0] === 'vitest' && tokens[1] === 'run') {
    vitestPath = tokens[2]!;
  } else if (
    tokens.length === 4 &&
    tokens[0] === 'pnpm' &&
    tokens[1] === 'vitest' &&
    tokens[2] === 'run'
  ) {
    vitestPath = tokens[3]!;
  } else if (
    tokens.length === 5 &&
    tokens[0] === 'pnpm' &&
    tokens[1] === 'exec' &&
    tokens[2] === 'vitest' &&
    tokens[3] === 'run'
  ) {
    vitestPath = tokens[4]!;
  }

  if (vitestPath !== null) {
    const norm = normalizeRepoRelativePath(vitestPath);
    if (norm === null) {
      return {
        safe: false,
        reason: `Unsafe vitest target path "${vitestPath}" rejected (SEC-005)`,
      };
    }
    return {
      safe: true,
      kind: 'vitest',
      executable: 'pnpm',
      argv: ['exec', 'vitest', 'run', norm],
      timeoutMs: 120_000,
    };
  }

  // 3. Allowlisted node --test <safe-path>
  if (tokens.length === 3 && tokens[0] === 'node' && tokens[1] === '--test') {
    const norm = normalizeRepoRelativePath(tokens[2]!);
    if (norm === null) {
      return {
        safe: false,
        reason: `Unsafe node --test target path "${tokens[2]!}" rejected (SEC-005)`,
      };
    }
    return {
      safe: true,
      kind: 'node_test',
      executable: process.execPath,
      argv: ['--test', norm],
      timeoutMs: 60_000,
    };
  }

  return {
    safe: false,
    reason: `Arbitrary counterexample command rejected by SEC-005 (only GateCatalog IDs, "vitest run <path>", or "node --test <path>" are permitted)`,
  };
}

async function copyMakerChangesToCounterexampleWorktree(input: {
  readonly makerWorktreePath: string;
  readonly counterexampleWorktreePath: string;
  readonly baseSha: string;
}): Promise<void> {
  // Apply tracked diff (staged + unstaged vs baseSha)
  const diffRes = await runGit(input.makerWorktreePath, ['diff', '--binary', input.baseSha]);
  if (diffRes.stdout.length > 0) {
    const patchPath = path.join(input.counterexampleWorktreePath, '.orch-counterexample.patch');
    await fs.writeFile(patchPath, diffRes.stdout, 'utf8');
    try {
      await runGit(input.counterexampleWorktreePath, ['apply', '--whitespace=nowarn', patchPath]);
    } finally {
      await fs.rm(patchPath, { force: true });
    }
  }

  // Copy untracked files
  const untrackedRes = await runGit(input.makerWorktreePath, [
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
  ]);
  const untracked = untrackedRes.stdout.split('\0').filter((p) => p.length > 0);
  for (const rel of untracked) {
    const norm = normalizeRepoRelativePath(rel);
    if (norm === null) continue;
    const src = path.join(input.makerWorktreePath, norm);
    const dst = path.join(input.counterexampleWorktreePath, norm);
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.copyFile(src, dst);
  }
}

/**
 * Runs a Checker-proposed counterexample in a separate disposable worktree inside `bwrap`
 * (`SEC-001`, `SEC-004`, `SEC-005`), confirming whether the counterexample actually fails
 * against the candidate diff without ever mutating the Maker's worktree or the user's repo.
 */
export async function runCounterexampleInDisposableWorktree(
  input: RunCounterexampleInput,
): Promise<CounterexampleExecutionResult> {
  const catalog =
    input.catalog ??
    resolveGateCatalogAtCommit(input.repoPath, input.baseSha, { mode: 'runtime' }).catalog;
  const parsed = parseSafeCounterexampleCommand(input.commandOrTest, catalog);
  if (!parsed.safe) {
    return {
      command: input.commandOrTest,
      status: 'skipped_unsafe',
      exitCode: null,
      outputRedacted: redactText(parsed.reason).redacted,
    };
  }

  const probeFn = input.probeBwrap ?? probeBwrapAvailability;
  const bwrapBinary = input.bwrapBinary ?? 'bwrap';
  const probe = probeFn(bwrapBinary);
  if (!probe.available && input.allowUnsandboxedForTest !== true) {
    return {
      command: input.commandOrTest,
      status: 'skipped_unsafe',
      exitCode: null,
      outputRedacted: redactText(
        `Counterexample sandbox (bwrap) unavailable (fail-closed SEC-001): ${probe.reason ?? 'unavailable'}`,
      ).redacted,
    };
  }

  const counterexampleWorktree = path.join(
    resolveWorktreesRoot(input.orchestratorHome),
    `${input.runId}-counterexample`,
  );

  await ensureDisposableWorktree({
    repoPath: input.repoPath,
    worktreePath: counterexampleWorktree,
    baseSha: input.baseSha,
  });

  try {
    await copyMakerChangesToCounterexampleWorktree({
      makerWorktreePath: input.makerWorktreePath,
      counterexampleWorktreePath: counterexampleWorktree,
      baseSha: input.baseSha,
    });

    const timeoutMs = input.timeoutMs ?? parsed.timeoutMs;
    const execSpec = probe.available
      ? buildExecutorSandboxCommand({
          worktreeDir: counterexampleWorktree,
          emptyRoDir: input.emptyRoDir,
          maskDirs: [input.orchestratorHome],
          bwrapBinary,
          command: [parsed.executable, ...parsed.argv],
        })
      : {
          executable: parsed.executable,
          argv: parsed.argv,
          cwd: counterexampleWorktree,
          env: {
            PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
            MEMORYBOX_ROLE: 'executor',
          },
        };

    const supervised = await input.supervisor.run({
      executable: execSpec.executable,
      argv: execSpec.argv,
      cwd: execSpec.cwd,
      env: execSpec.env,
      wallTimeoutMs: timeoutMs,
      idleTimeoutMs: timeoutMs,
      artifactDir: path.join(input.artifactDir, 'counterexample'),
    });

    const combined = [supervised.stdoutRedacted, supervised.stderrRedacted]
      .filter((s) => s.trim().length > 0)
      .join('\n');
    const outputRedacted =
      combined.length > 0
        ? combined.slice(0, 2000)
        : `Counterexample exited with code=${String(supervised.exitCode)} reason=${supervised.exitReason}`;

    // A counterexample reproduces the bug when it FAILS (exitCode !== 0).
    const confirmed = supervised.exitReason === 'EXITED' && supervised.exitCode !== 0;
    return {
      command: input.commandOrTest,
      status: confirmed ? 'confirmed' : 'unconfirmed',
      exitCode: supervised.exitCode,
      outputRedacted,
    };
  } finally {
    await removeDisposableWorktree(input.repoPath, counterexampleWorktree);
  }
}

export class DefaultCounterexampleExecutor implements CounterexampleExecutor {
  async execute(input: RunCounterexampleInput): Promise<CounterexampleExecutionResult> {
    return runCounterexampleInDisposableWorktree(input);
  }
}
