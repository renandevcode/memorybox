import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { computeMemoryContentHash, generateUlid, type MemoryItem } from '@memorybox/core';
import { LocalStorage } from '@memorybox/storage-local';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildCommitUrl,
  buildPrUrl,
  deriveRepoId,
  extractGitEvidence,
  generateLocalSprintSummary,
  parseGitRemoteOrigin,
} from '../src/index.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(
  cwd: string,
  args: readonly string[],
  envExtra?: Record<string, string>,
): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
      ...envExtra,
    },
  });
  return stdout.trim();
}

async function initTempGitRepo(remoteUrl?: string): Promise<string> {
  const dir = await createTempDir('mb-summary-git-');
  await git(dir, ['init', '-b', 'main']);
  await git(dir, ['config', 'user.name', 'Renan Dev']);
  await git(dir, ['config', 'user.email', 'renan@example.com']);
  if (remoteUrl !== undefined) {
    await git(dir, ['remote', 'add', 'origin', remoteUrl]);
  }
  return dir;
}

async function makeCommit(
  repoDir: string,
  fileName: string,
  content: string,
  message: string,
  isoDate: string,
): Promise<string> {
  await fs.writeFile(path.join(repoDir, fileName), content, 'utf8');
  await git(repoDir, ['add', fileName]);
  await git(repoDir, ['commit', '-m', message], {
    GIT_AUTHOR_DATE: isoDate,
    GIT_COMMITTER_DATE: isoDate,
  });
  return git(repoDir, ['rev-parse', 'HEAD']);
}

function buildItem(
  overrides: Partial<MemoryItem> &
    Pick<MemoryItem, 'title' | 'summary' | 'body_md' | 'scope' | 'epistemic_type' | 'lifecycle'>,
): MemoryItem {
  const now = overrides.valid_from ?? '2026-12-10T10:00:00.000Z';
  return {
    id: overrides.id ?? generateUlid(),
    tenant_id: overrides.tenant_id ?? null,
    project_id: overrides.project_id ?? null,
    scope: overrides.scope,
    epistemic_type: overrides.epistemic_type,
    lifecycle: overrides.lifecycle,
    origin: overrides.origin ?? 'agent',
    title: overrides.title,
    summary: overrides.summary,
    body_md: overrides.body_md,
    valid_from: now,
    valid_to: overrides.valid_to ?? null,
    replaces_id: overrides.replaces_id ?? null,
    related_paths: overrides.related_paths ?? [],
    commit_sha: overrides.commit_sha ?? null,
    provenance: overrides.provenance ?? {
      author_id: 'usr_renan',
      source_ref: 'test:summary',
      session_id: 'sess_1',
    },
    version: overrides.version ?? 1,
    content_hash: computeMemoryContentHash({
      title: overrides.title,
      summary: overrides.summary,
      body_md: overrides.body_md,
    }),
    updated_at: overrides.updated_at ?? now,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Git remote URL parser (verifiable links only)', () => {
  it('derives GitHub commit & PR URLs while stripping any embedded URL credentials', () => {
    const httpsRemote = parseGitRemoteOrigin(
      'https://ghp_secret_token@github.com/acme/memorybox.git',
    );
    expect(httpsRemote).toEqual({
      provider: 'github',
      web_base_url: 'https://github.com/acme/memorybox',
      owner: 'acme',
      repo: 'memorybox',
    });
    expect(buildCommitUrl(httpsRemote, 'abcdef1234567')).toBe(
      'https://github.com/acme/memorybox/commit/abcdef1234567',
    );
    expect(buildPrUrl(httpsRemote, 42)).toBe('https://github.com/acme/memorybox/pull/42');

    const sshRemote = parseGitRemoteOrigin('git@github.com:acme/memorybox.git');
    expect(sshRemote.provider).toBe('github');
    expect(sshRemote.web_base_url).toBe('https://github.com/acme/memorybox');
  });

  it('derives commit URLs for GitLab/Bitbucket without fabricating PR links, and returns null for unknown remotes', () => {
    const gitlab = parseGitRemoteOrigin('git@gitlab.com:acme/platform/memorybox.git');
    expect(gitlab.provider).toBe('gitlab');
    expect(buildCommitUrl(gitlab, 'abcdef1234567')).toBe(
      'https://gitlab.com/acme/platform/memorybox/-/commit/abcdef1234567',
    );
    expect(buildPrUrl(gitlab, 15)).toBeNull();

    const bitbucket = parseGitRemoteOrigin('https://bitbucket.org/acme/memorybox.git');
    expect(bitbucket.provider).toBe('bitbucket');
    expect(buildCommitUrl(bitbucket, 'abcdef1234567')).toBe(
      'https://bitbucket.org/acme/memorybox/commits/abcdef1234567',
    );
    expect(buildPrUrl(bitbucket, 15)).toBeNull();

    const unknown = parseGitRemoteOrigin('https://git.internal.corp/acme/memorybox.git');
    expect(unknown.provider).toBe('unknown');
    expect(unknown.web_base_url).toBeNull();
    expect(buildCommitUrl(unknown, 'abcdef1234567')).toBeNull();
    expect(buildPrUrl(unknown, 15)).toBeNull();
  });
});

describe('Deterministic Git evidence extraction & local sprint summary', () => {
  it('extracts commits in window, Co-authored-by (AI/human), PR refs, and crosses with approved decisions only', async () => {
    const repoDir = await initTempGitRepo('https://github.com/acme/memorybox.git');
    const storageDir = await createTempDir('mb-summary-store-');
    const storageRes = LocalStorage.open({
      vaultDir: path.join(storageDir, 'personal'),
      dbPath: path.join(storageDir, 'index.sqlite'),
    });
    expect(storageRes.ok).toBe(true);
    if (!storageRes.ok) return;

    try {
      const storage = storageRes.value;
      const projectId = deriveRepoId(repoDir);

      // Commit BEFORE window (must be excluded)
      await makeCommit(
        repoDir,
        'old.txt',
        'old',
        'chore: initial setup (#10)',
        '2026-11-20T10:00:00Z',
      );

      // Commit IN window with AI + Human co-authors & PR ref
      const shaInWindow = await makeCommit(
        repoDir,
        'feature.ts',
        'export const v = 1;\n',
        [
          'feat(sync): enforce RLS summary endpoint (#42)',
          '',
          'Co-authored-by: Claude Opus <noreply@anthropic.com>',
          'Co-authored-by: Maria Eng <maria@example.com>',
        ].join('\n'),
        '2026-12-10T14:00:00Z',
      );

      // 1) Shared project decision proposed and APPROVED in window -> MUST appear
      const proposedDecision = buildItem({
        scope: 'project',
        project_id: projectId,
        epistemic_type: 'decision',
        lifecycle: 'proposed',
        title: 'Use Postgres RLS for multi-tenant isolation',
        summary: 'All tenant tables enforce FORCE ROW LEVEL SECURITY.',
        body_md: 'All tenant tables enforce FORCE ROW LEVEL SECURITY.',
        commit_sha: shaInWindow,
        related_paths: ['packages/sync-hub/migrations/0002_rls_and_grants.sql'],
        valid_from: '2026-12-09T09:00:00.000Z',
      });
      expect(storage.upsertIndexedItem(proposedDecision, null).ok).toBe(true);
      const approveRes = storage.approveMemoryItem({
        id: proposedDecision.id,
        actorId: 'usr_admin',
        scopes: ['personal', 'project', 'org'],
        reason: 'Reviewed and verified with RLS suite',
      });
      expect(approveRes.ok).toBe(true);

      // 2) Proposed item NOT approved -> MUST NOT appear in approved_items
      const stillProposed = buildItem({
        scope: 'project',
        project_id: projectId,
        epistemic_type: 'decision',
        lifecycle: 'proposed',
        title: 'Unapproved experimental proposal',
        summary: 'Still awaiting review',
        body_md: 'Still awaiting review',
        valid_from: '2026-12-11T10:00:00.000Z',
      });
      expect(storage.upsertIndexedItem(stillProposed, null).ok).toBe(true);

      // 3) Rejected item -> MUST NOT appear in approved_items (but counted in review_audit_stats)
      const toReject = buildItem({
        scope: 'project',
        project_id: projectId,
        epistemic_type: 'decision',
        lifecycle: 'proposed',
        title: 'Bypass RLS for reporting',
        summary: 'Rejected for security reasons',
        body_md: 'Rejected for security reasons',
        valid_from: '2026-12-11T11:00:00.000Z',
      });
      expect(storage.upsertIndexedItem(toReject, null).ok).toBe(true);
      const rejectRes = storage.rejectMemoryItem({
        id: toReject.id,
        actorId: 'usr_admin',
        scopes: ['personal', 'project', 'org'],
        reason: 'Violates Invariant 6',
      });
      expect(rejectRes.ok).toBe(true);

      // 4) Personal gotcha OUTSIDE window -> MUST NOT appear
      const oldPersonalGotcha = buildItem({
        scope: 'personal',
        project_id: projectId,
        epistemic_type: 'gotcha',
        lifecycle: 'active',
        origin: 'human',
        title: 'Old gotcha from November',
        summary: 'Should not appear in December window',
        body_md: 'Should not appear in December window',
        valid_from: '2026-11-15T10:00:00.000Z',
        updated_at: '2026-11-15T10:00:00.000Z',
      });
      expect(storage.upsertIndexedItem(oldPersonalGotcha, null).ok).toBe(true);

      // Run summary across window that includes approve/reject timestamps (up to now + 1m)
      const untilIso = new Date(Date.now() + 60_000).toISOString();
      const summaryRes = await generateLocalSprintSummary({
        storage,
        repoPath: repoDir,
        since: '2026-12-01T00:00:00.000Z',
        until: untilIso,
        scopes: ['personal', 'project', 'org'],
      });

      expect(summaryRes.ok).toBe(true);
      if (!summaryRes.ok) return;

      const summary = summaryRes.value;
      expect(summary.git.is_git_repo).toBe(true);
      expect(summary.git.commits).toHaveLength(1);
      expect(summary.git.commits[0]?.sha).toBe(shaInWindow);
      expect(summary.git.commits[0]?.commit_url).toBe(
        `https://github.com/acme/memorybox/commit/${shaInWindow}`,
      );
      expect(summary.git.pr_refs).toEqual([
        { number: 42, ref: '#42', url: 'https://github.com/acme/memorybox/pull/42' },
      ]);
      expect(summary.git.co_authors).toEqual([
        {
          name: 'Claude Opus',
          email: 'noreply@anthropic.com',
          kind: 'ai',
          commit_count: 1,
          commit_shas: [shaInWindow.slice(0, 7)],
        },
        {
          name: 'Maria Eng',
          email: 'maria@example.com',
          kind: 'human',
          commit_count: 1,
          commit_shas: [shaInWindow.slice(0, 7)],
        },
      ]);

      // Only the approved active decision appears, linked to shaInWindow
      expect(summary.approved_items).toHaveLength(1);
      expect(summary.approved_items[0]?.id).toBe(proposedDecision.id);
      expect(summary.approved_items[0]?.approved_by).toBe('usr_admin');
      expect(summary.approved_items[0]?.matched_commit_shas).toEqual([shaInWindow.slice(0, 7)]);

      // Review audit counts both approve and reject
      expect(summary.review_audit_stats).toEqual({
        approved: 1,
        rejected: 1,
        conflict_contested: 0,
        resolve_contested: 0,
        total: 2,
      });
    } finally {
      storageRes.value.close();
    }
  });

  it('omits URLs cleanly without origin remote and handles empty/unborn repo and non-Git dir without crashing', async () => {
    const noRemoteRepo = await initTempGitRepo();
    const sha = await makeCommit(
      noRemoteRepo,
      'a.txt',
      'hello',
      'fix: patch parser (#7)',
      '2026-12-10T10:00:00Z',
    );
    const noRemoteGit = await extractGitEvidence({
      repoPath: noRemoteRepo,
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-18T23:59:59.999Z',
    });
    expect(noRemoteGit.commits).toHaveLength(1);
    expect(noRemoteGit.commits[0]?.sha).toBe(sha);
    expect(noRemoteGit.commits[0]?.commit_url).toBeNull();
    expect(noRemoteGit.pr_refs).toEqual([{ number: 7, ref: '#7', url: null }]);

    const unbornRepo = await initTempGitRepo();
    const unbornGit = await extractGitEvidence({
      repoPath: unbornRepo,
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-18T23:59:59.999Z',
    });
    expect(unbornGit.is_git_repo).toBe(true);
    expect(unbornGit.has_head).toBe(false);
    expect(unbornGit.commits).toEqual([]);
    expect(unbornGit.warnings.some((w) => w.includes('unborn HEAD'))).toBe(true);

    const nonGitDir = await createTempDir('mb-summary-nongit-');
    const nonGit = await extractGitEvidence({
      repoPath: nonGitDir,
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-18T23:59:59.999Z',
    });
    expect(nonGit.is_git_repo).toBe(false);
    expect(nonGit.commits).toEqual([]);
    expect(nonGit.warnings.length).toBeGreaterThan(0);
  });
});
