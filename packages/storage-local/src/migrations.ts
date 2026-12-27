import type BetterSqlite3 from 'better-sqlite3';
import { countDocumentSearchTokens } from './fts-query.js';

/**
 * Migrações retrocompatíveis do SQLite local (extraídas de `LocalStorage.ensureSchemaMigrations`).
 * Idempotentes: cada passo verifica o estado atual antes de alterar o schema.
 */
export function getTableColumns(db: BetterSqlite3.Database, tableName: string): string[] {
  const rows = db.pragma(`table_info(${tableName})`) as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

export function runSchemaMigrations(db: BetterSqlite3.Database): void {
  const receiptColumns = getTableColumns(db, 'memory_receipts');
  if (!receiptColumns.includes('handoff_id')) {
    db.exec('ALTER TABLE memory_receipts ADD COLUMN handoff_id TEXT');
  }

  const handoffTableSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'handoff_packets'")
    .get() as { sql: string | null } | undefined;
  if (
    handoffTableSql?.sql !== null &&
    handoffTableSql?.sql !== undefined &&
    !handoffTableSql.sql.includes("'antigravity'")
  ) {
    const migrateHandoffTable = db.transaction(() => {
      db.exec(`
        CREATE TABLE handoff_packets_v2 (
          id TEXT PRIMARY KEY,
          repo_id TEXT NOT NULL,
          agent_from TEXT NOT NULL CHECK (agent_from IN ('claude-code', 'codex', 'antigravity')),
          branch TEXT NOT NULL,
          head_sha TEXT NOT NULL,
          diff_stat TEXT NOT NULL,
          modified_files_json TEXT NOT NULL,
          failing_checks_json TEXT NOT NULL DEFAULT '[]',
          summary TEXT NOT NULL,
          next_steps_json TEXT NOT NULL DEFAULT '[]',
          open_questions_json TEXT NOT NULL DEFAULT '[]',
          blockers_json TEXT NOT NULL DEFAULT '[]',
          checksum TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        INSERT INTO handoff_packets_v2 (
          id, repo_id, agent_from, branch, head_sha, diff_stat,
          modified_files_json, failing_checks_json, summary,
          next_steps_json, open_questions_json, blockers_json,
          checksum, created_at
        )
        SELECT
          id, repo_id, agent_from, branch, head_sha, diff_stat,
          modified_files_json, failing_checks_json, summary,
          next_steps_json, open_questions_json, blockers_json,
          checksum, created_at
        FROM handoff_packets;
        DROP TABLE handoff_packets;
        ALTER TABLE handoff_packets_v2 RENAME TO handoff_packets;
        CREATE INDEX IF NOT EXISTS idx_handoff_repo_created
          ON handoff_packets (repo_id, created_at DESC);
      `);
    });
    migrateHandoffTable();
  }

  // P2 retrocompatible migrations: extended memory_items frontmatter columns
  const memoryColumns = getTableColumns(db, 'memory_items');
  if (!memoryColumns.includes('authority')) {
    db.exec(
      "ALTER TABLE memory_items ADD COLUMN authority TEXT CHECK (authority IS NULL OR authority IN ('observation', 'convention', 'decision', 'policy'))",
    );
  }
  if (!memoryColumns.includes('anchor')) {
    db.exec('ALTER TABLE memory_items ADD COLUMN anchor TEXT');
  }
  if (!memoryColumns.includes('audience_json')) {
    db.exec('ALTER TABLE memory_items ADD COLUMN audience_json TEXT');
  }
  const addedFtsDocTokens = !memoryColumns.includes('fts_doc_tokens');
  if (addedFtsDocTokens) {
    db.exec('ALTER TABLE memory_items ADD COLUMN fts_doc_tokens INTEGER');
  }

  // Ensure memory_items_au only fires when FTS-indexed text columns change so metadata-only
  // updates (e.g. fts_doc_tokens backfill, lifecycle transitions) never churn or corrupt FTS5.
  const updateTriggerSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'memory_items_au'")
    .get() as { sql: string | null } | undefined;
  if (
    updateTriggerSql?.sql !== null &&
    updateTriggerSql?.sql !== undefined &&
    !updateTriggerSql.sql.includes('AFTER UPDATE OF')
  ) {
    db.exec(`
      DROP TRIGGER IF EXISTS memory_items_au;
      CREATE TRIGGER memory_items_au AFTER UPDATE OF id, title, summary, body_md, related_paths_json ON memory_items BEGIN
        INSERT INTO memory_items_fts(memory_items_fts, rowid, id, title, summary, body_md, related_paths_json)
        VALUES ('delete', old.rowid, old.id, old.title, old.summary, old.body_md, old.related_paths_json);
        INSERT INTO memory_items_fts(rowid, id, title, summary, body_md, related_paths_json)
        VALUES (new.rowid, new.id, new.title, new.summary, new.body_md, new.related_paths_json);
      END;
    `);
  }

  // Backfill fts_doc_tokens for legacy rows so isolated BM25 never requires global FTS5 stats.
  const missingTokenRows = db
    .prepare(
      'SELECT id, title, summary, body_md, related_paths_json FROM memory_items WHERE fts_doc_tokens IS NULL',
    )
    .all() as Array<{
    id: string;
    title: string;
    summary: string;
    body_md: string;
    related_paths_json: string;
  }>;
  if (missingTokenRows.length > 0) {
    const updateTokensStmt = db.prepare('UPDATE memory_items SET fts_doc_tokens = ? WHERE id = ?');
    const backfillTokensTx = db.transaction(() => {
      for (const row of missingTokenRows) {
        const tokenCount = countDocumentSearchTokens({
          title: row.title,
          summary: row.summary,
          bodyMd: row.body_md,
          relatedPathsJson: row.related_paths_json,
        });
        updateTokensStmt.run(tokenCount, row.id);
      }
      if (addedFtsDocTokens) {
        db.exec("INSERT INTO memory_items_fts(memory_items_fts) VALUES('rebuild')");
      }
    });
    backfillTokensTx();
  }

  // v2.2.9 retrocompatible migration: explicit review provenance columns on memory_review_audit
  const auditColumns = getTableColumns(db, 'memory_review_audit');
  if (!auditColumns.includes('channel')) {
    db.exec(
      "ALTER TABLE memory_review_audit ADD COLUMN channel TEXT NOT NULL DEFAULT 'cli' CHECK (channel IN ('cli', 'telegram_hitl'))",
    );
  }
  if (!auditColumns.includes('approved_by')) {
    db.exec('ALTER TABLE memory_review_audit ADD COLUMN approved_by TEXT');
  }
  if (!auditColumns.includes('human_message_id')) {
    db.exec('ALTER TABLE memory_review_audit ADD COLUMN human_message_id TEXT');
  }

  // P2/v2.2.9 retrocompatible migration: allow 'orchestrator' and 'telegram_hitl' in telemetry_events.client_kind CHECK
  const telemetryTableSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'telemetry_events'")
    .get() as { sql: string | null } | undefined;
  if (
    telemetryTableSql?.sql !== null &&
    telemetryTableSql?.sql !== undefined &&
    (!telemetryTableSql.sql.includes("'orchestrator'") ||
      !telemetryTableSql.sql.includes("'telegram_hitl'"))
  ) {
    const migrateTelemetryTable = db.transaction(() => {
      db.exec(`
        CREATE TABLE telemetry_events_v2 (
          id TEXT PRIMARY KEY,
          event_type TEXT NOT NULL CHECK (event_type IN ('daemon_rpc', 'bootstrap', 'sync_run')),
          method TEXT,
          client_kind TEXT CHECK (client_kind IS NULL OR client_kind IN ('claude-code', 'codex', 'antigravity', 'cli', 'orchestrator', 'telegram_hitl')),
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
        INSERT INTO telemetry_events_v2 SELECT * FROM telemetry_events;
        DROP TABLE telemetry_events;
        ALTER TABLE telemetry_events_v2 RENAME TO telemetry_events;
        CREATE INDEX IF NOT EXISTS idx_telemetry_type_created
          ON telemetry_events (event_type, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_telemetry_created
          ON telemetry_events (created_at DESC);
      `);
    });
    migrateTelemetryTable();
  }
  // Stage F1 (consolidação): vínculo de WorkItem por branch e handoff por work_item_id.
  // ADD COLUMN apenas (sem rebuild de tabela, sem tocar FTS5). Índice único parcial impede
  // dois WorkItems ativos na mesma (repo_id, branch); NULLs não conflitam (legado).
  const workItemColumns = getTableColumns(db, 'work_items');
  if (!workItemColumns.includes('branch')) {
    db.exec('ALTER TABLE work_items ADD COLUMN branch TEXT');
  }
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_work_items_active_branch ON work_items (repo_id, branch) WHERE status = 'active' AND branch IS NOT NULL",
  );
  const handoffColumns = getTableColumns(db, 'handoff_packets');
  if (!handoffColumns.includes('work_item_id')) {
    db.exec('ALTER TABLE handoff_packets ADD COLUMN work_item_id TEXT');
  }
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_handoff_work_item_created ON handoff_packets (work_item_id, created_at DESC)',
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_handoff_repo_branch_created ON handoff_packets (repo_id, branch, created_at DESC)',
  );
}
