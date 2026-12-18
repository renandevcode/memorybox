import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { err, ok, type Result } from '@memorybox/core';
import { z } from 'zod';
import {
  PLACEHOLDER_HEAD_SHA,
  type HandoffMetadataProvider,
  type RepoHandoffMetadata,
} from '../repo-context.js';
import { truncateText } from '../token-budget.js';
import { HandoffError } from './errors.js';
import {
  DEFAULT_GIT_EXCLUDE_ENTRIES,
  DEFAULT_GIT_MAX_BUFFER_BYTES,
  DEFAULT_GIT_TIMEOUT_MS,
  LOCAL_CHECKS_REL_PATH,
  resolveGitCommonDir,
  runGitCommand,
} from './git-exec.js';
import { ensureGitInfoExclude } from './local-file.js';

export const MAX_DIFF_STAT_CHARS = 2_000;
export const MAX_MODIFIED_FILES = 200;
export const MAX_FAILING_CHECKS = 10;
export const MAX_FAILING_CHECK_CHARS = 200;

const COMMIT_SHA_REGEX = /^[0-9a-f]{7,40}$/i;
const IGNORED_LOCAL_PATHS = new Set<string>(DEFAULT_GIT_EXCLUDE_ENTRIES);

const LocalChecksFileSchema = z.object({
  updated_at: z.string().optional(),
  head_sha: z.string().optional(),
  failing_checks: z.array(z.string()),
});

export interface GitHandoffExtractorOptions {
  readonly timeoutMs?: number;
  readonly maxBufferBytes?: number;
  readonly maxDiffStatChars?: number;
  readonly maxModifiedFiles?: number;
}

export interface DetailedRepoHandoffMetadata {
  readonly isGitRepo: boolean;
  readonly gitCommonDir: string | null;
  readonly hasHead: boolean;
  readonly metadata: RepoHandoffMetadata;
}

/**
 * Parses NUL-terminated output of `git status --porcelain=v1 -uall -z`.
 * Handles staged, unstaged, untracked, spaces, UTF-8 accents (PT-BR), and
 * rename/copy entries (`R  new\0old\0`) deterministically without shell quoting.
 */
export function parsePorcelainZStatus(stdout: string, maxFiles = MAX_MODIFIED_FILES): string[] {
  const tokens = stdout.split('\0');
  const seen = new Set<string>();

  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (entry === undefined || entry.length < 4) {
      continue;
    }

    const x = entry[0];
    const y = entry[1];
    const rawPath = entry.slice(3).replace(/\\/g, '/').replace(/\/+$/, '');

    if (rawPath.length > 0 && !IGNORED_LOCAL_PATHS.has(rawPath)) {
      seen.add(rawPath);
    }

    // Rename ('R') or Copy ('C') entries are followed by an extra NUL-terminated source path.
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1;
    }
  }

  return [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, maxFiles);
}

/**
 * Reads optional local failing test/build checks captured by deterministic hooks
 * at `.memorybox/last-checks.local.json`. Missing or malformed files fall back cleanly to [].
 */
export async function readLocalFailingChecks(repoPath: string): Promise<string[]> {
  const filePath = path.join(path.resolve(repoPath), LOCAL_CHECKS_REL_PATH);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsedJson: unknown = JSON.parse(raw);
    const parsed = LocalChecksFileSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return [];
    }

    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const entry of parsed.data.failing_checks) {
      const normalized = truncateText(entry.replace(/\s+/g, ' ').trim(), MAX_FAILING_CHECK_CHARS);
      if (normalized.length > 0 && !seen.has(normalized)) {
        seen.add(normalized);
        deduped.push(normalized);
        if (deduped.length >= MAX_FAILING_CHECKS) {
          break;
        }
      }
    }
    return deduped;
  } catch {
    return [];
  }
}

/**
 * Atomically records local test/build failing checks for deterministic passive handoff
 * (ready for Task 1.7 session/test hooks), ensuring `.git/info/exclude` is updated first.
 */
export async function writeLocalCheckStatus(
  repoPath: string,
  failingChecks: readonly string[],
  headSha?: string,
): Promise<Result<string, HandoffError>> {
  const resolvedRepo = path.resolve(repoPath);
  const excludeResult = await ensureGitInfoExclude(resolvedRepo);
  if (!excludeResult.ok) {
    return excludeResult;
  }

  const normalizedChecks: string[] = [];
  const seen = new Set<string>();
  for (const check of failingChecks) {
    const cleaned = truncateText(check.replace(/\s+/g, ' ').trim(), MAX_FAILING_CHECK_CHARS);
    if (cleaned.length > 0 && !seen.has(cleaned)) {
      seen.add(cleaned);
      normalizedChecks.push(cleaned);
      if (normalizedChecks.length >= MAX_FAILING_CHECKS) {
        break;
      }
    }
  }

  const filePath = path.join(resolvedRepo, LOCAL_CHECKS_REL_PATH);
  const dir = path.dirname(filePath);
  const payload = `${JSON.stringify(
    {
      updated_at: new Date().toISOString(),
      ...(headSha !== undefined ? { head_sha: headSha } : {}),
      failing_checks: normalizedChecks,
    },
    null,
    2,
  )}\n`;

  const tmpPath = path.join(
    dir,
    `.last-checks.local.json.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );

  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmpPath, filePath);
    return ok(filePath);
  } catch (cause) {
    await fs.rm(tmpPath, { force: true }).catch(() => {
      // Ignore cleanup failure while preserving original I/O error.
    });
    return err(
      new HandoffError('HANDOFF_FILE_IO_ERROR', `Failed to write "${filePath}"`, { cause }),
    );
  }
}

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Deterministic Git metadata extractor implementing HandoffMetadataProvider.
 * Never depends on an LLM or shell interpolation (Invariant 10).
 */
export class GitHandoffMetadataProvider implements HandoffMetadataProvider {
  private readonly timeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly maxDiffStatChars: number;
  private readonly maxModifiedFiles: number;

  public constructor(options: GitHandoffExtractorOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
    this.maxBufferBytes = options.maxBufferBytes ?? DEFAULT_GIT_MAX_BUFFER_BYTES;
    this.maxDiffStatChars = options.maxDiffStatChars ?? MAX_DIFF_STAT_CHARS;
    this.maxModifiedFiles = options.maxModifiedFiles ?? MAX_MODIFIED_FILES;
  }

  public async extractDetailed(repoPath: string | null): Promise<DetailedRepoHandoffMetadata> {
    if (repoPath === null || repoPath.trim().length === 0) {
      return {
        isGitRepo: false,
        gitCommonDir: null,
        hasHead: false,
        metadata: {
          branch: 'unknown',
          head_sha: PLACEHOLDER_HEAD_SHA,
          diff_stat: '',
          modified_files: [],
          failing_checks: [],
        },
      };
    }

    const resolvedRepo = path.resolve(repoPath);
    if (!(await isExistingDirectory(resolvedRepo))) {
      return {
        isGitRepo: false,
        gitCommonDir: null,
        hasHead: false,
        metadata: {
          branch: 'unknown',
          head_sha: PLACEHOLDER_HEAD_SHA,
          diff_stat: '',
          modified_files: [],
          failing_checks: [],
        },
      };
    }

    const cmdOptions = {
      timeoutMs: this.timeoutMs,
      maxBufferBytes: this.maxBufferBytes,
    };

    const [gitCommonDir, failingChecks] = await Promise.all([
      resolveGitCommonDir(resolvedRepo, cmdOptions),
      readLocalFailingChecks(resolvedRepo),
    ]);

    if (gitCommonDir === null) {
      return {
        isGitRepo: false,
        gitCommonDir: null,
        hasHead: false,
        metadata: {
          branch: 'unknown',
          head_sha: PLACEHOLDER_HEAD_SHA,
          diff_stat: '',
          modified_files: [],
          failing_checks: failingChecks,
        },
      };
    }

    const [headResult, branchResult, statusResult] = await Promise.all([
      runGitCommand(resolvedRepo, ['rev-parse', 'HEAD'], cmdOptions),
      runGitCommand(resolvedRepo, ['symbolic-ref', '--short', 'HEAD'], cmdOptions),
      runGitCommand(resolvedRepo, ['status', '--porcelain=v1', '-uall', '-z'], cmdOptions),
    ]);

    const rawHead = headResult.ok ? headResult.stdout.trim() : '';
    const hasHead = COMMIT_SHA_REGEX.test(rawHead);
    const headSha = hasHead ? rawHead.toLowerCase() : PLACEHOLDER_HEAD_SHA;

    const rawBranch = branchResult.ok ? branchResult.stdout.trim() : '';
    const branch =
      rawBranch.length > 0 ? rawBranch : hasHead ? `detached@${headSha.slice(0, 7)}` : 'HEAD';

    // When HEAD exists, `git diff HEAD --stat` captures both staged and unstaged tracked changes.
    // On an unborn HEAD (no commits yet), fall back cleanly to `git diff --cached --stat`.
    const diffArgs = hasHead
      ? ['diff', 'HEAD', '--stat', '--no-color']
      : ['diff', '--cached', '--stat', '--no-color'];
    const diffResult = await runGitCommand(resolvedRepo, diffArgs, cmdOptions);
    const rawDiffStat = diffResult.ok ? diffResult.stdout.replace(/\r\n/g, '\n').trimEnd() : '';
    const diffStat =
      rawDiffStat.length > this.maxDiffStatChars
        ? `${rawDiffStat.slice(0, Math.max(0, this.maxDiffStatChars - 14))}\n...[truncated]`
        : rawDiffStat;

    const modifiedFiles = statusResult.ok
      ? parsePorcelainZStatus(statusResult.stdout, this.maxModifiedFiles)
      : [];

    return {
      isGitRepo: true,
      gitCommonDir,
      hasHead,
      metadata: {
        branch,
        head_sha: headSha,
        diff_stat: diffStat,
        modified_files: modifiedFiles,
        failing_checks: failingChecks,
      },
    };
  }

  public async extract(repoPath: string | null): Promise<RepoHandoffMetadata> {
    const detailed = await this.extractDetailed(repoPath);
    return detailed.metadata;
  }
}
