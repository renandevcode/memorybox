import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { normalizeRepoRelativePath } from '@memorybox/orch-core';
import { redactText } from '@memorybox/redaction';
import type { ProcessSupervisor } from './supervisor.js';

/**
 * Ephemeral tool cache directories inside root `node_modules` that tools like Vite/Vitest or pnpm
 * may write to at runtime. In `bwrap` we mount private `--tmpfs` overlays on top of these when
 * present inside `--ro-bind node_modules`; in host worktrees we intentionally skip mirroring them
 * so each worktree gets its own disposable cache without touching the parent repository.
 */
export const EPHEMERAL_NODE_MODULES_CACHE_DIRS = [
  '.vite-temp',
  '.vite',
  '.cache',
  '.pnpm-task-run-state-v1',
] as const;

const EPHEMERAL_CACHE_DIR_SET = new Set<string>(EPHEMERAL_NODE_MODULES_CACHE_DIRS);

export const HYDRATED_NODE_MODULES_MANIFEST_FILE = 'orch-hydrated-node-modules.json';

export interface HydratedNodeModulesTarget {
  readonly relPath: string;
  readonly sourceDir: string;
  readonly targetDir: string;
}

function isSameOrSubpath(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function safeRealpathSync(targetPath: string): string | null {
  try {
    return fsSync.realpathSync(targetPath);
  } catch {
    return null;
  }
}

function isRealDirectorySync(targetPath: string): boolean {
  try {
    return fsSync.lstatSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Pure parser for `pnpm-workspace.yaml` `packages:` entries (no YAML runtime dependency).
 */
export function parsePnpmWorkspaceYamlPackages(yamlContent: string): readonly string[] {
  const lines = yamlContent.split(/\r?\n/);
  const patterns: string[] = [];
  let inPackages = false;
  let packagesIndent = -1;

  for (const rawLine of lines) {
    const withoutComment = rawLine.replace(/\s+#.*$/, '');
    const trimmed = withoutComment.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }

    const indent = rawLine.length - rawLine.trimStart().length;
    if (!inPackages) {
      if (/^packages\s*:\s*$/.test(trimmed)) {
        inPackages = true;
        packagesIndent = indent;
      }
      continue;
    }

    // End of the `packages:` block when indentation returns to or above the key level and it's not a list item.
    if (indent <= packagesIndent && !trimmed.startsWith('-')) {
      break;
    }

    const itemMatch = /^-\s+(.+)$/.exec(trimmed);
    if (!itemMatch?.[1]) {
      if (indent <= packagesIndent) break;
      continue;
    }
    const rawValue = itemMatch[1].trim();
    const unquoted =
      (rawValue.startsWith("'") && rawValue.endsWith("'")) ||
      (rawValue.startsWith('"') && rawValue.endsWith('"'))
        ? rawValue.slice(1, -1).trim()
        : rawValue;
    if (unquoted.length > 0 && !unquoted.startsWith('!')) {
      patterns.push(unquoted.replace(/^\.\//, '').replace(/\/+$/, ''));
    }
  }

  return patterns;
}

/**
 * Reads declared workspace package patterns from `pnpm-workspace.yaml` and/or `package.json`.
 */
export function readWorkspacePackagePatterns(repoPath: string): readonly string[] {
  const patterns = new Set<string>();

  const pnpmWorkspacePath = path.join(repoPath, 'pnpm-workspace.yaml');
  try {
    if (fsSync.lstatSync(pnpmWorkspacePath).isFile()) {
      const content = fsSync.readFileSync(pnpmWorkspacePath, 'utf8');
      for (const pattern of parsePnpmWorkspaceYamlPackages(content)) {
        patterns.add(pattern);
      }
    }
  } catch {
    // No pnpm-workspace.yaml
  }

  const pkgJsonPath = path.join(repoPath, 'package.json');
  try {
    if (fsSync.lstatSync(pkgJsonPath).isFile()) {
      const parsed = JSON.parse(fsSync.readFileSync(pkgJsonPath, 'utf8')) as {
        readonly workspaces?: unknown;
      };
      const rawList = Array.isArray(parsed.workspaces)
        ? parsed.workspaces
        : parsed.workspaces !== null &&
            typeof parsed.workspaces === 'object' &&
            Array.isArray((parsed.workspaces as { readonly packages?: unknown }).packages)
          ? (parsed.workspaces as { readonly packages: unknown[] }).packages
          : [];
      for (const item of rawList) {
        if (typeof item === 'string') {
          const cleaned = item.trim().replace(/^\.\//, '').replace(/\/+$/, '');
          if (cleaned.length > 0 && !cleaned.startsWith('!')) {
            patterns.add(cleaned);
          }
        }
      }
    }
  } catch {
    // No readable package.json
  }

  return Array.from(patterns).sort();
}

/**
 * Expands declared workspace patterns (literal paths, `<dir>/*`, `<dir>/**`) into verified
 * repository-relative workspace package directories inside `rootDir`.
 */
export function expandWorkspacePackageDirs(rootDir: string): readonly string[] {
  const patterns = readWorkspacePackagePatterns(rootDir);
  if (patterns.length === 0) {
    return [];
  }

  const realRoot = safeRealpathSync(rootDir);
  if (realRoot === null) {
    return [];
  }

  const found = new Set<string>();
  const addCandidate = (rel: string): void => {
    const norm = normalizeRepoRelativePath(rel);
    if (norm === null || norm === 'node_modules' || norm.split('/').includes('node_modules')) {
      return;
    }
    const full = path.join(rootDir, norm);
    if (!isRealDirectorySync(full)) return;
    const realFull = safeRealpathSync(full);
    if (realFull === null || !isSameOrSubpath(realRoot, realFull)) return;
    found.add(norm);
  };

  for (const pattern of patterns) {
    if (!/[*?]/.test(pattern)) {
      addCandidate(pattern);
      continue;
    }

    if (pattern.endsWith('/*')) {
      const parentRel = pattern.slice(0, -2);
      const normParent = parentRel.length === 0 ? '' : normalizeRepoRelativePath(parentRel);
      if (parentRel.length > 0 && normParent === null) continue;
      const parentDir = normParent ? path.join(rootDir, normParent) : rootDir;
      if (!isRealDirectorySync(parentDir)) continue;
      try {
        for (const entry of fsSync.readdirSync(parentDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') {
            continue;
          }
          addCandidate(normParent ? `${normParent}/${entry.name}` : entry.name);
        }
      } catch {
        // Ignore unreadable directory
      }
    }
  }

  return Array.from(found).sort();
}

/**
 * Discovers root `node_modules` and workspace `<pkg>/node_modules` directories that exist as real
 * directories inside `repoPath` and have a matching parent directory inside `worktreePath`.
 * All returned paths are verified to stay within `repoPath` (no symlink traversal).
 */
export function discoverRepoNodeModulesTargets(
  repoPath: string,
  worktreePath: string,
): readonly HydratedNodeModulesTarget[] {
  const realRepo = safeRealpathSync(repoPath);
  if (realRepo === null) {
    return [];
  }

  const targets: HydratedNodeModulesTarget[] = [];
  const seen = new Set<string>();

  const maybeAdd = (relPath: string): void => {
    const norm = normalizeRepoRelativePath(relPath);
    if (norm === null || seen.has(norm)) return;
    const sourceDir = path.join(repoPath, norm);
    if (!isRealDirectorySync(sourceDir)) return;
    const realSrc = safeRealpathSync(sourceDir);
    if (realSrc === null || !isSameOrSubpath(realRepo, realSrc)) return;

    const targetDir = path.join(worktreePath, norm);
    const targetParent = path.dirname(targetDir);
    if (!isRealDirectorySync(targetParent)) return;

    seen.add(norm);
    targets.push({ relPath: norm, sourceDir: realSrc, targetDir });
  };

  maybeAdd('node_modules');

  for (const wsDir of expandWorkspacePackageDirs(repoPath)) {
    maybeAdd(`${wsDir}/node_modules`);
  }

  return targets.sort((a, b) => {
    const depthDiff = a.relPath.split('/').length - b.relPath.split('/').length;
    return depthDiff !== 0 ? depthDiff : a.relPath.localeCompare(b.relPath);
  });
}

/**
 * Resolves the per-worktree gitdir (`<repo>/.git/worktrees/<id>`) from `<worktree>/.git` without
 * trusting symlinks or arbitrary paths.
 */
export function resolveWorktreeAdminGitDirSync(worktreePath: string): string | null {
  const resolvedWorktree = path.resolve(worktreePath);
  const dotGitPath = path.join(resolvedWorktree, '.git');
  let stat: fsSync.Stats;
  try {
    stat = fsSync.lstatSync(dotGitPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > 4096) {
    return null;
  }
  try {
    const raw = fsSync.readFileSync(dotGitPath, 'utf8').trim();
    const match = /^gitdir:\s*([^\r\n]+)$/.exec(raw);
    if (!match?.[1]) return null;
    const resolved = path.resolve(resolvedWorktree, match[1].trim());
    if (!fsSync.lstatSync(resolved).isDirectory()) return null;
    const realGitDir = fsSync.realpathSync(resolved);
    if (path.basename(path.dirname(realGitDir)) !== 'worktrees') return null;
    return realGitDir;
  } catch {
    return null;
  }
}

export function readHydratedNodeModulesPathsSync(worktreePath: string): readonly string[] {
  const adminDir = resolveWorktreeAdminGitDirSync(worktreePath);
  if (adminDir === null) return [];
  const manifestPath = path.join(adminDir, HYDRATED_NODE_MODULES_MANIFEST_FILE);
  try {
    const parsed = JSON.parse(fsSync.readFileSync(manifestPath, 'utf8')) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === 'string')
      .map((item) => normalizeRepoRelativePath(item))
      .filter((item): item is string => item !== null);
  } catch {
    return [];
  }
}

async function writeHydratedNodeModulesManifest(
  worktreePath: string,
  relPaths: readonly string[],
): Promise<void> {
  const adminDir = resolveWorktreeAdminGitDirSync(worktreePath);
  if (adminDir === null) return;
  const manifestPath = path.join(adminDir, HYDRATED_NODE_MODULES_MANIFEST_FILE);
  if (relPaths.length === 0) {
    await fs.rm(manifestPath, { force: true }).catch(() => undefined);
    return;
  }
  await fs.writeFile(manifestPath, `${JSON.stringify(relPaths, null, 2)}\n`, 'utf8');
}

export function isPathWithinHydratedNodeModules(
  relPath: string,
  hydratedPaths: readonly string[],
): boolean {
  if (hydratedPaths.length === 0) return false;
  const norm = normalizeRepoRelativePath(relPath);
  if (norm === null) return false;
  return hydratedPaths.some((hp) => norm === hp || norm.startsWith(`${hp}/`));
}

async function mirrorNodeModulesDirectory(
  sourceDir: string,
  targetDir: string,
  options: { readonly isRootNodeModules: boolean; readonly inBinDir?: boolean },
): Promise<void> {
  await fs.mkdir(targetDir, { recursive: true });
  const entries = await fs.readdir(sourceDir, { withFileTypes: true });

  for (const entry of entries) {
    if (options.isRootNodeModules && EPHEMERAL_CACHE_DIR_SET.has(entry.name)) {
      continue;
    }

    const srcEntry = path.join(sourceDir, entry.name);
    const dstEntry = path.join(targetDir, entry.name);

    if (entry.isSymbolicLink()) {
      const linkTarget = await fs.readlink(srcEntry);
      await fs.symlink(linkTarget, dstEntry);
    } else if (entry.isDirectory() && (entry.name.startsWith('@') || entry.name === '.bin')) {
      await mirrorNodeModulesDirectory(srcEntry, dstEntry, {
        isRootNodeModules: false,
        inBinDir: entry.name === '.bin',
      });
    } else if (options.inBinDir === true && entry.isFile()) {
      // Copy tiny pnpm `.bin` shims into the worktree so `$0` resolves to `worktree/node_modules/.bin`
      // instead of dereferencing back into the parent repository.
      const stat = await fs.lstat(srcEntry);
      await fs.copyFile(srcEntry, dstEntry);
      await fs.chmod(dstEntry, stat.mode & 0o777);
    } else {
      await fs.symlink(srcEntry, dstEntry);
    }
  }
}

/**
 * Removes any previously hydrated `node_modules` directories recorded in the worktree admin
 * manifest. `fs.rm` unlinks symlinks without traversing into the parent repository.
 */
export async function cleanupHydratedWorktreeNodeModules(worktreePath: string): Promise<void> {
  const hydrated = readHydratedNodeModulesPathsSync(worktreePath);
  for (const relPath of [...hydrated].reverse()) {
    const targetDir = path.join(worktreePath, relPath);
    await fs.rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
  }
  await writeHydratedNodeModulesManifest(worktreePath, []);
}

/**
 * Hydrates root `node_modules` and workspace `<pkg>/node_modules` into a disposable worktree as
 * real worktree-local directories (mirroring relative pnpm/workspace symlinks so workspace imports
 * resolve inside the worktree and `bwrap` can mount `--ro-bind` overlays directly over each
 * `node_modules` directory).
 *
 * Skips any `node_modules` directory that already exists in the checked-out commit (tracked in Git)
 * and records hydrated paths in `<worktree-gitdir>/orch-hydrated-node-modules.json`.
 */
export async function hydrateWorktreeNodeModules(
  repoPath: string,
  worktreePath: string,
): Promise<readonly string[]> {
  const targets = discoverRepoNodeModulesTargets(repoPath, worktreePath);
  if (targets.length === 0) {
    await writeHydratedNodeModulesManifest(worktreePath, []);
    return [];
  }

  const hydratedRelPaths: string[] = [];
  for (const target of targets) {
    // Do not clobber a `node_modules` directory that is genuinely tracked in Git at baseSha.
    try {
      await fs.lstat(target.targetDir);
      continue;
    } catch {
      // Expected: untracked / absent in fresh checkout
    }

    await mirrorNodeModulesDirectory(target.sourceDir, target.targetDir, {
      isRootNodeModules: target.relPath === 'node_modules',
    });
    hydratedRelPaths.push(target.relPath);
  }

  await writeHydratedNodeModulesManifest(worktreePath, hydratedRelPaths);
  return hydratedRelPaths;
}

export interface EnsureWorkspaceBuildInput {
  readonly worktreePath: string;
  readonly commandChecks: readonly {
    readonly gateId: string;
    readonly args?: Readonly<Record<string, string | number | boolean>>;
  }[];
  readonly supervisor: ProcessSupervisor;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export interface EnsureWorkspaceBuildResult {
  readonly ran: boolean;
  readonly passed: boolean;
  readonly exitCode: number;
  readonly outputRedacted: string;
}

function worktreeHasMissingWorkspaceDist(worktreePath: string): boolean {
  const wsDirs = expandWorkspacePackageDirs(worktreePath);
  if (wsDirs.length === 0) return false;

  for (const wsRel of wsDirs) {
    const pkgJsonPath = path.join(worktreePath, wsRel, 'package.json');
    try {
      const pkg = JSON.parse(fsSync.readFileSync(pkgJsonPath, 'utf8')) as {
        readonly scripts?: Readonly<Record<string, unknown>>;
      };
      if (typeof pkg.scripts?.['build'] !== 'string') continue;
      const distDir = path.join(worktreePath, wsRel, 'dist');
      if (!isRealDirectorySync(distDir)) {
        return true;
      }
    } catch {
      // Ignore workspace entry without package.json
    }
  }
  return false;
}

function readRootBuildCommand(
  worktreePath: string,
): { readonly executable: string; readonly argv: readonly string[] } | null {
  const pkgJsonPath = path.join(worktreePath, 'package.json');
  try {
    const pkg = JSON.parse(fsSync.readFileSync(pkgJsonPath, 'utf8')) as {
      readonly scripts?: Readonly<Record<string, unknown>>;
      readonly packageManager?: unknown;
    };
    if (typeof pkg.scripts?.['build'] !== 'string') {
      return null;
    }
    const usesPnpm =
      fsSync.existsSync(path.join(worktreePath, 'pnpm-workspace.yaml')) ||
      fsSync.existsSync(path.join(worktreePath, 'pnpm-lock.yaml')) ||
      (typeof pkg.packageManager === 'string' && pkg.packageManager.startsWith('pnpm'));
    return usesPnpm
      ? { executable: 'pnpm', argv: ['build'] }
      : { executable: 'npm', argv: ['run', 'build'] };
  } catch {
    return null;
  }
}

/**
 * In a fresh disposable worktree of a Node/pnpm workspace monorepo, `packages/*\/dist` outputs are
 * gitignored and absent at checkout. Before executing filtered `build`, `typecheck`, `test`, `lint`,
 * or `eval` gates, run the root workspace build once if any workspace package with a `build` script
 * is missing its `dist/` directory (skipped when the first declared gate is already an unfiltered
 * root `build`).
 */
export async function ensureWorkspaceDependenciesBuilt(
  input: EnsureWorkspaceBuildInput,
): Promise<EnsureWorkspaceBuildResult> {
  const checks = input.commandChecks;
  if (checks.length === 0) {
    return { ran: false, passed: true, exitCode: 0, outputRedacted: '' };
  }

  const firstCheck = checks[0]!;
  if (firstCheck.gateId === 'build' && firstCheck.args?.['filter'] === undefined) {
    return { ran: false, passed: true, exitCode: 0, outputRedacted: '' };
  }

  const needsCompiledWorkspace = checks.some(
    (c) =>
      c.gateId === 'typecheck' ||
      c.gateId === 'test' ||
      c.gateId === 'lint' ||
      c.gateId === 'eval' ||
      (c.gateId === 'build' && c.args?.['filter'] !== undefined),
  );
  if (!needsCompiledWorkspace) {
    return { ran: false, passed: true, exitCode: 0, outputRedacted: '' };
  }

  if (!worktreeHasMissingWorkspaceDist(input.worktreePath)) {
    return { ran: false, passed: true, exitCode: 0, outputRedacted: '' };
  }

  const buildCmd = readRootBuildCommand(input.worktreePath);
  if (buildCmd === null) {
    return { ran: false, passed: true, exitCode: 0, outputRedacted: '' };
  }

  const timeoutMs = input.timeoutMs ?? 180_000;
  const res = await input.supervisor.run({
    executable: buildCmd.executable,
    argv: buildCmd.argv,
    cwd: input.worktreePath,
    env: input.env,
    wallTimeoutMs: timeoutMs,
    idleTimeoutMs: timeoutMs,
  });

  const passed = res.exitReason === 'EXITED' && res.exitCode === 0;
  const combined = [res.stdoutRedacted, res.stderrRedacted]
    .filter((s) => s.trim().length > 0)
    .join('\n');
  const outputRedacted = redactText(
    combined ||
      res.spawnError ||
      `Workspace bootstrap build (${buildCmd.executable} ${buildCmd.argv.join(' ')}) exited ${String(res.exitCode)}`,
  ).redacted.slice(0, 1500);

  return {
    ran: true,
    passed,
    exitCode: res.exitCode ?? 1,
    outputRedacted,
  };
}
