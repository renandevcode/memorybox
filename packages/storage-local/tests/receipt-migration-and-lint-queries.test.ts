import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import {
  computeMemoryContentHash,
  computeSha256,
  generateUlid,
  type Lifecycle,
  type MemoryItem,
  type MemoryReceipt,
} from '@memorybox/core';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalDatabase } from '../src/index.js';

const require = createRequire(import.meta.url);
const DatabaseConstructor = require('better-sqlite3') as typeof BetterSqlite3;

const tempDirs: string[] = [];
const openDbs: LocalDatabase[] = [];

function makeItem(overrides: Partial<MemoryItem> = {}): MemoryItem {
  const title = overrides.title ?? 'Gotcha de migração SQLite';
  const summary = overrides.summary ?? 'Resumo curto para teste de lint.';
  const bodyMd = overrides.body_md ?? 'Corpo detalhado da memória para verificação por commit.';
  const scope = overrides.scope ?? 'project';

  return {
    id: overrides.id ?? generateUlid(),
    tenant_id: overrides.tenant_id !== undefined ? overrides.tenant_id : null,
    project_id: overrides.project_id !== undefined ? overrides.project_id : 'repo_lint_001',
    scope,
    epistemic_type: overrides.epistemic_type ?? 'gotcha',
    lifecycle: overrides.lifecycle ?? 'active',
    origin: overrides.origin ?? 'human',
    title,
    summary,
    body_md: bodyMd,
    valid_from: overrides.valid_from ?? '2026-12-18T03:00:00Z',
    valid_to: overrides.valid_to !== undefined ? overrides.valid_to : null,
    replaces_id: overrides.replaces_id !== undefined ? overrides.replaces_id : null,
    related_paths: overrides.related_paths ?? ['src/auth.ts'],
    commit_sha: overrides.commit_sha !== undefined ? overrides.commit_sha : 'a1b2c3d',
    provenance: overrides.provenance ?? {
      author_id: 'usr_local',
      source_ref: 'cli:test',
    },
    version: overrides.version ?? 1,
    content_hash: computeMemoryContentHash({ title, summary, body_md: bodyMd }),
    updated_at: overrides.updated_at ?? '2026-12-18T03:00:00Z',
  };
}

afterEach(async () => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('LocalDatabase receipt migration and lint/audit queries (Task 2.4)', () => {
  it('idempotently migrates legacy memory_receipts table missing handoff_id without losing existing receipts', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'memorybox-migrate-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'index.sqlite');

    const legacyReceiptId = generateUlid();
    const legacyItemId = generateUlid();
    const legacyHash = computeSha256('legacy-bootstrap');

    // Create a pre-Task-2.4 SQLite database without the `handoff_id` column.
    const rawDb = new DatabaseConstructor(dbPath);
    rawDb.pragma('journal_mode = WAL');
    rawDb.exec(`
      CREATE TABLE memory_receipts (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        agent TEXT NOT NULL,
        repo_id TEXT NOT NULL,
        injected_item_ids_json TEXT NOT NULL,
        token_count INTEGER NOT NULL,
        bootstrap_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    rawDb
      .prepare(
        `INSERT INTO memory_receipts (
          id, session_id, agent, repo_id, injected_item_ids_json,
          token_count, bootstrap_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        legacyReceiptId,
        'sess_legacy',
        'claude-code',
        'repo_legacy',
        JSON.stringify([legacyItemId]),
        310,
        legacyHash,
        '2026-12-18T01:00:00Z',
      );
    rawDb.close();

    // Open with LocalDatabase — must migrate idempotently.
    const opened1 = LocalDatabase.open(dbPath);
    expect(opened1.ok).toBe(true);
    if (!opened1.ok) throw opened1.error;

    expect(opened1.value.getTableColumns('memory_receipts')).toContain('handoff_id');

    const loadedLegacy = opened1.value.getMemoryReceiptById(legacyReceiptId);
    expect(loadedLegacy.ok).toBe(true);
    if (!loadedLegacy.ok || loadedLegacy.value === null) {
      throw new Error('Expected legacy receipt to survive migration');
    }
    expect(loadedLegacy.value).toEqual({
      id: legacyReceiptId,
      session_id: 'sess_legacy',
      agent: 'claude-code',
      repo_id: 'repo_legacy',
      handoff_id: null,
      injected_item_ids: [legacyItemId],
      token_count: 310,
      bootstrap_hash: legacyHash,
      created_at: '2026-12-18T01:00:00Z',
    });

    // Save a new receipt with handoff_id and reopen DB to verify migration is idempotent.
    const newReceipt: MemoryReceipt = {
      id: generateUlid(),
      session_id: 'sess_new',
      agent: 'codex',
      repo_id: 'repo_new',
      handoff_id: generateUlid(),
      injected_item_ids: [],
      token_count: 95,
      bootstrap_hash: computeSha256('new-bootstrap'),
      created_at: '2026-12-18T02:00:00Z',
    };
    expect(opened1.value.saveMemoryReceipt(newReceipt).ok).toBe(true);
    opened1.value.close();

    const opened2 = LocalDatabase.open(dbPath);
    expect(opened2.ok).toBe(true);
    if (!opened2.ok) throw opened2.error;
    openDbs.push(opened2.value);

    const allReceipts = opened2.value.listRecentMemoryReceipts({ limit: 10 });
    expect(allReceipts.ok).toBe(true);
    if (!allReceipts.ok) throw allReceipts.error;
    expect(allReceipts.value.map((r) => r.id)).toEqual([newReceipt.id, legacyReceiptId]);
    expect(allReceipts.value[0]?.handoff_id).toBe(newReceipt.handoff_id);

    const scopedReceipts = opened2.value.listRecentMemoryReceipts({
      allowedRepoIds: ['repo_new'],
      limit: 10,
    });
    expect(scopedReceipts.ok).toBe(true);
    if (!scopedReceipts.ok) throw scopedReceipts.error;
    expect(scopedReceipts.value.map((r) => r.id)).toEqual([newReceipt.id]);
  });

  it('filters active items for lint strictly in SQL WHERE and supports historical receipt item audit', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'memorybox-lint-sql-'));
    tempDirs.push(dir);
    const opened = LocalDatabase.open(path.join(dir, 'index.sqlite'));
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw opened.error;
    const db = opened.value;
    openDbs.push(db);

    const activeGotcha = makeItem({
      epistemic_type: 'gotcha',
      lifecycle: 'active',
      project_id: 'repo_a',
      scope: 'project',
    });
    const activePersonalGlobal = makeItem({
      epistemic_type: 'decision',
      lifecycle: 'active',
      project_id: null,
      scope: 'personal',
    });
    const otherRepoActive = makeItem({
      epistemic_type: 'gotcha',
      lifecycle: 'active',
      project_id: 'repo_b',
      scope: 'project',
    });

    const inactiveStates: Lifecycle[] = [
      'proposed',
      'superseded',
      'rejected',
      'expired',
      'contested',
    ];
    const inactiveItems = inactiveStates.map((lifecycle) =>
      makeItem({
        epistemic_type: 'gotcha',
        lifecycle,
        project_id: 'repo_a',
        scope: 'project',
      }),
    );

    for (const item of [activeGotcha, activePersonalGlobal, otherRepoActive, ...inactiveItems]) {
      expect(db.upsertMemoryItem(item).ok).toBe(true);
    }

    const strictRepoLint = db.listActiveItemsForLint({
      scopes: ['personal', 'project'],
      tenantId: null,
      projectId: 'repo_a',
      includeGlobalPersonal: false,
    });
    expect(strictRepoLint.ok).toBe(true);
    if (!strictRepoLint.ok) throw strictRepoLint.error;
    expect(strictRepoLint.value.map((i) => i.id)).toEqual([activeGotcha.id]);

    const withGlobalPersonal = db.listActiveItemsForLint({
      scopes: ['personal', 'project'],
      tenantId: null,
      projectId: 'repo_a',
      includeGlobalPersonal: true,
    });
    expect(withGlobalPersonal.ok).toBe(true);
    if (!withGlobalPersonal.ok) throw withGlobalPersonal.error;
    expect(withGlobalPersonal.value.map((i) => i.id).sort()).toEqual(
      [activeGotcha.id, activePersonalGlobal.id].sort(),
    );

    // Receipt audit lookup resolves both active and now-superseded items while still enforcing project ACL.
    const supersededItem = inactiveItems.find((i) => i.lifecycle === 'superseded')!;
    const auditMap = db.getItemsForReceiptAudit(
      [activeGotcha.id, supersededItem.id, otherRepoActive.id],
      {
        scopes: ['personal', 'project'],
        tenantId: null,
        allowedProjectIds: ['repo_a'],
      },
    );
    expect(auditMap.ok).toBe(true);
    if (!auditMap.ok) throw auditMap.error;
    expect(auditMap.value.get(activeGotcha.id)?.lifecycle).toBe('active');
    expect(auditMap.value.get(supersededItem.id)?.lifecycle).toBe('superseded');
    expect(auditMap.value.has(otherRepoActive.id)).toBe(false);
  });
});
