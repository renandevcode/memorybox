import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import { computeMemoryContentHash, generateUlid, ok, type MemoryItem } from '@memorybox/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LocalStorage,
  parseMemoryItemMarkdown,
  serializeMemoryItemMarkdown,
} from '../src/index.js';

const require = createRequire(import.meta.url);
const DatabaseConstructor = require('better-sqlite3') as typeof BetterSqlite3;

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mb-v2-storage-'));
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

describe('Memory Box v2 Stage 1 storage (migrations, frontmatter, WorkItem, WorkCheckpoint, ingested_events)', () => {
  it('migrates a legacy v1 SQLite database retrocompatibly without losing existing data', async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, 'index.sqlite');
    const vaultDir = path.join(dir, 'personal');

    // Seed a strict v1-era SQLite database (missing v2 tables, authority/anchor/audience_json, and orchestrator telemetry CHECK)
    const rawDb = new DatabaseConstructor(dbPath);
    rawDb.pragma('journal_mode = WAL');
    rawDb.exec(`
      CREATE TABLE memory_items (
        id TEXT PRIMARY KEY,
        tenant_id TEXT,
        project_id TEXT,
        scope TEXT NOT NULL CHECK (scope IN ('personal', 'project', 'org')),
        epistemic_type TEXT NOT NULL CHECK (epistemic_type IN ('observation', 'proposal', 'decision', 'constraint', 'gotcha')),
        lifecycle TEXT NOT NULL CHECK (lifecycle IN ('proposed', 'active', 'superseded', 'expired', 'contested', 'rejected')),
        origin TEXT NOT NULL CHECK (origin IN ('human', 'agent')),
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        body_md TEXT NOT NULL,
        valid_from TEXT NOT NULL,
        valid_to TEXT,
        replaces_id TEXT,
        related_paths_json TEXT NOT NULL DEFAULT '[]',
        commit_sha TEXT,
        provenance_json TEXT NOT NULL,
        file_path TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        content_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE telemetry_events (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL CHECK (event_type IN ('daemon_rpc', 'bootstrap', 'sync_run')),
        method TEXT,
        client_kind TEXT CHECK (client_kind IS NULL OR client_kind IN ('claude-code', 'codex', 'antigravity', 'cli')),
        agent TEXT CHECK (agent IS NULL OR agent IN ('claude-code', 'codex', 'antigravity')),
        ok INTEGER NOT NULL DEFAULT 1 CHECK (ok IN (0, 1)),
        error_code TEXT,
        duration_ms REAL,
        token_count INTEGER,
        receipt_id TEXT,
        session_id TEXT,
        pushed_accepted INTEGER,
        pushed_already_processed INTEGER,
        pushed_conflicts INTEGER,
        pushed_failed INTEGER,
        pulled_events INTEGER,
        revoked_code TEXT CHECK (revoked_code IS NULL OR revoked_code IN ('LEASE_REVOKED', 'UNAUTHORIZED_REVOKED')),
        created_at TEXT NOT NULL
      );
    `);
    const v1Id = generateUlid();
    const v1Hash = computeMemoryContentHash({
      title: 'Legacy v1 item',
      summary: 'Preserved after migration',
      body_md: 'Body preserved cleanly.',
    });
    rawDb
      .prepare(
        `INSERT INTO memory_items (
          id, tenant_id, project_id, scope, epistemic_type, lifecycle, origin,
          title, summary, body_md, valid_from, valid_to, replaces_id,
          related_paths_json, commit_sha, provenance_json, file_path,
          version, content_hash, updated_at
        ) VALUES (?, NULL, 'repo-1', 'personal', 'decision', 'active', 'human',
          'Legacy v1 item', 'Preserved after migration', 'Body preserved cleanly.',
          '2026-12-01T00:00:00Z', NULL, NULL, '[]', NULL,
          '{"author_id":"usr_1","source_ref":"manual"}', NULL, 1, ?, '2026-12-01T00:00:00Z')`,
      )
      .run(v1Id, v1Hash);
    rawDb.close();

    const opened = LocalStorage.open({ vaultDir, dbPath });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const storage = opened.value;

    try {
      const tables = storage.db.listTables();
      expect(tables).toContain('work_items');
      expect(tables).toContain('work_checkpoints');
      expect(tables).toContain('ingested_events');

      const memCols = storage.db.getTableColumns('memory_items');
      expect(memCols).toContain('authority');
      expect(memCols).toContain('anchor');
      expect(memCols).toContain('audience_json');

      // Existing v1 row reads back cleanly with zero corruption
      const loaded = storage.getById(v1Id, { scopes: ['personal'], tenantId: null });
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) return;
      expect(loaded.value?.title).toBe('Legacy v1 item');
      expect(loaded.value?.authority).toBeUndefined();

      // Migrated telemetry_events accepts client_kind='orchestrator'
      const tel = storage.insertTelemetryEvent({
        event_type: 'daemon_rpc',
        method: 'events.append',
        client_kind: 'orchestrator',
        ok: true,
        duration_ms: 4.2,
      });
      expect(tel.ok).toBe(true);
    } finally {
      storage.close();
    }
  });

  it('round-trips extended v2 Markdown frontmatter (valid_from, valid_to, supersedes, authority, anchor, audience)', () => {
    const id = generateUlid();
    const prevId = generateUlid();
    const title = 'Use WAL + FULL sync on critical state transitions';
    const summary = 'SQLite critical transitions must run in WAL with synchronous=FULL.';
    const bodyMd = 'Ensure WAL mode and explicit transaction boundaries across all writes.';

    const item: MemoryItem = {
      id,
      tenant_id: null,
      project_id: 'memorybox',
      scope: 'personal',
      epistemic_type: 'decision',
      lifecycle: 'active',
      origin: 'human',
      title,
      summary,
      body_md: bodyMd,
      valid_from: '2026-12-20T10:00:00Z',
      valid_to: '2027-12-20T10:00:00Z',
      replaces_id: prevId,
      supersedes: prevId,
      authority: 'policy',
      anchor: 'packages/storage-local/src/db.ts',
      audience: ['interactive', 'orchestrator'],
      related_paths: ['packages/storage-local/src/db.ts'],
      commit_sha: '44c4d9c',
      provenance: {
        author_id: 'usr_renan',
        source_ref: 'session:p2-test',
      },
      version: 1,
      content_hash: computeMemoryContentHash({ title, summary, body_md: bodyMd }),
      updated_at: '2026-12-20T10:05:00Z',
    };

    const { markdown, normalizedItem } = serializeMemoryItemMarkdown(item);
    expect(markdown).toContain(`supersedes: ${prevId}`);
    expect(markdown).toContain('authority: policy');
    expect(markdown).toContain('anchor: packages/storage-local/src/db.ts');
    expect(markdown).toContain('audience:');

    const parsed = parseMemoryItemMarkdown(markdown, { strictHash: true });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.item).toEqual(normalizedItem);

    // Supports manual v2 frontmatter with `supersedes` (without replaces_id) and scalar `audience`
    const manualId = generateUlid();
    const manualMd = `---
id: ${manualId}
scope: personal
epistemic_type: constraint
lifecycle: active
origin: human
valid_from: 2026-12-21T00:00:00Z
valid_to: null
supersedes: ${prevId}
authority: decision
anchor: packages/daemon/src/v2
audience: orchestrator
provenance:
  author_id: usr_renan
  source_ref: manual:v2
version: 1
---

# Never trust self-declared origin

Derive provenance exclusively from authenticated credentials.
`;
    const parsedManual = parseMemoryItemMarkdown(manualMd);
    expect(parsedManual.ok).toBe(true);
    if (!parsedManual.ok) return;
    expect(parsedManual.value.item.replaces_id).toBe(prevId);
    expect(parsedManual.value.item.supersedes).toBe(prevId);
    expect(parsedManual.value.item.authority).toBe('decision');
    expect(parsedManual.value.item.anchor).toBe('packages/daemon/src/v2');
    expect(parsedManual.value.item.audience).toEqual(['orchestrator']);
  });

  it('enforces WorkItem lease conflict detection, alias-only deduplication, epoch increments, and ingested_events idempotency', async () => {
    const dir = await makeTempDir();
    const opened = LocalStorage.open({
      vaultDir: path.join(dir, 'personal'),
      dbPath: path.join(dir, 'index.sqlite'),
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const storage = opened.value;

    try {
      const wi1 = generateUlid();
      const wi2 = generateUlid();

      const linked = storage.upsertWorkItem({
        work_item_id: wi1,
        workspace_id: 'ws_local',
        repo_id: 'repo-p2',
        title: 'Implement P2 continuity',
        touches_paths: ['packages/daemon/src/v2'],
        lease_owner: 'orchestrator',
        lease_run_id: 'run_01',
        caller_lease_owner: 'orchestrator',
      });
      expect(linked.ok).toBe(true);
      if (!linked.ok) return;
      expect(linked.value.created).toBe(true);
      expect(linked.value.work_item.epoch).toBe(0);
      expect(linked.value.work_item.lease_owner).toBe('orchestrator');

      // Concurrent human checkpoint under active orchestrator lease sets conflict_flag without silently overwriting lease
      const humanCp = storage.appendWorkCheckpoint({
        work_item_id: wi1,
        source: 'interactive_hook',
        provider: 'claude-code',
        objective: 'Concurrent human edit during orchestrator run',
        next_action: 'Review conflict',
      });
      expect(humanCp.ok).toBe(true);
      if (!humanCp.ok) return;
      expect(humanCp.value.lease_conflict).toBe(true);
      expect(humanCp.value.checkpoint.conflict_flag).toBe(true);
      expect(humanCp.value.checkpoint.revision).toBe(1);
      expect(humanCp.value.work_item.lease_owner).toBe('orchestrator');

      // Alias duplicate work item instead of auto-merging
      const dupCreated = storage.upsertWorkItem({
        work_item_id: wi2,
        workspace_id: 'ws_local',
        repo_id: 'repo-p2',
        title: 'Duplicate item',
      });
      expect(dupCreated.ok).toBe(true);
      const aliased = storage.aliasWorkItem(wi2, wi1);
      expect(aliased.ok).toBe(true);
      if (!aliased.ok) return;
      expect(aliased.value.status).toBe('aliased');
      expect(aliased.value.alias_of).toBe(wi1);

      // Increment epoch
      const bumped = storage.incrementWorkItemEpoch(wi1, { releaseRunId: true });
      expect(bumped.ok).toBe(true);
      if (!bumped.ok) return;
      expect(bumped.value.epoch).toBe(1);
      expect(bumped.value.lease_owner).toBeNull();

      // ingested_events idempotency by (source_id, event_id)
      const eventId = generateUlid();
      let projectionCount = 0;
      const r1 = storage.ingestOutboxEventTransaction(
        {
          source_id: 'orch-1',
          event_id: eventId,
          stream: 'run:run_01',
          seq: 1,
          event_type: 'work.linked',
          work_item_id: wi1,
          derived_origin: 'system',
          derived_integrity: 'verified',
          derived_taint: 'clean',
          derived_review: 'unreviewed',
          payload_json: '{}',
        },
        () => {
          projectionCount += 1;
          return ok({ projected: true, workItemId: wi1 });
        },
      );
      expect(r1.ok).toBe(true);
      if (!r1.ok) return;
      expect(r1.value.status).toBe('accepted');
      expect(r1.value.persisted_sequence).toBe(1);
      expect(r1.value.projected_sequence).toBe(1);

      const r2 = storage.ingestOutboxEventTransaction(
        {
          source_id: 'orch-1',
          event_id: eventId,
          stream: 'run:run_01',
          seq: 1,
          event_type: 'work.linked',
          work_item_id: wi1,
          derived_origin: 'system',
          derived_integrity: 'verified',
          derived_taint: 'clean',
          derived_review: 'unreviewed',
          payload_json: '{}',
        },
        () => {
          projectionCount += 1;
          return ok({ projected: true, workItemId: wi1 });
        },
      );
      expect(r2.ok).toBe(true);
      if (!r2.ok) return;
      expect(r2.value.status).toBe('duplicate');
      expect(r2.value.persisted_sequence).toBe(1);
      expect(r2.value.projected_sequence).toBe(1);
      expect(projectionCount).toBe(1);
    } finally {
      storage.close();
    }
  });
});
