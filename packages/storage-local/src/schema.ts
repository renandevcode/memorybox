export const LOCAL_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS memory_items (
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
  authority TEXT CHECK (authority IS NULL OR authority IN ('observation', 'convention', 'decision', 'policy')),
  anchor TEXT,
  audience_json TEXT,
  related_paths_json TEXT NOT NULL DEFAULT '[]',
  commit_sha TEXT,
  provenance_json TEXT NOT NULL,
  file_path TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  content_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  fts_doc_tokens INTEGER
);

CREATE INDEX IF NOT EXISTS idx_items_lookup
  ON memory_items (scope, project_id, lifecycle, updated_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_items_fts USING fts5(
  id UNINDEXED,
  title,
  summary,
  body_md,
  related_paths_json,
  content='memory_items',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS memory_items_ai AFTER INSERT ON memory_items BEGIN
  INSERT INTO memory_items_fts(rowid, id, title, summary, body_md, related_paths_json)
  VALUES (new.rowid, new.id, new.title, new.summary, new.body_md, new.related_paths_json);
END;

CREATE TRIGGER IF NOT EXISTS memory_items_ad AFTER DELETE ON memory_items BEGIN
  INSERT INTO memory_items_fts(memory_items_fts, rowid, id, title, summary, body_md, related_paths_json)
  VALUES ('delete', old.rowid, old.id, old.title, old.summary, old.body_md, old.related_paths_json);
END;

CREATE TRIGGER IF NOT EXISTS memory_items_au AFTER UPDATE OF id, title, summary, body_md, related_paths_json ON memory_items BEGIN
  INSERT INTO memory_items_fts(memory_items_fts, rowid, id, title, summary, body_md, related_paths_json)
  VALUES ('delete', old.rowid, old.id, old.title, old.summary, old.body_md, old.related_paths_json);
  INSERT INTO memory_items_fts(rowid, id, title, summary, body_md, related_paths_json)
  VALUES (new.rowid, new.id, new.title, new.summary, new.body_md, new.related_paths_json);
END;

CREATE TABLE IF NOT EXISTS handoff_packets (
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

CREATE INDEX IF NOT EXISTS idx_handoff_repo_created
  ON handoff_packets (repo_id, created_at DESC);

CREATE TABLE IF NOT EXISTS memory_receipts (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  handoff_id TEXT,
  injected_item_ids_json TEXT NOT NULL,
  token_count INTEGER NOT NULL,
  bootstrap_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_receipts_repo_created
  ON memory_receipts (repo_id, created_at DESC);

CREATE TABLE IF NOT EXISTS memory_review_audit (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES memory_items(id),
  target_item_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('approve', 'reject', 'conflict_contested', 'resolve_contested')),
  actor_id TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('human', 'system')),
  previous_lifecycle TEXT NOT NULL CHECK (previous_lifecycle IN ('proposed', 'active', 'superseded', 'expired', 'contested', 'rejected')),
  new_lifecycle TEXT NOT NULL CHECK (new_lifecycle IN ('proposed', 'active', 'superseded', 'expired', 'contested', 'rejected')),
  reason TEXT,
  channel TEXT NOT NULL DEFAULT 'cli' CHECK (channel IN ('cli', 'telegram_hitl')),
  approved_by TEXT,
  human_message_id TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_review_audit_item
  ON memory_review_audit (item_id, created_at DESC);

CREATE TABLE IF NOT EXISTS sync_outbox (
  operation_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  expected_version INTEGER NOT NULL,
  operation_type TEXT NOT NULL CHECK (operation_type IN ('PROPOSE_ITEM', 'SUPERSEDE_ITEM', 'SEND_NOTIFY', 'ACK_NOTIFY')),
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'failed_conflict', 'failed_unauthorized', 'acked')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lease_state (
  tenant_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  acl_version INTEGER NOT NULL,
  sync_cursor BIGINT NOT NULL DEFAULT 0,
  lease_issued_at TEXT NOT NULL,
  lease_expires_at TEXT NOT NULL,
  last_seen_utc TEXT NOT NULL,
  lease_signature TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS team_notifications (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  project_id TEXT,
  from_principal_id TEXT NOT NULL,
  to_principal_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  ref_memory_id TEXT,
  urgent INTEGER NOT NULL DEFAULT 0,
  acked_at TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  sender_signature TEXT
);

CREATE INDEX IF NOT EXISTS idx_local_notifications_pending
  ON team_notifications (tenant_id, to_principal_id, acked_at, expires_at, urgent DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS telemetry_events (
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

CREATE INDEX IF NOT EXISTS idx_telemetry_type_created
  ON telemetry_events (event_type, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_telemetry_created
  ON telemetry_events (created_at DESC);

CREATE TABLE IF NOT EXISTS work_items (
  work_item_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  epoch INTEGER NOT NULL DEFAULT 0 CHECK (epoch >= 0),
  title TEXT NOT NULL,
  touches_paths_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'completed', 'archived', 'aliased')),
  lease_owner TEXT CHECK (lease_owner IS NULL OR lease_owner IN ('human', 'orchestrator')),
  lease_run_id TEXT,
  alias_of TEXT REFERENCES work_items(work_item_id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_work_items_repo_updated
  ON work_items (repo_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_work_items_alias
  ON work_items (alias_of);

CREATE TABLE IF NOT EXISTS work_checkpoints (
  checkpoint_id TEXT PRIMARY KEY,
  work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  source TEXT NOT NULL CHECK (source IN ('interactive_hook', 'explicit_handoff', 'orchestrator_outbox', 'manual')),
  provider TEXT NOT NULL,
  base_commit TEXT,
  workspace_digest TEXT,
  objective TEXT NOT NULL,
  verified_json TEXT NOT NULL DEFAULT '[]',
  changes_json TEXT NOT NULL DEFAULT '[]',
  pending_json TEXT NOT NULL DEFAULT '[]',
  decisions_json TEXT NOT NULL DEFAULT '[]',
  next_action TEXT,
  conflict_flag INTEGER NOT NULL DEFAULT 0 CHECK (conflict_flag IN (0, 1)),
  created_at TEXT NOT NULL,
  UNIQUE (work_item_id, revision)
);

CREATE INDEX IF NOT EXISTS idx_work_checkpoints_item_rev
  ON work_checkpoints (work_item_id, revision DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS ingested_events (
  source_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  persisted_seq INTEGER NOT NULL UNIQUE,
  projected_seq INTEGER,
  stream TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  event_type TEXT NOT NULL,
  work_item_id TEXT,
  derived_origin TEXT NOT NULL CHECK (derived_origin IN ('human', 'agent', 'gate', 'system', 'external')),
  derived_integrity TEXT NOT NULL CHECK (derived_integrity IN ('verified', 'unverified')),
  derived_taint TEXT NOT NULL CHECK (derived_taint IN ('clean', 'tainted', 'unknown')),
  derived_review TEXT NOT NULL CHECK (derived_review IN ('unreviewed', 'approved', 'rejected')),
  payload_json TEXT NOT NULL,
  persisted_at TEXT NOT NULL,
  projected_at TEXT,
  PRIMARY KEY (source_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_ingested_events_stream_seq
  ON ingested_events (stream, seq DESC);

CREATE INDEX IF NOT EXISTS idx_ingested_events_work_item
  ON ingested_events (work_item_id, persisted_seq DESC);

CREATE TABLE IF NOT EXISTS compiled_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  work_item_id TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  execution_role TEXT NOT NULL,
  briefing_hash TEXT NOT NULL,
  briefing_redacted TEXT NOT NULL,
  fact_ids_json TEXT NOT NULL DEFAULT '[]',
  symbols_json TEXT NOT NULL DEFAULT '[]',
  degradation_reasons_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_compiled_snapshots_created
  ON compiled_snapshots (created_at DESC);

CREATE TABLE IF NOT EXISTS memory_item_embeddings (
  item_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  dims INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  vector BLOB NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (item_id, model_id),
  FOREIGN KEY (item_id) REFERENCES memory_items (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_memory_item_embeddings_model
  ON memory_item_embeddings (model_id);

CREATE TABLE IF NOT EXISTS capture_queue (
  id TEXT PRIMARY KEY,
  token_id TEXT NOT NULL,
  client_kind TEXT NOT NULL,
  user_id TEXT NOT NULL,
  tenant_id TEXT,
  project_id TEXT NOT NULL,
  text_redacted TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_attempt_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_capture_queue_due
  ON capture_queue (status, next_attempt_at);

CREATE INDEX IF NOT EXISTS idx_capture_queue_token_pending
  ON capture_queue (token_id, status);
`;
