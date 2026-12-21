/**
 * Schema DDL for the disposable, 100% rebuildable `~/.memorybox/code.db` SQLite WAL database.
 * Contains ONLY code projections (files, symbols, edges) and NEVER canonical knowledge.
 */
export const CODE_INDEX_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS code_index_meta (
  repo_id TEXT PRIMARY KEY,
  repo_path TEXT NOT NULL,
  base_commit TEXT,
  index_revision TEXT NOT NULL,
  file_count INTEGER NOT NULL DEFAULT 0,
  symbol_count INTEGER NOT NULL DEFAULT 0,
  edge_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS code_files (
  repo_id TEXT NOT NULL,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  base_commit TEXT,
  language TEXT NOT NULL,
  is_test INTEGER NOT NULL DEFAULT 0 CHECK (is_test IN (0, 1)),
  line_count INTEGER NOT NULL DEFAULT 0 CHECK (line_count >= 0),
  indexed_at TEXT NOT NULL,
  PRIMARY KEY (repo_id, path)
);

CREATE INDEX IF NOT EXISTS idx_code_files_repo_test
  ON code_files (repo_id, is_test, path);

CREATE TABLE IF NOT EXISTS code_symbols (
  repo_id TEXT NOT NULL,
  symbol_key TEXT NOT NULL,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('file', 'function', 'class', 'method', 'interface', 'type', 'enum', 'const', 'test')),
  start_line INTEGER NOT NULL CHECK (start_line >= 1),
  end_line INTEGER NOT NULL CHECK (end_line >= start_line),
  signature TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  exported INTEGER NOT NULL DEFAULT 0 CHECK (exported IN (0, 1)),
  PRIMARY KEY (repo_id, symbol_key),
  FOREIGN KEY (repo_id, path) REFERENCES code_files (repo_id, path) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_code_symbols_repo_path
  ON code_symbols (repo_id, path, start_line);

CREATE INDEX IF NOT EXISTS idx_code_symbols_repo_name
  ON code_symbols (repo_id, name);

CREATE TABLE IF NOT EXISTS code_edges (
  repo_id TEXT NOT NULL,
  from_symbol_key TEXT NOT NULL,
  to_symbol_key TEXT NOT NULL,
  edge_kind TEXT NOT NULL CHECK (edge_kind IN ('imports', 'calls', 'extends', 'tests')),
  from_path TEXT NOT NULL,
  to_path TEXT,
  target_name TEXT,
  PRIMARY KEY (repo_id, from_symbol_key, to_symbol_key, edge_kind),
  FOREIGN KEY (repo_id, from_path) REFERENCES code_files (repo_id, path) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_code_edges_from_path
  ON code_edges (repo_id, from_path, edge_kind);

CREATE INDEX IF NOT EXISTS idx_code_edges_to_path
  ON code_edges (repo_id, to_path, edge_kind);

CREATE INDEX IF NOT EXISTS idx_code_edges_from_sym
  ON code_edges (repo_id, from_symbol_key, edge_kind);

CREATE INDEX IF NOT EXISTS idx_code_edges_to_sym
  ON code_edges (repo_id, to_symbol_key, edge_kind);
`;
