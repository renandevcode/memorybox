import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import {
  HandoffPacketSchema,
  MemoryCardSchema,
  MemoryItemSchema,
  MemoryReceiptSchema,
  err,
  ok,
  type EpistemicType,
  type HandoffPacket,
  type MemoryCard,
  type MemoryItem,
  type MemoryReceipt,
  type Result,
  type Scope,
} from '@memorybox/core';
import { StorageError } from './errors.js';
import { buildFts5Query } from './fts-query.js';
import { LOCAL_SCHEMA_DDL } from './schema.js';

const require = createRequire(import.meta.url);
const DatabaseConstructor = require('better-sqlite3') as typeof BetterSqlite3;

export const DEFAULT_SEARCH_LIMIT = 8;
export const MAX_SEARCH_LIMIT = 20;

export interface SqlitePragmaStatus {
  readonly journal_mode: string;
  readonly synchronous: number;
  readonly foreign_keys: number;
  readonly busy_timeout: number;
}

export interface SqliteIntegrityStatus {
  readonly quick_check_ok: boolean;
  readonly fts5_ready: boolean;
  readonly item_count: number;
}

export interface ReadAccessFilter {
  readonly scopes: readonly Scope[];
  readonly tenantId?: string | null;
  readonly includeInactive?: boolean;
}

export interface MemorySearchQuery {
  readonly query: string;
  readonly scopes: readonly Scope[];
  readonly tenantId?: string | null;
  readonly projectId?: string | null;
  readonly includeGlobalPersonal?: boolean;
  readonly epistemicTypes?: readonly EpistemicType[];
  readonly limit?: number;
}

export interface ContestedFilter {
  readonly scopes: readonly Scope[];
  readonly tenantId?: string | null;
  readonly projectId?: string | null;
}

export interface RecentActiveCardsFilter {
  readonly scopes: readonly Scope[];
  readonly tenantId?: string | null;
  readonly projectId?: string | null;
  readonly includeGlobalPersonal?: boolean;
  readonly updatedAfter?: string;
  readonly limit?: number;
}

export interface IndexedPersonalEntry {
  readonly item: MemoryItem;
  readonly relativePath: string;
}

interface MemoryItemRow {
  id: string;
  tenant_id: string | null;
  project_id: string | null;
  scope: string;
  epistemic_type: string;
  lifecycle: string;
  origin: string;
  title: string;
  summary: string;
  body_md: string;
  valid_from: string;
  valid_to: string | null;
  replaces_id: string | null;
  related_paths_json: string;
  commit_sha: string | null;
  provenance_json: string;
  file_path: string | null;
  version: number;
  content_hash: string;
  updated_at: string;
}

interface MemoryCardRow {
  id: string;
  scope: string;
  epistemic_type: string;
  lifecycle: string;
  origin: string;
  title: string;
  summary: string;
  valid_from: string;
  provenance_json: string;
}

interface HandoffPacketRow {
  id: string;
  repo_id: string;
  agent_from: string;
  branch: string;
  head_sha: string;
  diff_stat: string;
  modified_files_json: string;
  failing_checks_json: string;
  summary: string;
  next_steps_json: string;
  open_questions_json: string;
  blockers_json: string;
  checksum: string;
  created_at: string;
}

interface MemoryReceiptRow {
  id: string;
  session_id: string;
  agent: string;
  repo_id: string;
  injected_item_ids_json: string;
  token_count: number;
  bootstrap_hash: string;
  created_at: string;
}

function buildScopeTenantWhereClause(
  scopes: readonly Scope[],
  tenantId: string | null | undefined,
  params: unknown[],
): string | null {
  const uniqueScopes = [...new Set(scopes)];
  if (uniqueScopes.length === 0) {
    return null;
  }

  const hasPersonal = uniqueScopes.includes('personal');
  const sharedScopes = uniqueScopes.filter((scope) => scope !== 'personal');

  const clauses: string[] = [];

  if (hasPersonal) {
    clauses.push("(m.scope = 'personal' AND m.tenant_id IS NULL)");
  }

  if (sharedScopes.length > 0) {
    const placeholders = sharedScopes.map(() => '?').join(', ');
    params.push(...sharedScopes);
    if (typeof tenantId === 'string' && tenantId.length > 0) {
      params.push(tenantId);
      clauses.push(`(m.scope IN (${placeholders}) AND m.tenant_id = ?)`);
    } else {
      clauses.push(`(m.scope IN (${placeholders}) AND m.tenant_id IS NULL)`);
    }
  }

  return clauses.length === 1 ? clauses[0]! : `(${clauses.join(' OR ')})`;
}

function parseJsonColumn(raw: string, column: string): Result<unknown, StorageError> {
  try {
    return ok(JSON.parse(raw) as unknown);
  } catch (cause) {
    return err(
      new StorageError('SQLITE_ERROR', `Failed to parse JSON in column "${column}"`, { cause }),
    );
  }
}

function mapRowToMemoryItem(row: MemoryItemRow): Result<MemoryItem, StorageError> {
  const relatedPaths = parseJsonColumn(row.related_paths_json, 'related_paths_json');
  if (!relatedPaths.ok) {
    return relatedPaths;
  }

  const provenance = parseJsonColumn(row.provenance_json, 'provenance_json');
  if (!provenance.ok) {
    return provenance;
  }

  const parsed = MemoryItemSchema.safeParse({
    id: row.id,
    tenant_id: row.tenant_id,
    project_id: row.project_id,
    scope: row.scope,
    epistemic_type: row.epistemic_type,
    lifecycle: row.lifecycle,
    origin: row.origin,
    title: row.title,
    summary: row.summary,
    body_md: row.body_md,
    valid_from: row.valid_from,
    valid_to: row.valid_to,
    replaces_id: row.replaces_id,
    related_paths: relatedPaths.value,
    commit_sha: row.commit_sha,
    provenance: provenance.value,
    version: row.version,
    content_hash: row.content_hash,
    updated_at: row.updated_at,
  });

  if (!parsed.success) {
    return err(
      new StorageError('SQLITE_ERROR', `Stored memory_item "${row.id}" failed schema validation`, {
        details: { id: row.id, issues: parsed.error.issues },
      }),
    );
  }

  return ok(parsed.data);
}

function mapRowToMemoryCard(row: MemoryCardRow): Result<MemoryCard, StorageError> {
  const provenance = parseJsonColumn(row.provenance_json, 'provenance_json');
  if (!provenance.ok) {
    return provenance;
  }

  const parsed = MemoryCardSchema.safeParse({
    id: row.id,
    scope: row.scope,
    epistemic_type: row.epistemic_type,
    lifecycle: row.lifecycle,
    origin: row.origin,
    title: row.title,
    summary: row.summary,
    valid_from: row.valid_from,
    provenance: provenance.value,
  });

  if (!parsed.success) {
    return err(
      new StorageError(
        'SQLITE_ERROR',
        `Stored memory_item "${row.id}" failed MemoryCard validation`,
        {
          details: { id: row.id, issues: parsed.error.issues },
        },
      ),
    );
  }

  return ok(parsed.data);
}

export class LocalDatabase {
  public readonly dbPath: string;
  private readonly db: BetterSqlite3.Database;
  private closed = false;

  private constructor(dbPath: string, db: BetterSqlite3.Database) {
    this.dbPath = dbPath;
    this.db = db;
  }

  public static open(dbPath: string): Result<LocalDatabase, StorageError> {
    const isMemory = dbPath === ':memory:';
    const resolvedPath = isMemory ? ':memory:' : path.resolve(dbPath);

    if (!isMemory) {
      try {
        mkdirSync(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });
      } catch (cause) {
        return err(
          new StorageError(
            'STORAGE_IO_ERROR',
            `Failed to create parent directory for SQLite database "${resolvedPath}"`,
            { cause },
          ),
        );
      }
    }

    let db: BetterSqlite3.Database;
    try {
      db = new DatabaseConstructor(resolvedPath);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to open SQLite database "${resolvedPath}"`, {
          cause,
        }),
      );
    }

    try {
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = NORMAL');
      db.pragma('foreign_keys = ON');
      db.pragma('busy_timeout = 5000');

      const instance = new LocalDatabase(resolvedPath, db);
      const status = instance.getPragmaStatus();

      if (
        (!isMemory && status.journal_mode !== 'wal') ||
        status.synchronous !== 1 ||
        status.foreign_keys !== 1 ||
        status.busy_timeout !== 5000
      ) {
        db.close();
        return err(
          new StorageError(
            'PRAGMA_VERIFICATION_ERROR',
            'Required SQLite PRAGMAs did not match expected configuration',
            {
              details: {
                expected: {
                  journal_mode: isMemory ? 'memory' : 'wal',
                  synchronous: 1,
                  foreign_keys: 1,
                  busy_timeout: 5000,
                },
                actual: status,
              },
            },
          ),
        );
      }

      db.exec(LOCAL_SCHEMA_DDL);
      return ok(instance);
    } catch (cause) {
      try {
        db.close();
      } catch {
        // Ignore close error while surfacing original initialization failure.
      }
      return err(
        new StorageError('SQLITE_ERROR', 'Failed to initialize SQLite PRAGMAs or schema', {
          cause,
        }),
      );
    }
  }

  public getPragmaStatus(): SqlitePragmaStatus {
    const journalMode = String(this.db.pragma('journal_mode', { simple: true })).toLowerCase();
    const synchronous = Number(this.db.pragma('synchronous', { simple: true }));
    const foreignKeys = Number(this.db.pragma('foreign_keys', { simple: true }));
    const busyTimeout = Number(this.db.pragma('busy_timeout', { simple: true }));
    return {
      journal_mode: journalMode,
      synchronous,
      foreign_keys: foreignKeys,
      busy_timeout: busyTimeout,
    };
  }

  public checkIntegrity(): SqliteIntegrityStatus {
    let quickCheckOk = false;
    try {
      const quick = String(this.db.pragma('quick_check(1)', { simple: true })).toLowerCase();
      quickCheckOk = quick === 'ok';
    } catch {
      quickCheckOk = false;
    }

    let fts5Ready = false;
    try {
      const tableRow = this.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_items_fts'",
        )
        .get() as { name: string } | undefined;
      if (tableRow !== undefined) {
        this.db.prepare('SELECT count(*) AS cnt FROM memory_items_fts').get();
        fts5Ready = true;
      }
    } catch {
      fts5Ready = false;
    }

    let itemCount = 0;
    try {
      const countRow = this.db.prepare('SELECT count(*) AS cnt FROM memory_items').get() as
        { cnt: number } | undefined;
      itemCount = typeof countRow?.cnt === 'number' && countRow.cnt >= 0 ? countRow.cnt : 0;
    } catch {
      itemCount = 0;
    }

    return {
      quick_check_ok: quickCheckOk,
      fts5_ready: fts5Ready,
      item_count: itemCount,
    };
  }

  public listTables(): string[] {
    const rows = this.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
      )
      .all() as Array<{ name: string }>;
    return rows.map((row) => row.name);
  }

  public getTableColumns(tableName: string): string[] {
    const rows = this.db.pragma(`table_info(${tableName})`) as Array<{ name: string }>;
    return rows.map((row) => row.name);
  }

  public getFilePathById(id: string): Result<string | null, StorageError> {
    try {
      const row = this.db.prepare('SELECT file_path FROM memory_items WHERE id = ?').get(id) as
        { file_path: string | null } | undefined;
      return ok(row?.file_path ?? null);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to query file_path for item "${id}"`, { cause }),
      );
    }
  }

  public upsertMemoryItem(
    item: MemoryItem,
    filePath: string | null = null,
  ): Result<void, StorageError> {
    const validated = MemoryItemSchema.safeParse(item);
    if (!validated.success) {
      return err(
        new StorageError('SQLITE_ERROR', 'Refusing to index invalid MemoryItem', {
          details: { issues: validated.error.issues },
        }),
      );
    }

    const v = validated.data;
    try {
      this.db
        .prepare(
          `INSERT INTO memory_items (
            id, tenant_id, project_id, scope, epistemic_type, lifecycle, origin,
            title, summary, body_md, valid_from, valid_to, replaces_id,
            related_paths_json, commit_sha, provenance_json, file_path,
            version, content_hash, updated_at
          ) VALUES (
            @id, @tenant_id, @project_id, @scope, @epistemic_type, @lifecycle, @origin,
            @title, @summary, @body_md, @valid_from, @valid_to, @replaces_id,
            @related_paths_json, @commit_sha, @provenance_json, @file_path,
            @version, @content_hash, @updated_at
          )
          ON CONFLICT(id) DO UPDATE SET
            tenant_id = excluded.tenant_id,
            project_id = excluded.project_id,
            scope = excluded.scope,
            epistemic_type = excluded.epistemic_type,
            lifecycle = excluded.lifecycle,
            origin = excluded.origin,
            title = excluded.title,
            summary = excluded.summary,
            body_md = excluded.body_md,
            valid_from = excluded.valid_from,
            valid_to = excluded.valid_to,
            replaces_id = excluded.replaces_id,
            related_paths_json = excluded.related_paths_json,
            commit_sha = excluded.commit_sha,
            provenance_json = excluded.provenance_json,
            file_path = excluded.file_path,
            version = excluded.version,
            content_hash = excluded.content_hash,
            updated_at = excluded.updated_at`,
        )
        .run({
          id: v.id,
          tenant_id: v.tenant_id,
          project_id: v.project_id,
          scope: v.scope,
          epistemic_type: v.epistemic_type,
          lifecycle: v.lifecycle,
          origin: v.origin,
          title: v.title,
          summary: v.summary,
          body_md: v.body_md,
          valid_from: v.valid_from,
          valid_to: v.valid_to,
          replaces_id: v.replaces_id,
          related_paths_json: JSON.stringify(v.related_paths),
          commit_sha: v.commit_sha,
          provenance_json: JSON.stringify(v.provenance),
          file_path: filePath,
          version: v.version,
          content_hash: v.content_hash,
          updated_at: v.updated_at,
        });
      return ok(undefined);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to upsert memory_item "${v.id}"`, { cause }),
      );
    }
  }

  public getMemoryItemById(
    id: string,
    access: ReadAccessFilter,
  ): Result<MemoryItem | null, StorageError> {
    const params: unknown[] = [id];
    const scopeTenantClause = buildScopeTenantWhereClause(access.scopes, access.tenantId, params);
    if (scopeTenantClause === null) {
      return ok(null);
    }

    const whereClauses = ['m.id = ?', scopeTenantClause];
    if (access.includeInactive !== true) {
      whereClauses.push("m.lifecycle = 'active'");
    }

    try {
      const row = this.db
        .prepare(`SELECT m.* FROM memory_items AS m WHERE ${whereClauses.join(' AND ')} LIMIT 1`)
        .get(...params) as MemoryItemRow | undefined;

      if (row === undefined) {
        return ok(null);
      }
      return mapRowToMemoryItem(row);
    } catch (cause) {
      return err(new StorageError('SQLITE_ERROR', `Failed to read memory_item "${id}"`, { cause }));
    }
  }

  public searchMemoryCards(input: MemorySearchQuery): Result<MemoryCard[], StorageError> {
    const limit = input.limit ?? DEFAULT_SEARCH_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) {
      return err(
        new StorageError(
          'INVALID_QUERY',
          `Search limit must be an integer between 1 and ${MAX_SEARCH_LIMIT}`,
          { details: { limit } },
        ),
      );
    }

    if (input.scopes.length === 0) {
      return ok([]);
    }

    if (input.epistemicTypes !== undefined && input.epistemicTypes.length === 0) {
      return ok([]);
    }

    const ftsQuery = buildFts5Query(input.query);
    if (ftsQuery === null) {
      return ok([]);
    }

    const params: unknown[] = [ftsQuery];
    const whereClauses: string[] = ['memory_items_fts MATCH ?', "m.lifecycle = 'active'"];

    const scopeTenantClause = buildScopeTenantWhereClause(input.scopes, input.tenantId, params);
    if (scopeTenantClause === null) {
      return ok([]);
    }
    whereClauses.push(scopeTenantClause);

    if (input.projectId !== undefined) {
      if (input.projectId === null) {
        whereClauses.push('m.project_id IS NULL');
      } else if (input.includeGlobalPersonal === true) {
        params.push(input.projectId);
        whereClauses.push("(m.project_id = ? OR (m.scope = 'personal' AND m.project_id IS NULL))");
      } else {
        params.push(input.projectId);
        whereClauses.push('m.project_id = ?');
      }
    }

    if (input.epistemicTypes !== undefined && input.epistemicTypes.length > 0) {
      const uniqueTypes = [...new Set(input.epistemicTypes)];
      const placeholders = uniqueTypes.map(() => '?').join(', ');
      params.push(...uniqueTypes);
      whereClauses.push(`m.epistemic_type IN (${placeholders})`);
    }

    params.push(limit);

    const sql = `
      SELECT
        m.id,
        m.scope,
        m.epistemic_type,
        m.lifecycle,
        m.origin,
        m.title,
        m.summary,
        m.valid_from,
        m.provenance_json,
        bm25(memory_items_fts, 0.0, 4.0, 2.0, 1.0, 1.5) AS rank
      FROM memory_items_fts
      INNER JOIN memory_items AS m ON m.rowid = memory_items_fts.rowid
      WHERE ${whereClauses.join(' AND ')}
      ORDER BY rank ASC, m.updated_at DESC
      LIMIT ?
    `;

    try {
      const rows = this.db.prepare(sql).all(...params) as MemoryCardRow[];
      const cards: MemoryCard[] = [];
      for (const row of rows) {
        const mapped = mapRowToMemoryCard(row);
        if (!mapped.ok) {
          return mapped;
        }
        cards.push(mapped.value);
      }
      return ok(cards);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', 'FTS5 search query failed', {
          cause,
          details: { ftsQuery },
        }),
      );
    }
  }

  public listContestedItems(filter: ContestedFilter): Result<MemoryCard[], StorageError> {
    const params: unknown[] = [];
    const scopeTenantClause = buildScopeTenantWhereClause(filter.scopes, filter.tenantId, params);
    if (scopeTenantClause === null) {
      return ok([]);
    }

    const whereClauses: string[] = ["m.lifecycle = 'contested'", scopeTenantClause];
    if (filter.projectId !== undefined) {
      if (filter.projectId === null) {
        whereClauses.push('m.project_id IS NULL');
      } else {
        params.push(filter.projectId);
        whereClauses.push('m.project_id = ?');
      }
    }

    try {
      const rows = this.db
        .prepare(
          `SELECT
            m.id, m.scope, m.epistemic_type, m.lifecycle, m.origin,
            m.title, m.summary, m.valid_from, m.provenance_json
          FROM memory_items AS m
          WHERE ${whereClauses.join(' AND ')}
          ORDER BY m.updated_at DESC`,
        )
        .all(...params) as MemoryCardRow[];

      const cards: MemoryCard[] = [];
      for (const row of rows) {
        const mapped = mapRowToMemoryCard(row);
        if (!mapped.ok) {
          return mapped;
        }
        cards.push(mapped.value);
      }
      return ok(cards);
    } catch (cause) {
      return err(new StorageError('SQLITE_ERROR', 'Failed to list contested items', { cause }));
    }
  }

  public listRecentActiveCards(
    filter: RecentActiveCardsFilter,
  ): Result<MemoryCard[], StorageError> {
    const limit = filter.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      return err(
        new StorageError(
          'INVALID_QUERY',
          'listRecentActiveCards limit must be an integer between 1 and 200',
          { details: { limit } },
        ),
      );
    }

    const params: unknown[] = [];
    const scopeTenantClause = buildScopeTenantWhereClause(filter.scopes, filter.tenantId, params);
    if (scopeTenantClause === null) {
      return ok([]);
    }

    const whereClauses: string[] = ["m.lifecycle = 'active'", scopeTenantClause];

    if (filter.projectId !== undefined) {
      if (filter.projectId === null) {
        whereClauses.push('m.project_id IS NULL');
      } else if (filter.includeGlobalPersonal === true) {
        params.push(filter.projectId);
        whereClauses.push("(m.project_id = ? OR (m.scope = 'personal' AND m.project_id IS NULL))");
      } else {
        params.push(filter.projectId);
        whereClauses.push('m.project_id = ?');
      }
    }

    if (filter.updatedAfter !== undefined) {
      params.push(filter.updatedAfter);
      whereClauses.push('m.updated_at > ?');
    }

    params.push(limit);

    const sql = `
      SELECT
        m.id,
        m.scope,
        m.epistemic_type,
        m.lifecycle,
        m.origin,
        m.title,
        m.summary,
        m.valid_from,
        m.provenance_json
      FROM memory_items AS m
      WHERE ${whereClauses.join(' AND ')}
      ORDER BY
        CASE m.epistemic_type
          WHEN 'constraint' THEN 1
          WHEN 'decision' THEN 2
          WHEN 'gotcha' THEN 3
          WHEN 'observation' THEN 4
          ELSE 5
        END ASC,
        m.updated_at DESC,
        m.id DESC
      LIMIT ?
    `;

    try {
      const rows = this.db.prepare(sql).all(...params) as MemoryCardRow[];
      const cards: MemoryCard[] = [];
      for (const row of rows) {
        const mapped = mapRowToMemoryCard(row);
        if (!mapped.ok) {
          return mapped;
        }
        cards.push(mapped.value);
      }
      return ok(cards);
    } catch (cause) {
      return err(new StorageError('SQLITE_ERROR', 'Failed to list recent active cards', { cause }));
    }
  }

  public replacePersonalItemsTransaction(
    entries: readonly IndexedPersonalEntry[],
  ): Result<number, StorageError> {
    try {
      const deletePersonalStmt = this.db.prepare(
        "DELETE FROM memory_items WHERE scope = 'personal'",
      );
      const insertStmt = this.db.prepare(
        `INSERT INTO memory_items (
          id, tenant_id, project_id, scope, epistemic_type, lifecycle, origin,
          title, summary, body_md, valid_from, valid_to, replaces_id,
          related_paths_json, commit_sha, provenance_json, file_path,
          version, content_hash, updated_at
        ) VALUES (
          @id, @tenant_id, @project_id, @scope, @epistemic_type, @lifecycle, @origin,
          @title, @summary, @body_md, @valid_from, @valid_to, @replaces_id,
          @related_paths_json, @commit_sha, @provenance_json, @file_path,
          @version, @content_hash, @updated_at
        )`,
      );
      const rebuildFtsStmt = this.db.prepare(
        "INSERT INTO memory_items_fts(memory_items_fts) VALUES('rebuild')",
      );

      const runTx = this.db.transaction((items: readonly IndexedPersonalEntry[]): number => {
        deletePersonalStmt.run();
        for (const entry of items) {
          const v = entry.item;
          insertStmt.run({
            id: v.id,
            tenant_id: v.tenant_id,
            project_id: v.project_id,
            scope: v.scope,
            epistemic_type: v.epistemic_type,
            lifecycle: v.lifecycle,
            origin: v.origin,
            title: v.title,
            summary: v.summary,
            body_md: v.body_md,
            valid_from: v.valid_from,
            valid_to: v.valid_to,
            replaces_id: v.replaces_id,
            related_paths_json: JSON.stringify(v.related_paths),
            commit_sha: v.commit_sha,
            provenance_json: JSON.stringify(v.provenance),
            file_path: entry.relativePath,
            version: v.version,
            content_hash: v.content_hash,
            updated_at: v.updated_at,
          });
        }
        rebuildFtsStmt.run();
        return items.length;
      });

      const count = runTx(entries);
      return ok(count);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', 'Failed to rebuild personal items index transactionally', {
          cause,
        }),
      );
    }
  }

  public saveHandoffPacket(packet: HandoffPacket): Result<void, StorageError> {
    const validated = HandoffPacketSchema.safeParse(packet);
    if (!validated.success) {
      return err(
        new StorageError('SQLITE_ERROR', 'Refusing to save invalid HandoffPacket', {
          details: { issues: validated.error.issues },
        }),
      );
    }

    const p = validated.data;
    try {
      this.db
        .prepare(
          `INSERT INTO handoff_packets (
            id, repo_id, agent_from, branch, head_sha, diff_stat,
            modified_files_json, failing_checks_json, summary,
            next_steps_json, open_questions_json, blockers_json,
            checksum, created_at
          ) VALUES (
            @id, @repo_id, @agent_from, @branch, @head_sha, @diff_stat,
            @modified_files_json, @failing_checks_json, @summary,
            @next_steps_json, @open_questions_json, @blockers_json,
            @checksum, @created_at
          )`,
        )
        .run({
          id: p.id,
          repo_id: p.repo_id,
          agent_from: p.agent_from,
          branch: p.branch,
          head_sha: p.head_sha,
          diff_stat: p.diff_stat,
          modified_files_json: JSON.stringify(p.modified_files),
          failing_checks_json: JSON.stringify(p.failing_checks),
          summary: p.summary,
          next_steps_json: JSON.stringify(p.next_steps),
          open_questions_json: JSON.stringify(p.open_questions),
          blockers_json: JSON.stringify(p.blockers),
          checksum: p.checksum,
          created_at: p.created_at,
        });
      return ok(undefined);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to save HandoffPacket "${p.id}"`, { cause }),
      );
    }
  }

  public getLatestHandoffPacket(repoId: string): Result<HandoffPacket | null, StorageError> {
    try {
      const row = this.db
        .prepare(
          'SELECT * FROM handoff_packets WHERE repo_id = ? ORDER BY created_at DESC, id DESC LIMIT 1',
        )
        .get(repoId) as HandoffPacketRow | undefined;

      if (row === undefined) {
        return ok(null);
      }

      const modifiedFiles = parseJsonColumn(row.modified_files_json, 'modified_files_json');
      if (!modifiedFiles.ok) return modifiedFiles;
      const failingChecks = parseJsonColumn(row.failing_checks_json, 'failing_checks_json');
      if (!failingChecks.ok) return failingChecks;
      const nextSteps = parseJsonColumn(row.next_steps_json, 'next_steps_json');
      if (!nextSteps.ok) return nextSteps;
      const openQuestions = parseJsonColumn(row.open_questions_json, 'open_questions_json');
      if (!openQuestions.ok) return openQuestions;
      const blockers = parseJsonColumn(row.blockers_json, 'blockers_json');
      if (!blockers.ok) return blockers;

      const parsed = HandoffPacketSchema.safeParse({
        id: row.id,
        repo_id: row.repo_id,
        agent_from: row.agent_from,
        branch: row.branch,
        head_sha: row.head_sha,
        diff_stat: row.diff_stat,
        modified_files: modifiedFiles.value,
        failing_checks: failingChecks.value,
        summary: row.summary,
        next_steps: nextSteps.value,
        open_questions: openQuestions.value,
        blockers: blockers.value,
        checksum: row.checksum,
        created_at: row.created_at,
      });

      if (!parsed.success) {
        return err(
          new StorageError('SQLITE_ERROR', `Stored HandoffPacket "${row.id}" failed validation`, {
            details: { issues: parsed.error.issues },
          }),
        );
      }

      return ok(parsed.data);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to read latest HandoffPacket for "${repoId}"`, {
          cause,
        }),
      );
    }
  }

  public saveMemoryReceipt(receipt: MemoryReceipt): Result<void, StorageError> {
    const validated = MemoryReceiptSchema.safeParse(receipt);
    if (!validated.success) {
      return err(
        new StorageError('SQLITE_ERROR', 'Refusing to save invalid MemoryReceipt', {
          details: { issues: validated.error.issues },
        }),
      );
    }

    const r = validated.data;
    try {
      this.db
        .prepare(
          `INSERT INTO memory_receipts (
            id, session_id, agent, repo_id, injected_item_ids_json,
            token_count, bootstrap_hash, created_at
          ) VALUES (
            @id, @session_id, @agent, @repo_id, @injected_item_ids_json,
            @token_count, @bootstrap_hash, @created_at
          )`,
        )
        .run({
          id: r.id,
          session_id: r.session_id,
          agent: r.agent,
          repo_id: r.repo_id,
          injected_item_ids_json: JSON.stringify(r.injected_item_ids),
          token_count: r.token_count,
          bootstrap_hash: r.bootstrap_hash,
          created_at: r.created_at,
        });
      return ok(undefined);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to save MemoryReceipt "${r.id}"`, { cause }),
      );
    }
  }

  public getMemoryReceiptById(id: string): Result<MemoryReceipt | null, StorageError> {
    try {
      const row = this.db.prepare('SELECT * FROM memory_receipts WHERE id = ? LIMIT 1').get(id) as
        MemoryReceiptRow | undefined;

      if (row === undefined) {
        return ok(null);
      }

      const injectedIds = parseJsonColumn(row.injected_item_ids_json, 'injected_item_ids_json');
      if (!injectedIds.ok) return injectedIds;

      const parsed = MemoryReceiptSchema.safeParse({
        id: row.id,
        session_id: row.session_id,
        agent: row.agent,
        repo_id: row.repo_id,
        injected_item_ids: injectedIds.value,
        token_count: row.token_count,
        bootstrap_hash: row.bootstrap_hash,
        created_at: row.created_at,
      });

      if (!parsed.success) {
        return err(
          new StorageError('SQLITE_ERROR', `Stored MemoryReceipt "${row.id}" failed validation`, {
            details: { issues: parsed.error.issues },
          }),
        );
      }

      return ok(parsed.data);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to read MemoryReceipt "${id}"`, { cause }),
      );
    }
  }

  public getLatestMemoryReceipt(repoId: string): Result<MemoryReceipt | null, StorageError> {
    try {
      const row = this.db
        .prepare(
          'SELECT * FROM memory_receipts WHERE repo_id = ? ORDER BY created_at DESC, id DESC LIMIT 1',
        )
        .get(repoId) as MemoryReceiptRow | undefined;

      if (row === undefined) {
        return ok(null);
      }

      const injectedIds = parseJsonColumn(row.injected_item_ids_json, 'injected_item_ids_json');
      if (!injectedIds.ok) return injectedIds;

      const parsed = MemoryReceiptSchema.safeParse({
        id: row.id,
        session_id: row.session_id,
        agent: row.agent,
        repo_id: row.repo_id,
        injected_item_ids: injectedIds.value,
        token_count: row.token_count,
        bootstrap_hash: row.bootstrap_hash,
        created_at: row.created_at,
      });

      if (!parsed.success) {
        return err(
          new StorageError('SQLITE_ERROR', `Stored MemoryReceipt "${row.id}" failed validation`, {
            details: { issues: parsed.error.issues },
          }),
        );
      }

      return ok(parsed.data);
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to read latest MemoryReceipt for "${repoId}"`, {
          cause,
        }),
      );
    }
  }

  public close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }
}
