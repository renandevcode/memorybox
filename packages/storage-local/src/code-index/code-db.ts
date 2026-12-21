import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { err, ok, type Result } from '@memorybox/core';
import BetterSqlite3 from 'better-sqlite3';
import { StorageError } from '../errors.js';
import { CODE_INDEX_SCHEMA_DDL } from './schema.js';
import { TypeScriptCodeParser } from './ts-parser.js';
import type {
  CodeBfsQueryInput,
  CodeBfsQueryResult,
  CodeEdgeKind,
  CodeExpansionPointer,
  CodeIndexMetaRecord,
  CodeIndexReport,
  CodeParser,
  CodeSnippet,
  CodeSnippetRelation,
  CodeSymbolKind,
  CodeSymbolRecord,
  IndexRepositoryInput,
} from './types.js';

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.memorybox',
  '.orchestrator',
  '.next',
  '.turbo',
]);

const DEFAULT_BFS_BUDGET_MS = 15;
const DEFAULT_MAX_SNIPPETS = 8;
const DEFAULT_MAX_LINES_PER_SNIPPET = 40;
const DEFAULT_MAX_POINTERS = 16;

interface CodeIndexMetaRow {
  repo_id: string;
  repo_path: string;
  base_commit: string | null;
  index_revision: string;
  file_count: number;
  symbol_count: number;
  edge_count: number;
  updated_at: string;
}

interface CodeSymbolRow {
  repo_id: string;
  symbol_key: string;
  path: string;
  name: string;
  kind: CodeSymbolKind;
  start_line: number;
  end_line: number;
  signature: string;
  body_hash: string;
  exported: number;
}

interface CodeEdgeRow {
  from_symbol_key: string;
  to_symbol_key: string;
  edge_kind: CodeEdgeKind;
  from_path: string;
  to_path: string | null;
  target_name: string | null;
}

function normalizePosix(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function walkSupportedFiles(repoRoot: string, parsers: readonly CodeParser[]): string[] {
  const results: string[] = [];
  const stack: string[] = [repoRoot];

  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        stack.push(path.join(current, entry.name));
      } else if (entry.isFile()) {
        const absPath = path.join(current, entry.name);
        const relPath = normalizePosix(path.relative(repoRoot, absPath));
        if (parsers.some((parser) => parser.supports(relPath))) {
          results.push(relPath);
        }
      }
    }
  }

  results.sort();
  return results;
}

function matchesTouchPath(filePath: string, touchPattern: string): boolean {
  const normalizedFile = normalizePosix(filePath);
  const normalizedTouch = normalizePosix(touchPattern).replace(/\/+$/, '');
  if (normalizedTouch.length === 0) {
    return false;
  }
  if (normalizedFile === normalizedTouch) {
    return true;
  }
  if (normalizedTouch.includes('*')) {
    const prefix = normalizedTouch.slice(0, normalizedTouch.indexOf('*')).replace(/\/+$/, '');
    if (prefix.length === 0) {
      return true;
    }
    return normalizedFile === prefix || normalizedFile.startsWith(`${prefix}/`);
  }
  return normalizedFile.startsWith(`${normalizedTouch}/`);
}

function removeCorruptDbFiles(resolvedPath: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    const target = `${resolvedPath}${suffix}`;
    try {
      fs.unlinkSync(target);
    } catch {
      // Ignore if file does not exist.
    }
  }
}

function mapSymbolRow(row: CodeSymbolRow): CodeSymbolRecord {
  return {
    repo_id: row.repo_id,
    symbol_key: row.symbol_key,
    path: row.path,
    name: row.name,
    kind: row.kind,
    start_line: row.start_line,
    end_line: row.end_line,
    signature: row.signature,
    body_hash: row.body_hash,
    exported: row.exported === 1,
  };
}

function sliceCodeFromLines(
  lines: readonly string[],
  startLine: number,
  endLine: number,
  maxLines: number,
): { readonly code: string; readonly clampedEndLine: number } {
  const zeroStart = Math.max(0, startLine - 1);
  const cappedEnd = Math.min(
    lines.length,
    Math.max(startLine, Math.min(endLine, startLine + maxLines - 1)),
  );
  const slice = lines.slice(zeroStart, cappedEnd);
  const numbered = slice.map((line, idx) => `${String(zeroStart + idx + 1)}: ${line}`);
  if (endLine > cappedEnd) {
    numbered.push(`... (${String(endLine - cappedEnd)} more lines omitted)`);
  }
  return {
    code: numbered.join('\n'),
    clampedEndLine: cappedEnd,
  };
}

export interface CodeIndexDatabaseOptions {
  readonly parsers?: readonly CodeParser[];
}

/**
 * Disposable, 100% rebuildable `~/.memorybox/code.db` projection (SQLite WAL).
 * If removed or corrupted, `CodeIndexDatabase.open()` automatically recreates it cleanly
 * without losing any canonical knowledge.
 */
export class CodeIndexDatabase {
  public readonly dbPath: string;
  private readonly db: BetterSqlite3.Database;
  private readonly parsers: readonly CodeParser[];
  private closed = false;

  private constructor(dbPath: string, db: BetterSqlite3.Database, parsers: readonly CodeParser[]) {
    this.dbPath = dbPath;
    this.db = db;
    this.parsers = parsers;
  }

  public static open(
    dbPath: string,
    options: CodeIndexDatabaseOptions = {},
  ): Result<CodeIndexDatabase, StorageError> {
    const parsers = options.parsers ?? [new TypeScriptCodeParser()];
    const isMemory = dbPath === ':memory:';
    const resolvedPath = isMemory ? ':memory:' : path.resolve(dbPath);

    if (!isMemory) {
      try {
        fs.mkdirSync(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });
      } catch (cause) {
        return err(
          new StorageError(
            'STORAGE_IO_ERROR',
            `Failed to create directory for code.db at "${resolvedPath}"`,
            { cause },
          ),
        );
      }
    }

    const tryInit = (): BetterSqlite3.Database => {
      const db = new BetterSqlite3(resolvedPath);
      try {
        if (!isMemory) {
          const check = String(db.pragma('quick_check', { simple: true })).toLowerCase();
          if (check !== 'ok') {
            throw new Error(`code.db failed quick_check: ${check}`);
          }
        }
        db.pragma('journal_mode = WAL');
        db.pragma('synchronous = NORMAL');
        db.pragma('foreign_keys = ON');
        db.pragma('busy_timeout = 5000');
        db.exec(CODE_INDEX_SCHEMA_DDL);
        return db;
      } catch (initError) {
        try {
          db.close();
        } catch {
          // Ignore close error during recovery.
        }
        throw initError;
      }
    };

    try {
      return ok(new CodeIndexDatabase(resolvedPath, tryInit(), parsers));
    } catch (firstError) {
      // Disposable projection: automatically wipe and recreate on corruption
      if (!isMemory) {
        removeCorruptDbFiles(resolvedPath);
        try {
          return ok(new CodeIndexDatabase(resolvedPath, tryInit(), parsers));
        } catch (secondError) {
          return err(
            new StorageError(
              'SQLITE_ERROR',
              `Failed to initialize rebuildable code.db at "${resolvedPath}"`,
              { cause: secondError },
            ),
          );
        }
      }
      return err(
        new StorageError('SQLITE_ERROR', 'Failed to initialize in-memory code.db', {
          cause: firstError,
        }),
      );
    }
  }

  public close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

  public getMeta(repoId: string): Result<CodeIndexMetaRecord | null, StorageError> {
    try {
      const row = this.db
        .prepare('SELECT * FROM code_index_meta WHERE repo_id = ? LIMIT 1')
        .get(repoId) as CodeIndexMetaRow | undefined;
      if (row === undefined) {
        return ok(null);
      }
      return ok({
        repo_id: row.repo_id,
        repo_path: row.repo_path,
        base_commit: row.base_commit,
        index_revision: row.index_revision,
        file_count: row.file_count,
        symbol_count: row.symbol_count,
        edge_count: row.edge_count,
        updated_at: row.updated_at,
      });
    } catch (cause) {
      return err(
        new StorageError('SQLITE_ERROR', `Failed to read code_index_meta for "${repoId}"`, {
          cause,
        }),
      );
    }
  }

  public listSymbolsForPath(
    repoId: string,
    relativePath: string,
  ): Result<CodeSymbolRecord[], StorageError> {
    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM code_symbols
           WHERE repo_id = ? AND path = ?
           ORDER BY start_line ASC, symbol_key ASC`,
        )
        .all(repoId, normalizePosix(relativePath)) as CodeSymbolRow[];
      return ok(rows.map(mapSymbolRow));
    } catch (cause) {
      return err(
        new StorageError(
          'SQLITE_ERROR',
          `Failed to list code symbols for "${repoId}:${relativePath}"`,
          { cause },
        ),
      );
    }
  }

  public indexRepository(input: IndexRepositoryInput): Result<CodeIndexReport, StorageError> {
    const startedAt = performance.now();
    const resolvedRepoPath = path.resolve(input.repoPath);
    const nowIso = input.nowIso ?? new Date().toISOString();

    if (!fs.existsSync(resolvedRepoPath)) {
      return err(
        new StorageError('NOT_FOUND', `Repository path does not exist: "${resolvedRepoPath}"`),
      );
    }

    const supportedFiles = walkSupportedFiles(resolvedRepoPath, this.parsers);
    const knownFileSet = new Set(supportedFiles);

    try {
      const existingRows = this.db
        .prepare('SELECT path, sha256 FROM code_files WHERE repo_id = ?')
        .all(input.repoId) as Array<{ readonly path: string; readonly sha256: string }>;
      const existingHashes = new Map<string, string>();
      for (const row of existingRows) {
        existingHashes.set(row.path, row.sha256);
      }

      const filesToDelete: string[] = [];
      for (const existingPath of existingHashes.keys()) {
        if (input.forceRebuild === true || !knownFileSet.has(existingPath)) {
          filesToDelete.push(existingPath);
        }
      }

      interface PendingFileWrite {
        readonly path: string;
        readonly sha256: string;
        readonly parsed: ReturnType<CodeParser['parse']>;
      }

      const filesToWrite: PendingFileWrite[] = [];
      let filesSkipped = 0;

      for (const relPath of supportedFiles) {
        const absPath = path.join(resolvedRepoPath, relPath);
        let content: string;
        try {
          content = fs.readFileSync(absPath, 'utf8');
        } catch {
          continue;
        }
        const hash = sha256Hex(content);
        if (input.forceRebuild !== true && existingHashes.get(relPath) === hash) {
          filesSkipped += 1;
          continue;
        }
        const parser = this.parsers.find((p) => p.supports(relPath));
        if (parser === undefined) {
          continue;
        }
        const parsed = parser.parse({
          relativePath: relPath,
          content,
          knownRepoFiles: knownFileSet,
        });
        filesToWrite.push({ path: relPath, sha256: hash, parsed });
      }

      const deleteFileStmt = this.db.prepare(
        'DELETE FROM code_files WHERE repo_id = ? AND path = ?',
      );
      const upsertFileStmt = this.db.prepare(
        `INSERT INTO code_files (
          repo_id, path, sha256, base_commit, language, is_test, line_count, indexed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(repo_id, path) DO UPDATE SET
          sha256 = excluded.sha256,
          base_commit = excluded.base_commit,
          language = excluded.language,
          is_test = excluded.is_test,
          line_count = excluded.line_count,
          indexed_at = excluded.indexed_at`,
      );
      const deleteSymbolsStmt = this.db.prepare(
        'DELETE FROM code_symbols WHERE repo_id = ? AND path = ?',
      );
      const deleteEdgesStmt = this.db.prepare(
        'DELETE FROM code_edges WHERE repo_id = ? AND from_path = ?',
      );
      const insertSymbolStmt = this.db.prepare(
        `INSERT OR REPLACE INTO code_symbols (
          repo_id, symbol_key, path, name, kind, start_line, end_line, signature, body_hash, exported
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertEdgeStmt = this.db.prepare(
        `INSERT OR REPLACE INTO code_edges (
          repo_id, from_symbol_key, to_symbol_key, edge_kind, from_path, to_path, target_name
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const updateBaseCommitStmt = this.db.prepare(
        'UPDATE code_files SET base_commit = ? WHERE repo_id = ?',
      );

      const tx = this.db.transaction(() => {
        if (input.forceRebuild === true) {
          this.db.prepare('DELETE FROM code_files WHERE repo_id = ?').run(input.repoId);
        } else {
          for (const removed of filesToDelete) {
            deleteFileStmt.run(input.repoId, removed);
          }
        }

        for (const item of filesToWrite) {
          upsertFileStmt.run(
            input.repoId,
            item.path,
            item.sha256,
            input.baseCommit,
            item.parsed.language,
            item.parsed.is_test ? 1 : 0,
            item.parsed.line_count,
            nowIso,
          );
          deleteSymbolsStmt.run(input.repoId, item.path);
          deleteEdgesStmt.run(input.repoId, item.path);

          for (const sym of item.parsed.symbols) {
            insertSymbolStmt.run(
              input.repoId,
              sym.symbol_key,
              sym.path,
              sym.name,
              sym.kind,
              sym.start_line,
              sym.end_line,
              sym.signature,
              sym.body_hash,
              sym.exported ? 1 : 0,
            );
          }

          for (const edge of item.parsed.edges) {
            insertEdgeStmt.run(
              input.repoId,
              edge.from_symbol_key,
              edge.to_symbol_key,
              edge.edge_kind,
              edge.from_path,
              edge.to_path,
              edge.target_name,
            );
          }
        }

        // Keep base_commit synchronized for skipped files too when HEAD advances cleanly
        updateBaseCommitStmt.run(input.baseCommit, input.repoId);

        const counts = this.db
          .prepare(
            `SELECT
              (SELECT COUNT(*) FROM code_files WHERE repo_id = ?) AS file_count,
              (SELECT COUNT(*) FROM code_symbols WHERE repo_id = ?) AS symbol_count,
              (SELECT COUNT(*) FROM code_edges WHERE repo_id = ?) AS edge_count`,
          )
          .get(input.repoId, input.repoId, input.repoId) as {
          readonly file_count: number;
          readonly symbol_count: number;
          readonly edge_count: number;
        };

        const hashRows = this.db
          .prepare('SELECT path, sha256 FROM code_files WHERE repo_id = ? ORDER BY path ASC')
          .all(input.repoId) as Array<{ readonly path: string; readonly sha256: string }>;
        const revDigest = sha256Hex(
          `${input.baseCommit ?? 'none'}:${hashRows.map((r) => `${r.path}=${r.sha256}`).join('\n')}`,
        ).slice(0, 16);
        const indexRevision = `code:${revDigest}`;

        this.db
          .prepare(
            `INSERT INTO code_index_meta (
              repo_id, repo_path, base_commit, index_revision,
              file_count, symbol_count, edge_count, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(repo_id) DO UPDATE SET
              repo_path = excluded.repo_path,
              base_commit = excluded.base_commit,
              index_revision = excluded.index_revision,
              file_count = excluded.file_count,
              symbol_count = excluded.symbol_count,
              edge_count = excluded.edge_count,
              updated_at = excluded.updated_at`,
          )
          .run(
            input.repoId,
            resolvedRepoPath,
            input.baseCommit,
            indexRevision,
            counts.file_count,
            counts.symbol_count,
            counts.edge_count,
            nowIso,
          );

        return {
          indexRevision,
          symbolCount: counts.symbol_count,
          edgeCount: counts.edge_count,
        };
      });

      const summary = tx();
      const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;

      return ok({
        repoId: input.repoId,
        repoPath: resolvedRepoPath,
        baseCommit: input.baseCommit,
        indexRevision: summary.indexRevision,
        filesScanned: supportedFiles.length,
        filesIndexed: filesToWrite.length,
        filesSkipped,
        filesRemoved: input.forceRebuild === true ? existingRows.length : filesToDelete.length,
        symbolCount: summary.symbolCount,
        edgeCount: summary.edgeCount,
        durationMs,
      });
    } catch (cause) {
      return err(
        new StorageError(
          'SQLITE_ERROR',
          `Failed to index repository "${input.repoId}" in code.db`,
          {
            cause,
          },
        ),
      );
    }
  }

  /**
   * Bounded iterative BFS strictly capped at depth 1 and `maxBudgetMs` (default 15ms).
   * - Depth 0: direct symbols in `touchesPaths` with real source slices.
   * - Depth 1: immediate `imports`/`extends`, immediate callers (`calls`/`imports` inbound),
   *   and related tests (`tests` inbound), emitting real snippets + expansion pointers.
   * - Best-effort: returns `stale: true` if repo is unindexed or `base_commit !== baseSha`.
   */
  public queryBfsDepth1(input: CodeBfsQueryInput): CodeBfsQueryResult {
    const startedAt = performance.now();
    const maxBudgetMs = Math.max(1, input.maxBudgetMs ?? DEFAULT_BFS_BUDGET_MS);
    const maxSnippets = Math.max(1, input.maxSnippets ?? DEFAULT_MAX_SNIPPETS);
    const maxLinesPerSnippet = Math.max(
      5,
      input.maxLinesPerSnippet ?? DEFAULT_MAX_LINES_PER_SNIPPET,
    );
    const maxPointers = Math.max(1, input.maxPointers ?? DEFAULT_MAX_POINTERS);

    if (this.closed) {
      return {
        stale: true,
        staleReason: 'db_unavailable',
        snippets: [],
        pointers: [],
        symbols: [],
        elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
        budgetExceeded: false,
      };
    }

    const metaRes = this.getMeta(input.repoId);
    if (!metaRes.ok) {
      return {
        stale: true,
        staleReason: 'db_unavailable',
        snippets: [],
        pointers: [],
        symbols: [],
        elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
        budgetExceeded: false,
      };
    }

    const meta = metaRes.value;
    if (meta === null) {
      return {
        stale: true,
        staleReason: 'not_indexed',
        snippets: [],
        pointers: [],
        symbols: [],
        elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
        budgetExceeded: false,
      };
    }

    if (meta.base_commit === null || meta.base_commit !== input.baseSha) {
      return {
        stale: true,
        staleReason: 'base_commit_mismatch',
        indexRevision: meta.index_revision,
        indexedBaseCommit: meta.base_commit,
        snippets: [],
        pointers: [],
        symbols: [],
        elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
        budgetExceeded: false,
      };
    }

    const repoRoot = input.repoPath ?? meta.repo_path;
    const isWithinBudget = (): boolean => performance.now() - startedAt < maxBudgetMs;

    const allIndexedPaths = (
      this.db
        .prepare('SELECT path FROM code_files WHERE repo_id = ? ORDER BY path ASC')
        .all(input.repoId) as Array<{ readonly path: string }>
    ).map((r) => r.path);

    const seedPaths: string[] = [];
    const seenSeedPaths = new Set<string>();
    for (const touch of input.touchesPaths) {
      for (const candidate of allIndexedPaths) {
        if (!seenSeedPaths.has(candidate) && matchesTouchPath(candidate, touch)) {
          seenSeedPaths.add(candidate);
          seedPaths.push(candidate);
        }
      }
    }

    if (seedPaths.length === 0) {
      return {
        stale: false,
        indexRevision: meta.index_revision,
        indexedBaseCommit: meta.base_commit,
        snippets: [],
        pointers: [],
        symbols: [],
        elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
        budgetExceeded: false,
      };
    }

    const fileLinesCache = new Map<string, readonly string[] | null>();
    const readFileLines = (relPath: string): readonly string[] | null => {
      if (fileLinesCache.has(relPath)) {
        return fileLinesCache.get(relPath) ?? null;
      }
      const absPath = path.resolve(repoRoot, relPath);
      if (!absPath.startsWith(path.resolve(repoRoot))) {
        fileLinesCache.set(relPath, null);
        return null;
      }
      try {
        const content = fs.readFileSync(absPath, 'utf8');
        const lines = content.split(/\r?\n/);
        fileLinesCache.set(relPath, lines);
        return lines;
      } catch {
        fileLinesCache.set(relPath, null);
        return null;
      }
    };

    const selectSymbolsForFile = this.db.prepare(
      `SELECT * FROM code_symbols
       WHERE repo_id = ? AND path = ?
       ORDER BY
         CASE kind
           WHEN 'function' THEN 1
           WHEN 'class' THEN 2
           WHEN 'method' THEN 3
           WHEN 'interface' THEN 4
           WHEN 'type' THEN 5
           WHEN 'enum' THEN 6
           WHEN 'const' THEN 7
           WHEN 'test' THEN 8
           ELSE 9
         END ASC,
         exported DESC,
         start_line ASC
       LIMIT 16`,
    );
    const selectOutgoingEdges = this.db.prepare(
      `SELECT from_symbol_key, to_symbol_key, edge_kind, from_path, to_path, target_name
       FROM code_edges
       WHERE repo_id = ? AND from_path = ? AND to_path IS NOT NULL
         AND edge_kind IN ('imports', 'extends', 'calls')
       LIMIT 32`,
    );
    const selectInboundEdges = this.db.prepare(
      `SELECT from_symbol_key, to_symbol_key, edge_kind, from_path, to_path, target_name
       FROM code_edges
       WHERE repo_id = ? AND to_path = ?
         AND edge_kind IN ('calls', 'imports', 'tests', 'extends')
       LIMIT 32`,
    );

    const snippets: CodeSnippet[] = [];
    const pointers: CodeExpansionPointer[] = [];
    const includedSymbols: string[] = [];
    const seenSymbolKeys = new Set<string>();
    const visitedPaths = new Set<string>();
    let budgetExceeded = false;

    interface QueueNode {
      readonly filePath: string;
      readonly depth: 0 | 1;
      readonly relation: CodeSnippetRelation;
    }

    const queue: QueueNode[] = [];
    for (const seedPath of seedPaths) {
      visitedPaths.add(seedPath);
      queue.push({ filePath: seedPath, depth: 0, relation: 'direct' });
    }

    let cursor = 0;
    while (cursor < queue.length) {
      if (!isWithinBudget()) {
        budgetExceeded = true;
        break;
      }

      const current = queue[cursor++]!;
      const rows = selectSymbolsForFile.all(input.repoId, current.filePath) as CodeSymbolRow[];
      const nonFileRows = rows.filter((r) => r.kind !== 'file');
      const targetRows = nonFileRows.length > 0 ? nonFileRows : rows;

      const maxForFile = current.depth === 0 ? 4 : 2;
      const lines = readFileLines(current.filePath);
      let snippetsAddedForFile = 0;

      for (const sym of targetRows) {
        if (seenSymbolKeys.has(sym.symbol_key)) {
          continue;
        }
        seenSymbolKeys.add(sym.symbol_key);
        includedSymbols.push(sym.symbol_key);

        if (lines !== null && snippets.length < maxSnippets && snippetsAddedForFile < maxForFile) {
          const lineBudget =
            current.depth === 0 ? maxLinesPerSnippet : Math.min(20, maxLinesPerSnippet);
          const sliced = sliceCodeFromLines(lines, sym.start_line, sym.end_line, lineBudget);
          snippets.push({
            symbol_key: sym.symbol_key,
            path: sym.path,
            name: sym.name,
            kind: sym.kind,
            start_line: sym.start_line,
            end_line: sliced.clampedEndLine,
            relation: current.relation,
            depth: current.depth,
            signature: sym.signature,
            code: sliced.code,
          });
          snippetsAddedForFile += 1;
        } else if (pointers.length < maxPointers) {
          pointers.push({
            symbol_key: sym.symbol_key,
            path: sym.path,
            start_line: sym.start_line,
            end_line: sym.end_line,
            relation: current.relation,
            signature: sym.signature,
          });
        }
      }

      // Strictly cap BFS expansion at depth 1 (expand only depth 0 nodes)
      if (current.depth === 0 && isWithinBudget()) {
        const outgoing = selectOutgoingEdges.all(input.repoId, current.filePath) as CodeEdgeRow[];
        for (const edge of outgoing) {
          if (edge.to_path === null || visitedPaths.has(edge.to_path)) {
            continue;
          }
          visitedPaths.add(edge.to_path);
          const rel: CodeSnippetRelation = edge.edge_kind === 'extends' ? 'extends' : 'imports';
          queue.push({ filePath: edge.to_path, depth: 1, relation: rel });
        }

        const inbound = selectInboundEdges.all(input.repoId, current.filePath) as CodeEdgeRow[];
        for (const edge of inbound) {
          if (visitedPaths.has(edge.from_path)) {
            continue;
          }
          visitedPaths.add(edge.from_path);
          const rel: CodeSnippetRelation =
            edge.edge_kind === 'tests'
              ? 'test'
              : edge.edge_kind === 'extends'
                ? 'extends'
                : 'caller';
          queue.push({ filePath: edge.from_path, depth: 1, relation: rel });
        }
      }
    }

    return {
      stale: false,
      indexRevision: meta.index_revision,
      indexedBaseCommit: meta.base_commit,
      snippets,
      pointers,
      symbols: includedSymbols,
      elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
      budgetExceeded,
    };
  }
}
