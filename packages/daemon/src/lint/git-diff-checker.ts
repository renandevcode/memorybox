import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { CommitShaSchema } from '@memorybox/core';
import { runGitCommand, type GitCommandOptions } from '../handoff/git-exec.js';

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolves the canonical Git repository top-level directory using `execFile('git', ...)`,
 * or returns `null` if `repoPath` is not inside a Git working tree.
 */
export async function resolveGitRepoRoot(
  repoPath: string,
  options: GitCommandOptions = {},
): Promise<string | null> {
  const resolved = path.resolve(repoPath);
  if (!(await isExistingDirectory(resolved))) {
    return null;
  }

  const inside = await runGitCommand(resolved, ['rev-parse', '--is-inside-work-tree'], options);
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return null;
  }

  const topLevel = await runGitCommand(resolved, ['rev-parse', '--show-toplevel'], options);
  if (!topLevel.ok) {
    return null;
  }

  const rawTop = topLevel.stdout.trim();
  if (rawTop.length === 0) {
    return null;
  }

  return path.resolve(rawTop);
}

/**
 * Resolves the current `HEAD` commit SHA in lowercase hex, or returns `null`
 * if the directory is not a Git repository or has an unborn HEAD (no commits yet).
 */
export async function resolveGitHeadSha(
  repoPath: string,
  options: GitCommandOptions = {},
): Promise<string | null> {
  const resolved = path.resolve(repoPath);
  if (!(await isExistingDirectory(resolved))) {
    return null;
  }

  const head = await runGitCommand(resolved, ['rev-parse', '--verify', 'HEAD'], options);
  if (!head.ok) {
    return null;
  }

  const trimmed = head.stdout.trim().toLowerCase();
  return CommitShaSchema.safeParse(trimmed).success ? trimmed : null;
}

/**
 * Checks whether `commitSha` exists as a commit object in the local Git repository
 * (returns `false` for shallow-clone missing commits or unknown SHAs without throwing).
 */
export async function checkGitCommitExists(
  gitRoot: string,
  commitSha: string,
  options: GitCommandOptions = {},
): Promise<boolean> {
  if (!CommitShaSchema.safeParse(commitSha).success) {
    return false;
  }

  const check = await runGitCommand(gitRoot, ['cat-file', '-e', `${commitSha}^{commit}`], options);
  return check.ok;
}

/**
 * Lists paths within `safePaths` that were modified, added, deleted, or renamed
 * between `commitSha` and `HEAD` (or working tree if `includeWorkingTree` is true).
 * Uses `--no-renames` and `-z` so deletions, renames, spaces, and PT-BR UTF-8 paths
 * are detected deterministically without shell quoting.
 */
export async function getChangedPathsSinceCommit(
  gitRoot: string,
  commitSha: string,
  safePaths: readonly string[],
  includeWorkingTree = false,
  options: GitCommandOptions = {},
): Promise<string[] | null> {
  if (safePaths.length === 0) {
    return [];
  }

  if (!CommitShaSchema.safeParse(commitSha).success) {
    return null;
  }

  const args = includeWorkingTree
    ? ['diff', '--name-only', '-z', '--no-renames', commitSha, '--', ...safePaths]
    : ['diff', '--name-only', '-z', '--no-renames', commitSha, 'HEAD', '--', ...safePaths];

  const diffResult = await runGitCommand(gitRoot, args, options);
  if (!diffResult.ok) {
    return null;
  }

  const changed = new Set<string>();
  for (const rawEntry of diffResult.stdout.split('\0')) {
    const normalized = rawEntry.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normalized.length > 0) {
      changed.add(normalized);
    }
  }

  return [...changed].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
