import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { computeHandoffChecksum, generateUlid, type HandoffPacket } from '@memorybox/core';
import { LocalStorage } from '@memorybox/storage-local';
import { afterEach, describe, expect, it } from 'vitest';
import { ContextCompiler, deriveRepoId, type SessionRecord } from '../src/index.js';

const cleanupDirs: string[] = [];
afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir !== undefined) await fs.rm(dir, { recursive: true, force: true });
  }
});

function makePacket(
  repoId: string,
  branch: string,
  createdAt: string,
  summary: string,
): HandoffPacket {
  const base = {
    id: generateUlid(),
    repo_id: repoId,
    agent_from: 'codex' as const,
    branch,
    head_sha: 'a'.repeat(40),
    diff_stat: '',
    modified_files: [],
    failing_checks: [],
    summary,
    next_steps: [],
    open_questions: [],
    blockers: [],
    created_at: createdAt,
  };
  return { ...base, checksum: computeHandoffChecksum(base) } as unknown as HandoffPacket;
}

describe('ContextCompiler handoff selection by (repo_id, branch)', () => {
  it('prefers the handoff of the current branch and falls back to the repo latest', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-branch-handoff-'));
    cleanupDirs.push(dir);
    const repoDir = path.join(dir, 'repo');
    await fs.mkdir(repoDir);
    const opened = LocalStorage.open({
      vaultDir: path.join(dir, 'personal'),
      dbPath: path.join(dir, 'index.sqlite'),
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const storage = opened.value;
    try {
      const repoId = deriveRepoId(repoDir);
      const mainPacket = makePacket(repoId, 'main', '2026-12-01T00:00:00.000Z', 'resumo do main');
      const featPacket = makePacket(repoId, 'feat/x', '2026-12-02T00:00:00.000Z', 'resumo da feat');
      expect(storage.saveHandoffPacket(mainPacket).ok).toBe(true);
      expect(storage.saveHandoffPacket(featPacket).ok).toBe(true);

      const session: SessionRecord = {
        token_id: generateUlid(),
        client_kind: 'claude-code',
        user_id: 'dev-branch',
        allowed_scopes: ['personal', 'project'],
        tenant_id: null,
        allowed_project_ids: null,
        created_at: '2026-12-01T00:00:00.000Z',
        revoked_at: null,
      };
      const onBranch = (branch: string | null) =>
        new ContextCompiler({
          storage,
          branchResolver: async () => branch,
          pendingNotificationsProvider: { listPending: () => [] },
        });

      const onFeat = await onBranch('feat/x').compile(session, 'claude-code', {
        repo_path: repoDir,
        agent: 'claude-code',
      });
      expect(onFeat.ok).toBe(true);
      if (onFeat.ok) expect(onFeat.value.handoff?.branch).toBe('feat/x');

      const onMain = await onBranch('main').compile(session, 'claude-code', {
        repo_path: repoDir,
        agent: 'claude-code',
      });
      expect(onMain.ok).toBe(true);
      if (onMain.ok) expect(onMain.value.handoff?.branch).toBe('main');

      // Unknown branch (no packet): falls back to the repo's latest handoff.
      const unknown = await onBranch('release/9').compile(session, 'claude-code', {
        repo_path: repoDir,
        agent: 'claude-code',
      });
      expect(unknown.ok).toBe(true);
      if (unknown.ok) expect(unknown.value.handoff?.branch).toBe('feat/x');
    } finally {
      storage.close();
    }
  });
});
