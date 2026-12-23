import { resolveWorktreesRoot } from './git-worktree.js';
import { EXECUTOR_SKILL_DIR } from './skill-packs.js';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface BwrapProbeResult {
  readonly available: boolean;
  readonly reason: string | null;
}

export class SandboxUnavailableError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(
      `OS sandbox (bwrap) is unavailable and execution is fail-closed (SEC-001/SEC-004): ${reason}`,
    );
    this.name = 'SandboxUnavailableError';
    this.reason = reason;
  }
}

export class ForbiddenSandboxEnvError extends Error {
  readonly envKey: string;

  constructor(envKey: string) {
    super(`Refusing to pass forbidden environment variable "${envKey}" into executor sandbox`);
    this.name = 'ForbiddenSandboxEnvError';
    this.envKey = envKey;
  }
}

const FORBIDDEN_EXECUTOR_ENV_KEYS = new Set<string>([
  'TELEGRAM_BOT_TOKEN',
  'MEMORYBOX_TOKEN',
  'MEMORYBOX_WRITE_TOKEN',
  'MEMORYBOX_ADMIN_TOKEN',
  'MEMORYBOX_SOCKET_PATH',
  'ORCHESTRATOR_STATE_DB',
]);

export function probeBwrapAvailability(bwrapBinary: string = 'bwrap'): BwrapProbeResult {
  const result = spawnSync(
    bwrapBinary,
    [
      '--ro-bind',
      '/',
      '/',
      '--dev',
      '/dev',
      '--proc',
      '/proc',
      '--unshare-user',
      '--unshare-pid',
      '--die-with-parent',
      '--',
      '/bin/true',
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 5_000,
    },
  );

  if (result.error) {
    return { available: false, reason: result.error.message };
  }
  if (result.status !== 0) {
    const stderr = (result.stderr ?? '').trim();
    return {
      available: false,
      reason: `bwrap exited with status ${String(result.status)}: ${stderr || 'unknown error'}`,
    };
  }
  return { available: true, reason: null };
}

export const CODEX_RUNTIME_HOME = '/tmp/memorybox-codex';
export const AGY_RUNTIME_HOME = '/tmp/memorybox-agy';
export const CHECKER_REVIEW_DIR = '/tmp/memorybox-review';

export interface ExecutorSandboxConfig {
  readonly skillGuidanceDir?: string;
  readonly agyRuntime?: {
    readonly reviewSource: string;
    readonly access?: 'maker';
    readonly tokenFiles: readonly { readonly source: string; readonly name: string }[];
  };
  readonly codexRuntime?: {
    readonly reviewSource: string;
    readonly access?: 'maker';
    readonly credentialsFile?: string;
  };
  readonly worktreeDir: string;
  readonly command: readonly string[];
  readonly emptyRoDir: string;
  readonly homeDir?: string;
  readonly bwrapBinary?: string;
  readonly allowlistedEnv?: Readonly<Record<string, string>>;
  readonly pathEnv?: string;
  readonly maskDirs?: readonly string[];
  readonly hideDirs?: readonly string[];
  readonly networkDisabled?: boolean;
  readonly readonlyFiles?: readonly { readonly source: string; readonly target: string }[];
  /**
   * When `true` (used by read-only exogenous Checkers), mounts `worktreeDir` with `--ro-bind`
   * instead of `--bind` so the OS sandbox enforces read-only access in addition to CLI flags.
   */
  readonly worktreeReadOnly?: boolean;
}

export interface SandboxCommandSpec {
  readonly executable: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

function pathExistsSync(targetPath: string): boolean {
  try {
    fs.accessSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * bwrap must create the bind-mount target of the worktree. Inside a read-only empty mask that
 * target does not exist and cannot be created, so bwrap fails with EROFS. Fail closed with a
 * clear message instead of surfacing that opaque bwrap error at spawn time.
 */
function assertWorktreeOutsideReadOnlyMasks(worktreeDir: string, masks: readonly string[]): void {
  const resolvedWorktree = path.resolve(worktreeDir);
  for (const mask of masks) {
    const rel = path.relative(path.resolve(mask), resolvedWorktree);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      throw new Error(
        `Worktree "${resolvedWorktree}" lies inside read-only sandbox mask "${mask}"; bwrap cannot create its mount point. Place worktrees outside masked directories (see resolveWorktreesRoot).`,
      );
    }
  }
}

/**
 * Read-only empty directory used as `--ro-bind` mask source: placed as a SIBLING of `baseDir`
 * (e.g. `~/.orchestrator` -> `~/.orchestrator-sandbox-empty`, `/tmp/pilot` -> `/tmp/pilot-sandbox-empty`)
 * so it never lives inside a masked `orchestratorHome` or a pilot `hideDirs` output directory.
 */
export function resolveSandboxEmptyDir(baseDir: string): string {
  const resolved = path.resolve(baseDir);
  return path.join(path.dirname(resolved), `${path.basename(resolved)}-sandbox-empty`);
}

/**
 * Builds the Linux `bwrap` command line validated in P0.2 (`SEC-001`, `SEC-004`):
 * - `--unshare-user --unshare-pid --die-with-parent`
 * - `--ro-bind / /`, `--dev /dev`, `--proc /proc`, `--tmpfs /tmp`
 * - Masks `~/.memorybox` and `~/.orchestrator` with an empty read-only directory (blocks both
 *   reads and writes, plus UDS sockets inside `~/.memorybox/run/daemon.sock`)
 * - Mounts ONLY the disposable worktree read-write (`--bind <worktree> <worktree>`)
 * - `--clearenv` with strict env allowlist and `MEMORYBOX_ROLE=executor`
 */
export function buildExecutorSandboxCommand(config: ExecutorSandboxConfig): SandboxCommandSpec {
  if (config.command.length === 0) {
    throw new Error('Executor sandbox command cannot be empty');
  }

  const bwrapBinary = config.bwrapBinary ?? 'bwrap';
  if (path.basename(config.command[0]!) === path.basename(bwrapBinary)) {
    throw new Error(
      `Refusing to nest "${bwrapBinary}" inside another executor sandbox (use gateSupervisor for gate-only sandboxing)`,
    );
  }
  const realHome = os.homedir();
  const effectiveHome = config.homeDir ?? realHome;
  const safePath = config.pathEnv ?? process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin';

  fs.mkdirSync(config.emptyRoDir, { recursive: true, mode: 0o555 });

  const codexRuntime = config.codexRuntime;
  const agyRuntime = config.agyRuntime;
  if (
    agyRuntime &&
    (codexRuntime ||
      config.allowlistedEnv ||
      (agyRuntime.access !== 'maker' && config.worktreeReadOnly !== true))
  ) {
    throw new Error('agy requires a dedicated read-only Checker sandbox without extra environment');
  }
  if (
    codexRuntime !== undefined &&
    codexRuntime.access !== 'maker' &&
    config.worktreeReadOnly !== true
  ) {
    throw new Error('Codex Checker runtime requires a read-only worktree');
  }
  for (const runtime of [agyRuntime, codexRuntime]) {
    if (
      runtime?.access === 'maker' &&
      (config.worktreeReadOnly === true ||
        path.resolve(runtime.reviewSource) !== path.resolve(config.worktreeDir))
    ) {
      throw new Error('A writable provider mount must be the assigned Maker worktree');
    }
  }
  const args: string[] = [
    '--unshare-user',
    '--unshare-pid',
    '--die-with-parent',
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
  ];

  if (config.networkDisabled) args.push('--unshare-net');
  for (const directory of config.hideDirs ?? []) args.push('--tmpfs', directory);
  const maskDirs = new Set((config.maskDirs ?? []).map((directory) => path.resolve(directory)));
  for (const home of new Set([effectiveHome, realHome])) {
    const sensitiveNames = ['.memorybox', '.orchestrator'];
    if (codexRuntime !== undefined) sensitiveNames.push('.codex');
    if (agyRuntime)
      sensitiveNames.push(
        '.codex',
        '.claude',
        '.gemini',
        '.config/antigravity',
        '.cache/antigravity',
      );
    for (const name of sensitiveNames) {
      const directory = path.join(home, name);
      if (pathExistsSync(directory)) maskDirs.add(directory);
    }
  }

  const userRuntime = `/run/user/${process.getuid?.() ?? -1}`;
  if (agyRuntime && pathExistsSync(userRuntime)) maskDirs.add(userRuntime);
  const readOnlyMasks: string[] = [];
  for (const directory of Array.from(maskDirs).sort()) {
    if (readOnlyMasks.some((masked) => directory.startsWith(`${masked}/`))) continue;
    args.push('--ro-bind', config.emptyRoDir, directory);
    readOnlyMasks.push(directory);
  }

  // A private tmpfs provides mount points below the hidden worktree root. Once the
  // current worktree is mounted, make the parent read-only without changing that mount.
  const worktree = path.resolve(config.worktreeDir);
  const worktreeRoots = new Set(
    [
      path.join(realHome, '.orchestrator'),
      path.join(effectiveHome, '.orchestrator'),
      ...(config.maskDirs ?? []),
    ].map(resolveWorktreesRoot),
  );
  if (path.basename(path.dirname(worktree)).endsWith('-worktrees')) {
    worktreeRoots.add(path.dirname(worktree));
  }
  const hiddenWorktreeRoots = [...worktreeRoots].filter(
    (root) =>
      pathExistsSync(root) &&
      !readOnlyMasks.some((mask) => root === mask || root.startsWith(mask + '/')),
  );
  for (const root of hiddenWorktreeRoots) args.push('--tmpfs', root);

  if (codexRuntime !== undefined) {
    for (const dir of ['home', 'tmp', 'run', 'state']) {
      args.push('--perms', '0700', '--dir', path.join(CODEX_RUNTIME_HOME, dir));
    }
  }

  if (codexRuntime !== undefined) {
    args.push(
      codexRuntime.access === 'maker' ? '--bind' : '--ro-bind',
      codexRuntime.reviewSource,
      CHECKER_REVIEW_DIR,
      '--chdir',
      CHECKER_REVIEW_DIR,
    );
    if (codexRuntime.credentialsFile !== undefined) {
      args.push(
        '--ro-bind',
        codexRuntime.credentialsFile,
        path.join(CODEX_RUNTIME_HOME, 'state', 'auth.json'),
      );
    }
  } else if (agyRuntime) {
    args.push(
      '--perms',
      '0700',
      '--dir',
      AGY_RUNTIME_HOME,
      '--dir',
      path.join(AGY_RUNTIME_HOME, '.gemini', 'antigravity-cli'),
      '--dir',
      path.join(AGY_RUNTIME_HOME, '.config'),
      '--dir',
      path.join(AGY_RUNTIME_HOME, 'credentials'),
      agyRuntime.access === 'maker' ? '--bind' : '--ro-bind',
      agyRuntime.reviewSource,
      CHECKER_REVIEW_DIR,
      '--chdir',
      CHECKER_REVIEW_DIR,
    );
    for (const file of agyRuntime.tokenFiles) {
      if (!/^antigravity-oauth-token(?:-unified(?:-session)?)?$/.test(file.name)) {
        throw new Error('Unrecognized agy credential file');
      }
      args.push('--ro-bind', file.source, path.join(AGY_RUNTIME_HOME, 'credentials', file.name));
    }
  } else {
    assertWorktreeOutsideReadOnlyMasks(config.worktreeDir, readOnlyMasks);
    args.push(
      config.worktreeReadOnly === true ? '--ro-bind' : '--bind',
      config.worktreeDir,
      config.worktreeDir,
      '--chdir',
      config.worktreeDir,
    );
  }

  for (const root of hiddenWorktreeRoots) args.push('--remount-ro', root);

  if (config.skillGuidanceDir !== undefined) {
    args.push('--ro-bind', config.skillGuidanceDir, EXECUTOR_SKILL_DIR);
  }

  for (const file of config.readonlyFiles ?? []) {
    args.push('--ro-bind', file.source, file.target);
  }

  // Strict environment allowlist (SEC-004).
  const envPairs: Array<[string, string]> = [
    ['PATH', safePath],
    ['HOME', effectiveHome],
    ['TMPDIR', '/tmp'],
    ['LANG', 'C.UTF-8'],
    ['MEMORYBOX_ROLE', 'executor'],
  ];

  if (codexRuntime !== undefined) {
    envPairs.push(
      ['HOME', path.join(CODEX_RUNTIME_HOME, 'home')],
      ['TMPDIR', path.join(CODEX_RUNTIME_HOME, 'tmp')],
      ['XDG_RUNTIME_DIR', path.join(CODEX_RUNTIME_HOME, 'run')],
      ['CODEX_HOME', path.join(CODEX_RUNTIME_HOME, 'state')],
    );
  }

  if (agyRuntime) {
    envPairs.push(
      ['AGY_CLI_FORCE_FILE_TOKEN_STORAGE', '1'],
      ['HOME', AGY_RUNTIME_HOME],
      ['XDG_CONFIG_HOME', path.join(AGY_RUNTIME_HOME, '.config')],
      ['XDG_RUNTIME_DIR', AGY_RUNTIME_HOME],
    );
  }

  if (config.allowlistedEnv !== undefined) {
    for (const [key, value] of Object.entries(config.allowlistedEnv)) {
      if (FORBIDDEN_EXECUTOR_ENV_KEYS.has(key) || /TELEGRAM/i.test(key)) {
        throw new ForbiddenSandboxEnvError(key);
      }
      if (codexRuntime !== undefined && !['OPENAI_API_KEY', 'CODEX_API_KEY'].includes(key)) {
        throw new ForbiddenSandboxEnvError(key);
      }
      if (key === 'MEMORYBOX_ROLE') {
        continue;
      }
      envPairs.push([key, value]);
    }
  }

  args.push('--clearenv');
  for (const [key, value] of envPairs) {
    args.push('--setenv', key, value);
  }

  args.push('--');
  if (agyRuntime?.tokenFiles.length) {
    // Allow agy to refresh its dedicated provider credential inside tmpfs. The source
    // remains read-only, and no session bus or host keyring is passed into the namespace.
    args.push(
      '/bin/sh',
      '-ec',
      'umask 077; cp -- "$HOME"/credentials/* "$HOME"/.gemini/antigravity-cli/; exec "$@"',
      'agy-bootstrap',
    );
  }
  args.push(...config.command);

  // Parent spawn env also stays minimal so even bwrap's own environment never holds secrets.
  const hostEnv: Record<string, string> = {
    PATH: safePath,
    HOME: effectiveHome,
    LANG: 'C.UTF-8',
  };

  return {
    executable: bwrapBinary,
    argv: args,
    cwd: config.worktreeDir,
    env: hostEnv,
  };
}
