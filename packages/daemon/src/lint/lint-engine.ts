import * as path from 'node:path';
import {
  LintRepoOutputSchema,
  err,
  ok,
  type EpistemicType,
  type LintFinding,
  type LintFindingCode,
  type LintRepoOutput,
  type Result,
  type Scope,
} from '@memorybox/core';
import type { LocalStorage } from '@memorybox/storage-local';
import { DaemonError } from '../errors.js';
import type { GitCommandOptions } from '../handoff/git-exec.js';
import { deriveRepoId } from '../repo-context.js';
import {
  checkGitCommitExists,
  getChangedPathsSinceCommit,
  resolveGitHeadSha,
  resolveGitRepoRoot,
} from './git-diff-checker.js';
import { validateRelatedPath } from './path-validator.js';

export const DEFAULT_LINT_COMMIT_EPISTEMIC_TYPES: readonly EpistemicType[] = ['gotcha', 'decision'];

export interface LintRepositoryOptions {
  readonly storage: LocalStorage;
  readonly repoPath: string;
  readonly projectId?: string;
  readonly scopes: readonly Scope[];
  readonly tenantId?: string | null;
  readonly allowedProjectIds?: readonly string[] | null;
  readonly epistemicTypes?: readonly EpistemicType[];
  readonly allTypes?: boolean;
  readonly includeGlobalPersonal?: boolean;
  readonly includeWorkingTree?: boolean;
  readonly now?: Date;
  readonly gitOptions?: GitCommandOptions;
}

const FINDING_CODE_ORDER: Readonly<Record<LintFindingCode, number>> = {
  invalid_related_path: 1,
  stale_related_paths: 2,
  expired_valid_to: 3,
  unknown_commit_sha: 4,
  not_a_git_repo: 5,
  unborn_head: 6,
};

function compareFindings(a: LintFinding, b: LintFinding): number {
  if (a.severity !== b.severity) {
    return a.severity === 'error' ? -1 : 1;
  }
  const codeDiff = FINDING_CODE_ORDER[a.code] - FINDING_CODE_ORDER[b.code];
  if (codeDiff !== 0) {
    return codeDiff;
  }
  const aId = a.item_id ?? '';
  const bId = b.item_id ?? '';
  if (aId !== bId) {
    return aId < bId ? -1 : 1;
  }
  return a.message < b.message ? -1 : a.message > b.message ? 1 : 0;
}

/**
 * Read-only commit-verified context lint engine.
 * Evaluates active memory items for:
 *  1. `expired_valid_to`: active items whose `valid_to` timestamp is already in the past.
 *  2. `invalid_related_path`: path traversal, absolute paths, symlink escapes, or Git flag injection.
 *  3. `stale_related_paths`: gotchas/decisions (or custom types) whose `related_paths` were
 *     modified, deleted, or renamed in Git between `commit_sha` and `HEAD`.
 *  4. `unknown_commit_sha` / `not_a_git_repo` / `unborn_head`: clean warnings without crashing.
 *
 * Never mutates Markdown files, SQLite rows, or Git working tree.
 */
export async function lintRepositoryMemory(
  options: LintRepositoryOptions,
): Promise<Result<LintRepoOutput, DaemonError>> {
  const nowDate = options.now ?? new Date();
  const nowIso = nowDate.toISOString();
  const nowMs = nowDate.getTime();

  const resolvedRepoPath = path.resolve(options.repoPath);
  const repoId = options.projectId ?? deriveRepoId(resolvedRepoPath);

  const explicitTypeFilter =
    options.epistemicTypes !== undefined && options.epistemicTypes.length > 0
      ? [...new Set(options.epistemicTypes)]
      : undefined;

  const commitCheckTypes = new Set<EpistemicType>(
    options.allTypes === true
      ? ['observation', 'proposal', 'decision', 'constraint', 'gotcha']
      : (explicitTypeFilter ?? DEFAULT_LINT_COMMIT_EPISTEMIC_TYPES),
  );

  // When explicit --types are provided, restrict DB query to those types; otherwise fetch all active
  // items for the repo so expired `valid_to` and unsafe `related_paths` are caught across all active items.
  const activeItemsResult = options.storage.listActiveItemsForLint({
    scopes: options.scopes,
    tenantId: options.tenantId,
    projectId: repoId,
    allowedProjectIds: options.allowedProjectIds,
    includeGlobalPersonal: options.includeGlobalPersonal ?? false,
    epistemicTypes: explicitTypeFilter,
  });

  if (!activeItemsResult.ok) {
    return err(
      new DaemonError('STORAGE_ERROR', activeItemsResult.error.message, {
        cause: activeItemsResult.error,
      }),
    );
  }

  const activeItems = activeItemsResult.value;
  const findings: LintFinding[] = [];

  const gitRoot = await resolveGitRepoRoot(resolvedRepoPath, options.gitOptions);
  const isGitRepo = gitRoot !== null;
  let headSha: string | null = null;

  if (!isGitRepo) {
    findings.push({
      code: 'not_a_git_repo',
      severity: 'warning',
      item_id: null,
      affected_paths: [],
      invalid_paths: [],
      message: `Directory "${resolvedRepoPath}" is not inside a Git repository; skipped commit-based drift checks`,
    });
  } else {
    headSha = await resolveGitHeadSha(gitRoot, options.gitOptions);
    if (headSha === null) {
      findings.push({
        code: 'unborn_head',
        severity: 'warning',
        item_id: null,
        affected_paths: [],
        invalid_paths: [],
        message: `Git repository "${gitRoot}" has no commits yet (unborn HEAD); skipped commit-based drift checks`,
      });
    }
  }

  const commitExistsCache = new Map<string, boolean>();
  const pathValidationRoot = gitRoot ?? resolvedRepoPath;

  for (const item of activeItems) {
    // 1. Check expired valid_to on active items
    if (item.valid_to !== null) {
      const validToMs = Date.parse(item.valid_to);
      if (!Number.isNaN(validToMs) && validToMs < nowMs) {
        findings.push({
          code: 'expired_valid_to',
          severity: 'error',
          item_id: item.id,
          scope: item.scope,
          epistemic_type: item.epistemic_type,
          title: item.title,
          commit_sha: item.commit_sha,
          valid_to: item.valid_to,
          affected_paths: [],
          invalid_paths: [],
          message: `Active ${item.epistemic_type} "${item.title}" expired at ${item.valid_to}`,
        });
      }
    }

    // 2. Validate related_paths against traversal / absolute paths / symlink escapes / Git flags
    const safePaths: string[] = [];
    const invalidPaths: string[] = [];
    const invalidReasons: string[] = [];

    for (const rawPath of item.related_paths) {
      const validation = await validateRelatedPath(rawPath, pathValidationRoot);
      if (validation.valid) {
        if (!safePaths.includes(validation.normalizedPath)) {
          safePaths.push(validation.normalizedPath);
        }
      } else {
        invalidPaths.push(validation.sanitizedPath);
        invalidReasons.push(`${validation.sanitizedPath} (${validation.reason})`);
      }
    }

    if (invalidPaths.length > 0) {
      findings.push({
        code: 'invalid_related_path',
        severity: 'error',
        item_id: item.id,
        scope: item.scope,
        epistemic_type: item.epistemic_type,
        title: item.title,
        commit_sha: item.commit_sha,
        valid_to: item.valid_to,
        affected_paths: [],
        invalid_paths: invalidPaths,
        message: `Unsafe related_paths blocked before Git execution: ${invalidReasons.join('; ')}`,
      });
    }

    // 3. Commit-verified drift check for configured epistemic types (default: gotcha & decision)
    if (
      !commitCheckTypes.has(item.epistemic_type) ||
      item.commit_sha === null ||
      safePaths.length === 0 ||
      gitRoot === null ||
      headSha === null
    ) {
      continue;
    }

    const normalizedCommitSha = item.commit_sha.toLowerCase();
    let commitExists = commitExistsCache.get(normalizedCommitSha);
    if (commitExists === undefined) {
      commitExists = await checkGitCommitExists(gitRoot, normalizedCommitSha, options.gitOptions);
      commitExistsCache.set(normalizedCommitSha, commitExists);
    }

    if (!commitExists) {
      findings.push({
        code: 'unknown_commit_sha',
        severity: 'warning',
        item_id: item.id,
        scope: item.scope,
        epistemic_type: item.epistemic_type,
        title: item.title,
        commit_sha: item.commit_sha,
        valid_to: item.valid_to,
        affected_paths: [],
        invalid_paths: [],
        message: `Origin commit "${item.commit_sha}" not found in local Git history (shallow clone or rewritten history)`,
      });
      continue;
    }

    const includeWorkingTree = options.includeWorkingTree === true;
    if (!includeWorkingTree && normalizedCommitSha === headSha) {
      continue;
    }

    const changedPaths = await getChangedPathsSinceCommit(
      gitRoot,
      normalizedCommitSha,
      safePaths,
      includeWorkingTree,
      options.gitOptions,
    );

    if (changedPaths === null) {
      findings.push({
        code: 'unknown_commit_sha',
        severity: 'warning',
        item_id: item.id,
        scope: item.scope,
        epistemic_type: item.epistemic_type,
        title: item.title,
        commit_sha: item.commit_sha,
        valid_to: item.valid_to,
        affected_paths: [],
        invalid_paths: [],
        message: `Failed to compute Git diff from commit "${item.commit_sha}" to ${includeWorkingTree ? 'working tree' : 'HEAD'}`,
      });
      continue;
    }

    if (changedPaths.length > 0) {
      findings.push({
        code: 'stale_related_paths',
        severity: 'error',
        item_id: item.id,
        scope: item.scope,
        epistemic_type: item.epistemic_type,
        title: item.title,
        commit_sha: item.commit_sha,
        valid_to: item.valid_to,
        affected_paths: changedPaths,
        invalid_paths: [],
        message: `${changedPaths.length} related path(s) changed since commit ${item.commit_sha.slice(0, 7)}: ${changedPaths.join(', ')}`,
      });
    }
  }

  findings.sort(compareFindings);

  let staleCount = 0;
  let expiredCount = 0;
  let invalidPathCount = 0;
  let warningCount = 0;
  let errorCount = 0;

  for (const finding of findings) {
    if (finding.code === 'stale_related_paths') staleCount += 1;
    if (finding.code === 'expired_valid_to') expiredCount += 1;
    if (finding.code === 'invalid_related_path') invalidPathCount += 1;
    if (finding.severity === 'error') {
      errorCount += 1;
    } else {
      warningCount += 1;
    }
  }

  const reportCandidate: LintRepoOutput = {
    as_of: nowIso,
    repo_path: resolvedRepoPath,
    repo_id: repoId,
    is_git_repo: isGitRepo,
    git_root: gitRoot,
    head_sha: headSha,
    checked_items_count: activeItems.length,
    stale_count: staleCount,
    expired_count: expiredCount,
    invalid_path_count: invalidPathCount,
    warning_count: warningCount,
    error_count: errorCount,
    findings,
  };

  const validated = LintRepoOutputSchema.safeParse(reportCandidate);
  if (!validated.success) {
    return err(
      new DaemonError('INTERNAL_ERROR', 'Generated LintRepoOutput failed schema validation', {
        details: { issues: validated.error.issues },
      }),
    );
  }

  return ok(validated.data);
}
