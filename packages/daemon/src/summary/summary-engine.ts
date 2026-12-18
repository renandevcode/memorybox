import * as path from 'node:path';
import {
  SUMMARY_DEFAULT_LIMIT,
  SUMMARY_DEFAULT_MAX_COMMITS,
  err,
  ok,
  type CliSummaryOutput,
  type Result,
  type Scope,
  type StaleReason,
  type SummaryApprovedItem,
  type SummaryCommit,
} from '@memorybox/core';
import type { LocalStorage } from '@memorybox/storage-local';
import { DaemonError } from '../errors.js';
import type { GitCommandOptions } from '../handoff/git-exec.js';
import { deriveRepoId } from '../repo-context.js';
import { extractGitEvidence } from './git-evidence.js';

/**
 * Deterministically links memory items to commits in the window whenever `item.commit_sha`
 * matches a commit's full SHA or unique prefix (`>= 7` hex chars).
 */
export function matchApprovedItemsWithCommits<T extends SummaryApprovedItem>(
  items: readonly T[],
  commits: readonly SummaryCommit[],
): T[] {
  if (items.length === 0 || commits.length === 0) {
    return items.map((item) => ({ ...item, matched_commit_shas: [] }));
  }

  return items.map((item) => {
    if (item.commit_sha === null) {
      return { ...item, matched_commit_shas: [] };
    }
    const target = item.commit_sha.toLowerCase();
    const matched: string[] = [];
    for (const commit of commits) {
      const sha = commit.sha.toLowerCase();
      if (sha === target || sha.startsWith(target) || target.startsWith(sha)) {
        matched.push(commit.short_sha);
      }
    }
    return {
      ...item,
      matched_commit_shas: matched,
    };
  });
}

export interface LocalSprintSummaryOptions {
  readonly storage: LocalStorage;
  readonly repoPath: string;
  readonly since: string;
  readonly until: string;
  readonly projectId?: string | null;
  readonly scopes: readonly Scope[];
  readonly tenantId?: string | null;
  readonly allowedProjectIds?: readonly string[] | null;
  readonly includeGlobalPersonal?: boolean;
  readonly maxCommits?: number;
  readonly limit?: number;
  readonly stale?: boolean;
  readonly staleReason?: StaleReason;
  readonly staleMessage?: string;
  readonly gitOptions?: GitCommandOptions;
  readonly now?: () => Date;
}

/**
 * Generates a deterministic, zero-LLM local sprint evidence summary combining:
 *   1. Git commits, `Co-authored-by` trailers, PR refs, and verifiable remote URLs
 *   2. Active approved decisions/gotchas/constraints in `[since, until]`
 *   3. Local `memory_review_audit` activity in `[since, until]`
 *   4. `memory_receipts` counts/token statistics in `[since, until]`
 */
export async function generateLocalSprintSummary(
  options: LocalSprintSummaryOptions,
): Promise<Result<CliSummaryOutput, DaemonError>> {
  const now = options.now ?? (() => new Date());
  const resolvedRepo = path.resolve(options.repoPath);
  const repoId = deriveRepoId(resolvedRepo);
  const effectiveProjectId = options.projectId !== undefined ? options.projectId : repoId;
  const limit = options.limit ?? SUMMARY_DEFAULT_LIMIT;
  const maxCommits = options.maxCommits ?? SUMMARY_DEFAULT_MAX_COMMITS;
  const includeGlobalPersonal = options.includeGlobalPersonal ?? true;

  const git = await extractGitEvidence({
    repoPath: resolvedRepo,
    since: options.since,
    until: options.until,
    maxCommits,
    gitOptions: options.gitOptions,
  });

  const approvedRes = options.storage.listApprovedItemsInWindow({
    scopes: options.scopes,
    tenantId: options.tenantId,
    projectId: effectiveProjectId,
    allowedProjectIds: options.allowedProjectIds,
    includeGlobalPersonal,
    since: options.since,
    until: options.until,
    limit,
  });
  if (!approvedRes.ok) {
    return err(
      new DaemonError('STORAGE_ERROR', approvedRes.error.message, {
        cause: approvedRes.error,
      }),
    );
  }

  const auditRes = options.storage.listReviewAuditEventsInWindow({
    scopes: options.scopes,
    tenantId: options.tenantId,
    projectId: effectiveProjectId,
    allowedProjectIds: options.allowedProjectIds,
    includeGlobalPersonal,
    since: options.since,
    until: options.until,
    limit,
  });
  if (!auditRes.ok) {
    return err(
      new DaemonError('STORAGE_ERROR', auditRes.error.message, {
        cause: auditRes.error,
      }),
    );
  }

  const receiptsRes = options.storage.summarizeMemoryReceiptsInWindow({
    repoId,
    allowedRepoIds: options.allowedProjectIds,
    since: options.since,
    until: options.until,
  });
  if (!receiptsRes.ok) {
    return err(
      new DaemonError('STORAGE_ERROR', receiptsRes.error.message, {
        cause: receiptsRes.error,
      }),
    );
  }

  const linkedApprovedItems = matchApprovedItemsWithCommits(approvedRes.value.items, git.commits);

  return ok({
    as_of: now().toISOString(),
    repo_id: repoId,
    project_id: effectiveProjectId,
    since: options.since,
    until: options.until,
    stale: options.stale ?? false,
    ...(options.staleReason !== undefined ? { stale_reason: options.staleReason } : {}),
    ...(options.staleMessage !== undefined ? { stale_message: options.staleMessage } : {}),
    git,
    approved_items: linkedApprovedItems,
    approved_items_truncated: approvedRes.value.truncated,
    review_audit_stats: auditRes.value.stats,
    review_audit_events: [...auditRes.value.events],
    receipt_stats: receiptsRes.value,
  });
}
