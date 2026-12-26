import * as os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { tryExclusiveFileLock } from './daemon-lock.js';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { ContentHash } from '@memorybox/contracts';
import {
  computeDiffHash,
  isGateConfigPath,
  isAgentInstructionPath,
  isProtectedTestPath,
  type FileChangeStatus,
  type WorktreeFileChange,
} from '@memorybox/orch-core';
import { redactText } from '@memorybox/redaction';
import {
  cleanupHydratedWorktreeNodeModules,
  hydrateWorktreeNodeModules,
  isPathWithinHydratedNodeModules,
  readHydratedNodeModulesPathsSync,
} from './worktree-deps.js';

const execFileAsync = promisify(execFile);

export const ZERO_GIT_OID = '0000000000000000000000000000000000000000';

export class GitCommandError extends Error {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly stderr: string;

  constructor(cwd: string, args: readonly string[], stderr: string, cause?: unknown) {
    super(`git ${args.join(' ')} failed in "${cwd}": ${stderr.trim()}`);
    this.name = 'GitCommandError';
    this.cwd = cwd;
    this.args = args;
    this.stderr = stderr;
    this.cause = cause;
  }
}

export class RepositoryUnavailableError extends Error {
  readonly repoPath: string;

  constructor(repoPath: string, detail: string, cause?: unknown) {
    super(`Repository or worktree unavailable at "${repoPath}": ${detail}`);
    this.name = 'RepositoryUnavailableError';
    this.repoPath = repoPath;
    this.cause = cause;
  }
}

export async function runGit(
  cwd: string,
  args: readonly string[],
  options?: { readonly allowFailure?: boolean; readonly env?: Readonly<Record<string, string>> },
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  try {
    const res = await execFileAsync('git', [...args], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      env: options?.env !== undefined ? { ...process.env, ...options.env } : process.env,
    });
    return { exitCode: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    const e = err as {
      readonly code?: number | string;
      readonly stdout?: string;
      readonly stderr?: string;
      readonly message?: string;
    };
    const stderr = typeof e.stderr === 'string' ? e.stderr : (e.message ?? String(err));
    const stdout = typeof e.stdout === 'string' ? e.stdout : '';
    const exitCode = typeof e.code === 'number' ? e.code : 1;
    if (options?.allowFailure === true) {
      return { exitCode, stdout, stderr };
    }
    throw new GitCommandError(cwd, args, stderr, err);
  }
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function isAccessibleGitRepo(repoPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(repoPath);
    if (!stat.isDirectory()) return false;
  } catch {
    return false;
  }
  // Fast path: standard non-bare repo checkout has a .git directory with HEAD
  try {
    const dotGit = path.join(repoPath, '.git');
    const dotGitStat = await fs.stat(dotGit);
    if (dotGitStat.isDirectory() && (await pathExists(path.join(dotGit, 'HEAD')))) {
      return true;
    }
  } catch {
    // Fall through to git rev-parse (handles bare repos and linked worktrees)
  }
  const check = await runGit(repoPath, ['rev-parse', '--git-dir'], { allowFailure: true });
  return check.exitCode === 0;
}

export async function resolveRefSha(repoPath: string, ref: string): Promise<string | null> {
  const res = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', ref], {
    allowFailure: true,
  });
  if (res.exitCode !== 0) {
    return null;
  }
  const sha = res.stdout.trim();
  return sha.length > 0 ? sha : null;
}

export interface EnsureWorktreeInput {
  readonly repoPath: string;
  readonly worktreePath: string;
  readonly baseSha: string;
}

/**
 * Root directory for DISPOSABLE Maker/Checker worktrees: a SIBLING of `orchestratorHome`
 * (e.g. `~/.orchestrator` -> `~/.orchestrator-worktrees`), never a child of it.
 *
 * Why: the executor sandbox masks `orchestratorHome` with an empty read-only directory
 * (`SEC-001`). A worktree nested under it has no mount point in the masked view, so bwrap
 * fails with "Can't mkdir parents ...: Read-only file system". A sibling keeps the worktree
 * reachable while `state.sqlite`/`.env` stay fully hidden.
 */
export function resolveWorktreesRoot(orchestratorHome: string): string {
  const home = path.resolve(orchestratorHome);
  return path.join(path.dirname(home), `${path.basename(home)}-worktrees`);
}

/**
 * Creates or cleanly resets a DISPOSABLE worktree (see `resolveWorktreesRoot`) detached at
 * `baseSha`. Never mutates the user's interactive repository checkout.
 */
export async function ensureDisposableWorktree(input: EnsureWorktreeInput): Promise<void> {
  const { repoPath, worktreePath, baseSha } = input;
  const resolvedRepo = path.resolve(repoPath);
  const resolvedWorktree = path.resolve(worktreePath);
  if (resolvedRepo === resolvedWorktree) {
    throw new Error('Refusing to use interactive repository checkout as disposable worktree');
  }

  if (!(await isAccessibleGitRepo(resolvedRepo))) {
    throw new RepositoryUnavailableError(
      resolvedRepo,
      'repository directory does not exist or is not an accessible Git repository',
    );
  }

  await fs.mkdir(path.dirname(resolvedWorktree), { recursive: true, mode: 0o700 });

  if (await pathExists(path.join(resolvedWorktree, '.git'))) {
    await cleanupHydratedWorktreeNodeModules(resolvedWorktree);
    const resetRes = await runGit(resolvedWorktree, ['reset', '--hard', baseSha], {
      allowFailure: true,
    });
    if (resetRes.exitCode === 0) {
      await runGit(resolvedWorktree, ['clean', '-fd']);
      await hydrateWorktreeNodeModules(resolvedRepo, resolvedWorktree);
      return;
    }
    // Existing worktree is stale or detached from its gitdir; remove and recreate cleanly
    await fs.rm(resolvedWorktree, { recursive: true, force: true });
    await runGit(resolvedRepo, ['worktree', 'prune'], { allowFailure: true });
  } else if (await pathExists(resolvedWorktree)) {
    await fs.rm(resolvedWorktree, { recursive: true, force: true });
    await runGit(resolvedRepo, ['worktree', 'prune'], { allowFailure: true });
  }

  await runGit(resolvedRepo, ['worktree', 'add', '--detach', '--force', resolvedWorktree, baseSha]);
  await hydrateWorktreeNodeModules(resolvedRepo, resolvedWorktree);
}

export async function removeDisposableWorktree(
  repoPath: string,
  worktreePath: string,
): Promise<void> {
  if (path.resolve(repoPath) === path.resolve(worktreePath)) {
    throw new Error('Refusing to remove interactive repository checkout');
  }
  if (await pathExists(worktreePath)) {
    await cleanupHydratedWorktreeNodeModules(worktreePath);
    await runGit(repoPath, ['worktree', 'remove', '--force', worktreePath], {
      allowFailure: true,
    });
    await fs.rm(worktreePath, { recursive: true, force: true });
  }
  await runGit(repoPath, ['worktree', 'prune'], { allowFailure: true });
}

export interface PreservedRenameEntry {
  readonly status: string;
  readonly path: string;
  readonly oldPath?: string;
}

export interface PreservedWorktreeManifest {
  readonly preserved_at: string;
  readonly worktree_path: string;
  readonly base_sha: string;
  readonly has_staged_diff: boolean;
  readonly has_unstaged_diff: boolean;
  readonly untracked_files: readonly { readonly path: string; readonly sha256: string }[];
  readonly status_entries: readonly PreservedRenameEntry[];
  readonly renames: readonly PreservedRenameEntry[];
}

function parsePorcelainV1Z(raw: string): PreservedRenameEntry[] {
  const entries: PreservedRenameEntry[] = [];
  const tokens = raw.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token === undefined || token.length < 3) {
      i += 1;
      continue;
    }
    const xy = token.slice(0, 2);
    const filePath = token.slice(3);
    if (xy.includes('R') || xy.includes('C')) {
      const oldPath = tokens[i + 1];
      entries.push({
        status: xy,
        path: filePath,
        oldPath: oldPath ?? undefined,
      });
      i += 2;
    } else {
      entries.push({
        status: xy,
        path: filePath,
      });
      i += 1;
    }
  }
  return entries;
}

/**
 * Full crash preservation of a dirty disposable worktree BEFORE any reset (ORCHESTRATOR_SPEC §5):
 * saves staged diff, unstaged diff, every untracked file (preserving directory layout), and
 * rename/status metadata into a recovery artifact directory.
 */
export async function preserveWorktreeArtifacts(input: {
  readonly worktreePath: string;
  readonly artifactDir: string;
  readonly baseSha: string;
}): Promise<PreservedWorktreeManifest | null> {
  const { worktreePath, artifactDir, baseSha } = input;
  if (!(await pathExists(path.join(worktreePath, '.git')))) {
    return null;
  }

  const hydratedPaths = readHydratedNodeModulesPathsSync(worktreePath);
  const statusRes = await runGit(worktreePath, ['status', '--porcelain=v1', '-z', '-uall', '-M']);
  if (statusRes.stdout.length === 0) {
    return null;
  }

  const statusEntries = parsePorcelainV1Z(statusRes.stdout).filter(
    (entry) =>
      !(entry.status === '??' && isPathWithinHydratedNodeModules(entry.path, hydratedPaths)),
  );
  if (statusEntries.length === 0) {
    return null;
  }
  const renames = statusEntries.filter((e) => e.status.includes('R') || e.status.includes('C'));

  const stagedRes = await runGit(worktreePath, ['diff', '--cached', '--binary']);
  const unstagedRes = await runGit(worktreePath, ['diff', '--binary']);
  const untrackedRes = await runGit(worktreePath, [
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
  ]);

  await fs.mkdir(artifactDir, { recursive: true, mode: 0o700 });

  if (stagedRes.stdout.length > 0) {
    await fs.writeFile(
      path.join(artifactDir, 'staged.patch'),
      redactText(stagedRes.stdout).redacted,
      'utf8',
    );
  }
  if (unstagedRes.stdout.length > 0) {
    await fs.writeFile(
      path.join(artifactDir, 'unstaged.patch'),
      redactText(unstagedRes.stdout).redacted,
      'utf8',
    );
  }

  const untrackedList = untrackedRes.stdout
    .split('\0')
    .filter((entry) => entry.length > 0 && !isPathWithinHydratedNodeModules(entry, hydratedPaths));
  const preservedUntracked: Array<{ readonly path: string; readonly sha256: string }> = [];

  if (untrackedList.length > 0) {
    const untrackedRoot = path.join(artifactDir, 'untracked');
    await fs.mkdir(untrackedRoot, { recursive: true, mode: 0o700 });
    for (const relPath of untrackedList) {
      const srcPath = path.join(worktreePath, relPath);
      const destPath = path.join(untrackedRoot, relPath);
      await fs.mkdir(path.dirname(destPath), { recursive: true, mode: 0o700 });
      const content = await fs.readFile(srcPath);
      const digest = createHash('sha256').update(content).digest('hex');
      await fs.writeFile(destPath, content);
      preservedUntracked.push({ path: relPath, sha256: digest });
    }
  }

  const manifest: PreservedWorktreeManifest = {
    preserved_at: new Date().toISOString(),
    worktree_path: worktreePath,
    base_sha: baseSha,
    has_staged_diff: stagedRes.stdout.length > 0,
    has_unstaged_diff: unstagedRes.stdout.length > 0,
    untracked_files: preservedUntracked,
    status_entries: statusEntries,
    renames,
  };

  await fs.writeFile(
    path.join(artifactDir, 'renames.json'),
    `${JSON.stringify(renames, null, 2)}\n`,
    'utf8',
  );
  await fs.writeFile(
    path.join(artifactDir, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );

  return manifest;
}

export interface CollectedWorktreeChanges {
  readonly changes: readonly WorktreeFileChange[];
  readonly diffRedacted: string;
  readonly diffHash: ContentHash;
}

/**
 * Inspects all changes in a disposable worktree relative to `baseSha` (tracked + staged +
 * unstaged + untracked + renames), computes a canonical `diff_hash` and redacted diff.
 */
export async function collectWorktreeChanges(
  worktreePath: string,
  baseSha: string,
): Promise<CollectedWorktreeChanges> {
  // Inspect without staging or invoking external diff/text conversion programs.
  const hydratedPaths = readHydratedNodeModulesPathsSync(worktreePath);
  const statusRes = await runGit(worktreePath, ['status', '--porcelain=v1', '-z', '-uall', '-M']);
  const entries = parsePorcelainV1Z(statusRes.stdout).filter(
    (entry) =>
      !(entry.status === '??' && isPathWithinHydratedNodeModules(entry.path, hydratedPaths)),
  );

  const changes: WorktreeFileChange[] = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    const xy = entry.status;
    let status: FileChangeStatus;
    if (xy === '??' || (xy.includes('A') && !xy.includes('D'))) {
      status = 'added';
    } else if (xy.includes('R')) {
      status = 'renamed';
    } else if (xy.includes('D')) {
      status = 'deleted';
    } else {
      status = 'modified';
    }
    const key = `${status}:${entry.oldPath ?? ''}:${entry.path}`;
    if (!seen.has(key)) {
      seen.add(key);
      changes.push({
        path: entry.path,
        oldPath: entry.oldPath,
        status,
      });
    }
  }

  // Also include committed changes if HEAD moved ahead of baseSha inside worktree.
  const diffNameStatus = await runGit(worktreePath, [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--name-status',
    '-M',
    '-z',
    baseSha,
    '--',
  ]);
  const tokens = diffNameStatus.stdout.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const code = tokens[i];
    if (code === undefined || code.length === 0) {
      i += 1;
      continue;
    }
    if (code.startsWith('R') || code.startsWith('C')) {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      if (oldPath !== undefined && newPath !== undefined) {
        if (!changes.some((c) => c.path === newPath)) {
          changes.push({ path: newPath, oldPath, status: 'renamed' });
        }
      }
      i += 3;
    } else {
      const filePath = tokens[i + 1];
      if (filePath !== undefined && !changes.some((c) => c.path === filePath)) {
        const status: FileChangeStatus =
          code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified';
        changes.push({ path: filePath, status });
      }
      i += 2;
    }
  }

  const diffTracked = await runGit(worktreePath, [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--binary',
    '--full-index',
    '--ignore-submodules=none',
    baseSha,
    '--',
  ]);
  let combinedDiff = diffTracked.stdout;

  // Include untracked files in canonical diff hash so new-file edits hash deterministically.
  const untrackedFiles = entries
    .filter((e) => e.status === '??')
    .map((e) => e.path)
    .sort();
  for (const rel of untrackedFiles) {
    const filePath = path.join(worktreePath, rel);
    const stat = await fs.lstat(filePath);
    let content: Buffer;
    if (stat.isSymbolicLink()) {
      content = await fs.readlink(filePath, { encoding: 'buffer' });
    } else if (stat.isFile()) {
      const handle = await fs.open(
        filePath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        if (!(await handle.stat()).isFile())
          throw new Error('Candidate file type changed during inspection');
        content = await handle.readFile();
      } finally {
        await handle.close();
      }
    } else {
      throw new Error('Unsupported untracked candidate file type');
    }
    const digest = createHash('sha256').update(content).digest('hex');
    combinedDiff += `\n--- /dev/null\n+++ b/${rel}\nmode ${stat.mode.toString(8)} sha256:${digest}\n${content.toString('utf8')}\n`;
  }

  const diffRedacted = redactText(combinedDiff).redacted;
  const diffHash = computeDiffHash(combinedDiff);

  return {
    changes,
    diffRedacted,
    diffHash,
  };
}

/**
 * Verifies that no gate configuration files differ from `baseSha` in the worktree (SEC-005).
 */
export async function findModifiedGateConfigs(
  worktreePath: string,
  baseSha: string,
): Promise<readonly string[]> {
  const collected = await collectWorktreeChanges(worktreePath, baseSha);
  return collected.changes
    .flatMap((c) => (c.oldPath !== undefined ? [c.oldPath, c.path] : [c.path]))
    .filter((p) => isGateConfigPath(p));
}

async function filterUnignoredPaths(
  worktreePath: string,
  relPaths: readonly string[],
): Promise<readonly string[]> {
  if (relPaths.length === 0) return [];
  const checkArgs = ['-c', 'core.quotepath=false', 'check-ignore', '--', ...relPaths];
  const res = await runGit(worktreePath, checkArgs, {
    allowFailure: true,
  });
  if (res.exitCode !== 0 && res.exitCode !== 1) {
    throw new GitCommandError(worktreePath, checkArgs, res.stderr);
  }
  const ignored = new Set(
    res.stdout
      .split(/\r?\n/)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
  );
  return relPaths.filter((p) => !ignored.has(p));
}

/**
 * Stages all changes in the disposable worktree and creates an immutable commit object via
 * `git write-tree` + `git commit-tree` with explicit parent `expectedHead` and
 * `core.hooksPath=/dev/null` (daemon-only, zero repository hooks executed).
 */
export async function createCandidateCommit(input: {
  readonly worktreePath: string;
  readonly expectedHead: string;
  readonly message: string;
}): Promise<string> {
  const hydratedPaths = readHydratedNodeModulesPathsSync(input.worktreePath);
  // Only pass `:(exclude)` pathspecs for hydrated paths NOT already covered by `.gitignore`:
  // Git fails `git add` when an explicit `:(exclude)` pathspec names an ignored path, while
  // unignored hydrated `node_modules` must still be excluded before staging to avoid bloat/commits.
  const unignoredHydrated = await filterUnignoredPaths(input.worktreePath, hydratedPaths);
  const addArgs =
    unignoredHydrated.length > 0
      ? [
          '-c',
          'core.hooksPath=/dev/null',
          'add',
          '-A',
          '--',
          '.',
          ...unignoredHydrated.map((p) => `:(exclude)${p}`),
        ]
      : ['-c', 'core.hooksPath=/dev/null', 'add', '-A'];
  await runGit(input.worktreePath, addArgs);
  if (hydratedPaths.length > 0) {
    // Defense-in-depth: guarantee no hydrated node_modules path can ever enter the staged tree.
    const stagedHydrated = await runGit(
      input.worktreePath,
      [
        '-c',
        'core.hooksPath=/dev/null',
        'diff',
        '--cached',
        '--name-only',
        '-z',
        '--',
        ...hydratedPaths,
      ],
      { allowFailure: true },
    );
    if (stagedHydrated.stdout.length > 0) {
      await runGit(input.worktreePath, [
        '-c',
        'core.hooksPath=/dev/null',
        'reset',
        '--',
        ...hydratedPaths,
      ]);
    }
  }
  const treeRes = await runGit(input.worktreePath, [
    '-c',
    'core.hooksPath=/dev/null',
    'write-tree',
  ]);
  const treeSha = treeRes.stdout.trim();
  if (treeSha.length === 0) {
    throw new Error('git write-tree returned empty tree SHA');
  }

  const commitRes = await runGit(
    input.worktreePath,
    [
      '-c',
      'core.hooksPath=/dev/null',
      'commit-tree',
      treeSha,
      '-p',
      input.expectedHead,
      '-m',
      input.message,
    ],
    {
      env: {
        GIT_AUTHOR_NAME: 'MemoryBox Orchestrator',
        GIT_AUTHOR_EMAIL: 'orchestrator@memorybox.local',
        GIT_COMMITTER_NAME: 'MemoryBox Orchestrator',
        GIT_COMMITTER_EMAIL: 'orchestrator@memorybox.local',
      },
    },
  );
  const commitSha = commitRes.stdout.trim();
  if (!/^[0-9a-f]{40}$/i.test(commitSha)) {
    throw new Error(`Unexpected candidate commit SHA from git commit-tree: "${commitSha}"`);
  }
  return commitSha;
}

/**
 * Conditionally updates a non-main orchestrator ref (`refs/orchestrator/*` or `refs/heads/orch/*`)
 * via `git update-ref` compare-and-swap (SEC-010) with `core.hooksPath=/dev/null`.
 * Strictly forbids touching `refs/heads/main` or `refs/heads/master`.
 */
export async function updateRefConditional(input: {
  readonly repoPath: string;
  readonly targetRef: string;
  readonly candidateCommit: string;
  readonly expectedHead: string;
  readonly refExisted: boolean;
}): Promise<void> {
  if (
    !input.targetRef.startsWith('refs/orchestrator/') &&
    !input.targetRef.startsWith('refs/heads/orch/')
  ) {
    throw new Error(
      `Refusing to update non-orchestrator ref "${input.targetRef}" (must start with refs/orchestrator/ or refs/heads/orch/)`,
    );
  }

  const oldValue = input.refExisted ? input.expectedHead : ZERO_GIT_OID;
  await runGit(input.repoPath, [
    '-c',
    'core.hooksPath=/dev/null',
    'update-ref',
    input.targetRef,
    input.candidateCommit,
    oldValue,
  ]);
}

export async function hasGitRemote(repoPath: string, remoteName = 'origin'): Promise<boolean> {
  try {
    const configText = await fs.readFile(path.join(repoPath, '.git', 'config'), 'utf8');
    if (!configText.includes(`[remote "${remoteName}"]`)) {
      return false;
    }
  } catch {
    // Bare repo or linked worktree: fall back to git CLI
  }
  const res = await runGit(repoPath, ['remote', 'get-url', remoteName], { allowFailure: true });
  return res.exitCode === 0 && res.stdout.trim().length > 0;
}

/**
 * Pushes an orchestrator branch (`orch/*` ONLY) to the configured remote outside the sandbox,
 * with `core.hooksPath=/dev/null` and strictly WITHOUT `--force` (`SEC-010`).
 */
export async function pushOrchBranch(input: {
  readonly repoPath: string;
  readonly branchName: string;
  readonly remoteName?: string;
}): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const { repoPath, branchName, remoteName = 'origin' } = input;
  if (!branchName.startsWith('orch/') || branchName.includes('..') || /\s/.test(branchName)) {
    throw new Error(
      `Refusing to push non-orchestrator branch "${branchName}" (must start with "orch/")`,
    );
  }
  const refspec = `refs/heads/${branchName}:refs/heads/${branchName}`;
  const res = await runGit(repoPath, [
    '-c',
    'core.hooksPath=/dev/null',
    'push',
    remoteName,
    refspec,
  ]);
  return { stdout: res.stdout, stderr: res.stderr };
}

/**
 * Collects the consolidated diff between `baseSha` and `headSha` across committed cards.
 */
export async function collectCommitRangeDiff(
  repoPath: string,
  baseSha: string,
  headSha: string,
): Promise<CollectedWorktreeChanges> {
  const diffNameStatus = await runGit(repoPath, [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--name-status',
    '-M',
    '-z',
    baseSha,
    headSha,
    '--',
  ]);
  const changes: WorktreeFileChange[] = [];
  const tokens = diffNameStatus.stdout.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const code = tokens[i];
    if (code === undefined || code.length === 0) {
      i += 1;
      continue;
    }
    if (code.startsWith('R') || code.startsWith('C')) {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      if (oldPath !== undefined && newPath !== undefined) {
        changes.push({ path: newPath, oldPath, status: 'renamed' });
      }
      i += 3;
    } else {
      const filePath = tokens[i + 1];
      if (filePath !== undefined) {
        const status: FileChangeStatus =
          code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified';
        changes.push({ path: filePath, status });
      }
      i += 2;
    }
  }

  const diffTracked = await runGit(repoPath, [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--binary',
    '--full-index',
    '--ignore-submodules=none',
    baseSha,
    headSha,
    '--',
  ]);
  return {
    changes,
    diffRedacted: redactText(diffTracked.stdout).redacted,
    diffHash: computeDiffHash(diffTracked.stdout),
  };
}

/** Linked worktrees and symlinked checkouts of a repository share the same lock inode. */
export async function withRepositoryIntegrationLock<T>(
  repoPath: string,
  integrate: () => Promise<T>,
): Promise<T> {
  const common = (
    await runGit(repoPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  ).stdout.trim();
  const directory = await fs.realpath(common);
  const handle = await fs.open(
    path.join(directory, 'memorybox-integration.lock'),
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    while (!tryExclusiveFileLock(handle.fd)) await delay(50);
    return await integrate();
  } finally {
    await handle.close();
  }
}

/** Lift an accepted patch over disjoint upstream changes. Overlap requires a fresh review. */
export async function rebaseDisjointCandidate(input: {
  readonly worktreePath: string;
  readonly baseSha: string;
  readonly expectedHead: string;
  readonly candidateCommit: string;
  readonly changedPaths: readonly string[];
}): Promise<boolean> {
  const { worktreePath, baseSha, expectedHead, candidateCommit, changedPaths } = input;
  const ancestry = await runGit(
    worktreePath,
    ['merge-base', '--is-ancestor', baseSha, expectedHead],
    {
      allowFailure: true,
    },
  );
  if (ancestry.exitCode === 1) return false;
  if (ancestry.exitCode !== 0) {
    throw new GitCommandError(worktreePath, ['merge-base', '--is-ancestor'], ancestry.stderr);
  }
  const upstream = (
    await runGit(worktreePath, [
      'diff',
      '--no-ext-diff',
      '--name-only',
      '--no-renames',
      '-z',
      baseSha,
      expectedHead,
    ])
  ).stdout
    .split('\0')
    .filter(Boolean);
  if (
    upstream.some(
      (file) => isGateConfigPath(file) || isAgentInstructionPath(file) || isProtectedTestPath(file),
    )
  ) {
    return false;
  }
  if (
    changedPaths.some((file) =>
      upstream.some(
        (other) => file === other || file.startsWith(other + '/') || other.startsWith(file + '/'),
      ),
    )
  )
    return false;
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-integration-index-'));
  try {
    // The temporary index performs the three-way tree composition without checkout
    // filters, hooks, or changes to the reviewed worktree until composition succeeds.
    const options = { env: { GIT_INDEX_FILE: path.join(temporary, 'index') } };
    await runGit(
      worktreePath,
      ['read-tree', '-i', '-m', baseSha, expectedHead, candidateCommit],
      options,
    );
    const merged = (await runGit(worktreePath, ['write-tree'], options)).stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(merged)) throw new Error('Unexpected rebased Git tree');
    await runGit(worktreePath, ['reset', '--hard', expectedHead]);
    await runGit(worktreePath, ['read-tree', '--reset', '-u', merged]);
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
  return true;
}
