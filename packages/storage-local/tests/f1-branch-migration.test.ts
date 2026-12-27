import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { generateUlid } from '@memorybox/core';
import { LocalStorage } from '../src/index.js';

const require = createRequire(import.meta.url);
const DatabaseConstructor = require('better-sqlite3') as typeof BetterSqlite3;

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mb-f1-branch-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function insertWorkItem(
  db: BetterSqlite3.Database,
  id: string,
  repoId: string,
  branch: string | null,
  status: 'active' | 'completed',
): void {
  db.prepare(
    `INSERT INTO work_items (work_item_id, workspace_id, repo_id, title, status, branch, created_at, updated_at)
     VALUES (?, 'ws_1', ?, 'Card', ?, ?, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
  ).run(id, repoId, status, branch);
}

describe('Stage F1 migrations: work_items.branch and handoff_packets.work_item_id', () => {
  it('adds the columns to a legacy database, keeps rows, and is idempotent on reopen', async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, 'index.sqlite');
    const vaultDir = path.join(dir, 'personal');

    // 1) Real database with the current schema (creates work_items, handoff_packets, FTS triggers).
    const first = LocalStorage.open({ vaultDir, dbPath });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    first.value.close();

    // 2) Simulate a legacy DB: drop the F1 columns and their indexes, then seed real rows.
    const raw = new DatabaseConstructor(dbPath);
    raw.exec(`
      DROP INDEX IF EXISTS idx_work_items_active_branch;
      DROP INDEX IF EXISTS idx_handoff_work_item_created;
      ALTER TABLE work_items DROP COLUMN branch;
      ALTER TABLE handoff_packets DROP COLUMN work_item_id;
    `);
    raw
      .prepare(
        `INSERT INTO work_items (work_item_id, workspace_id, repo_id, title, status, created_at, updated_at)
         VALUES ('wi_legacy', 'ws_1', 'repo-1', 'Legacy card', 'active', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
      )
      .run();
    raw.close();

    // 3) Reopen with the migration: columns and unique partial index come back, data survives.
    const reopened = LocalStorage.open({ vaultDir, dbPath });
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) return;
    const storage = reopened.value;
    try {
      expect(storage.db.getTableColumns('work_items')).toContain('branch');
      expect(storage.db.getTableColumns('handoff_packets')).toContain('work_item_id');
    } finally {
      storage.close();
    }

    const verify = new DatabaseConstructor(dbPath);
    try {
      const legacy = verify
        .prepare("SELECT title, branch FROM work_items WHERE work_item_id = 'wi_legacy'")
        .get() as { title: string; branch: string | null };
      expect(legacy.title).toBe('Legacy card');
      expect(legacy.branch).toBeNull();

      // Legacy NULL branches do not conflict with each other.
      insertWorkItem(verify, 'wi_null_a', 'repo-1', null, 'active');
      insertWorkItem(verify, 'wi_null_b', 'repo-1', null, 'active');

      // One active work item per (repo_id, branch).
      insertWorkItem(verify, 'wi_feat_1', 'repo-1', 'feat/x', 'active');
      expect(() => insertWorkItem(verify, 'wi_feat_2', 'repo-1', 'feat/x', 'active')).toThrow(
        /UNIQUE/,
      );
      // Same branch in another repo is allowed.
      insertWorkItem(verify, 'wi_other_repo', 'repo-2', 'feat/x', 'active');
      // Completed items with the same branch are allowed (partial index only covers active).
      insertWorkItem(verify, 'wi_feat_done', 'repo-1', 'feat/x', 'completed');
    } finally {
      verify.close();
    }

    // 4) Second reopen is idempotent (no error, no duplicate index definitions).
    const again = LocalStorage.open({ vaultDir, dbPath });
    expect(again.ok).toBe(true);
    if (again.ok) {
      again.value.close();
    }
    const check = new DatabaseConstructor(dbPath);
    try {
      const indexes = check
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_work_items_active_branch'",
        )
        .all();
      expect(indexes).toHaveLength(1);
      // FTS5 virtual table and its triggers remain intact after migration.
      const triggers = check
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'memory_items_%'",
        )
        .all() as Array<{ name: string }>;
      expect(triggers.map((t) => t.name).sort()).toEqual([
        'memory_items_ad',
        'memory_items_ai',
        'memory_items_au',
      ]);
      const integrity = check.pragma('integrity_check', { simple: true });
      expect(integrity).toBe('ok');
    } finally {
      check.close();
    }
  });
});

describe('Stage F1: handoff lookup by (repo_id, branch)', () => {
  it('returns the latest handoff of the requested branch, indexed, without leaking other branches', async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, 'index.sqlite');
    const vaultDir = path.join(dir, 'personal');
    const opened = LocalStorage.open({ vaultDir, dbPath });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const storage = opened.value;
    try {
      const sha = 'a'.repeat(40);
      const checksum = 'sha256:' + '0'.repeat(64);
      const insertHandoff = (id: string, branch: string, createdAt: string): void => {
        const raw = new DatabaseConstructor(dbPath);
        try {
          raw
            .prepare(
              `INSERT INTO handoff_packets (id, repo_id, agent_from, branch, head_sha, diff_stat,
                modified_files_json, summary, checksum, created_at)
               VALUES (?, 'repo-1', 'claude-code', ?, ?, '', '[]', 'resumo', ?, ?)`,
            )
            .run(id, branch, sha, checksum, createdAt);
        } finally {
          raw.close();
        }
      };
      const idMain = generateUlid();
      const idFeatOld = generateUlid();
      const idFeatNew = generateUlid();
      insertHandoff(idMain, 'main', '2026-12-01T00:00:00.000Z');
      insertHandoff(idFeatOld, 'feat/x', '2026-12-02T00:00:00.000Z');
      insertHandoff(idFeatNew, 'feat/x', '2026-12-03T00:00:00.000Z');

      const feat = storage.getLatestHandoffPacketForBranch('repo-1', 'feat/x');
      expect(feat.ok).toBe(true);
      if (feat.ok) expect(feat.value?.id).toBe(idFeatNew);

      const main = storage.getLatestHandoffPacketForBranch('repo-1', 'main');
      expect(main.ok).toBe(true);
      if (main.ok) expect(main.value?.id).toBe(idMain);

      const none = storage.getLatestHandoffPacketForBranch('repo-1', 'nope');
      expect(none.ok).toBe(true);
      if (none.ok) expect(none.value).toBeNull();

      const plan = new DatabaseConstructor(dbPath)
        .prepare(
          'EXPLAIN QUERY PLAN SELECT * FROM handoff_packets WHERE repo_id = ? AND branch = ? ORDER BY created_at DESC, id DESC LIMIT 1',
        )
        .all('repo-1', 'feat/x') as Array<{ detail: string }>;
      expect(plan.some((row) => row.detail.includes('idx_handoff_repo_branch_created'))).toBe(true);
    } finally {
      storage.close();
    }
  });
});
