import { execFile } from 'node:child_process';
import * as path from 'node:path';

export const LOCAL_HANDOFF_REL_PATH = '.memorybox/HANDOFF.local.md';
export const LOCAL_CHECKS_REL_PATH = '.memorybox/last-checks.local.json';
export const DEFAULT_GIT_EXCLUDE_ENTRIES = [LOCAL_HANDOFF_REL_PATH, LOCAL_CHECKS_REL_PATH] as const;

export const DEFAULT_GIT_TIMEOUT_MS = 3_000;
export const DEFAULT_GIT_MAX_BUFFER_BYTES = 1024 * 1024;

export interface GitCommandOptions {
  readonly timeoutMs?: number;
  readonly maxBufferBytes?: number;
}

export type GitCommandResult =
  { readonly ok: true; readonly stdout: string } | { readonly ok: false; readonly error: Error };

/**
 * Executes git directly via execFile (never through a shell) with strict timeout,
 * bounded output buffer, non-interactive prompts disabled, and C locale for
 * deterministic parsing.
 */
export function runGitCommand(
  cwd: string,
  args: readonly string[],
  options: GitCommandOptions = {},
): Promise<GitCommandResult> {
  const timeout = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const maxBuffer = options.maxBufferBytes ?? DEFAULT_GIT_MAX_BUFFER_BYTES;

  return new Promise<GitCommandResult>((resolve) => {
    execFile(
      'git',
      [...args],
      {
        cwd,
        timeout,
        maxBuffer,
        encoding: 'utf8',
        windowsHide: true,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          LC_ALL: 'C',
        },
      },
      (error, stdout) => {
        if (error !== null) {
          resolve({ ok: false, error });
          return;
        }
        resolve({ ok: true, stdout });
      },
    );
  });
}

/**
 * Resolves the absolute Git common directory for repoPath, or null if repoPath
 * is not inside a Git working tree.
 */
export async function resolveGitCommonDir(
  repoPath: string,
  options: GitCommandOptions = {},
): Promise<string | null> {
  const resolvedRepo = path.resolve(repoPath);
  const inside = await runGitCommand(resolvedRepo, ['rev-parse', '--is-inside-work-tree'], options);
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return null;
  }

  const commonDir = await runGitCommand(resolvedRepo, ['rev-parse', '--git-common-dir'], options);
  if (!commonDir.ok) {
    return null;
  }

  const rawDir = commonDir.stdout.trim();
  if (rawDir.length === 0) {
    return null;
  }

  return path.resolve(resolvedRepo, rawDir);
}
