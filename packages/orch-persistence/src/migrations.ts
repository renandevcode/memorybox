import type BetterSqlite3 from 'better-sqlite3';

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
  readonly rebuildsReferencedTable?: boolean;
}

const TASK_RUNS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS task_runs (
  run_id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  work_item_id TEXT,
  base_sha TEXT NOT NULL,
  target_ref TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN (
    'QUEUED', 'CLAIMED', 'PREPARING', 'EXECUTING', 'GATE_RUNNING',
    'REVIEWING', 'INTEGRATING', 'RETRY_QUEUED', 'BLOCKED_ON_DECISION',
    'BLOCKED_ON_HUMAN', 'WAITING_QUOTA', 'RECOVERING', 'APPROVED',
    'FAILED_TERMINAL', 'CANCELLED'
  )),
  fencing_token INTEGER NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  repair_attempts_used INTEGER NOT NULL DEFAULT 0 CHECK (repair_attempts_used >= 0),
  model_calls_used INTEGER NOT NULL DEFAULT 0 CHECK (model_calls_used >= 0),
  estimated_cost_usd REAL NOT NULL DEFAULT 0 CHECK (estimated_cost_usd >= 0),
  last_diff_hash TEXT,
  last_failure_fingerprint TEXT,
  last_gate_feedback TEXT,
  snapshot_id TEXT,
  briefing_hash TEXT,
  worktree_path TEXT,
  blocked_reason TEXT,
  integrated_commit TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  FOREIGN KEY (plan_id, task_id) REFERENCES tasks (plan_id, task_id) ON DELETE CASCADE
);`;

const MIGRATION_001_SQL = `
CREATE TABLE IF NOT EXISTS fencing_sequences (
  seq_name TEXT PRIMARY KEY,
  current_value INTEGER NOT NULL CHECK (current_value >= 0)
);

INSERT OR IGNORE INTO fencing_sequences (seq_name, current_value)
VALUES ('global_fencing_token', 0);

CREATE TABLE IF NOT EXISTS plans (
  plan_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL CHECK (version >= 1),
  work_item_id TEXT,
  repo_path TEXT NOT NULL,
  base_ref TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  spec_hash TEXT NOT NULL UNIQUE,
  spec_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('IMPORTED', 'APPROVED', 'RUNNING', 'COMPLETED', 'CANCELLED')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  plan_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  title TEXT NOT NULL,
  objective TEXT NOT NULL,
  depends_on_json TEXT NOT NULL,
  touches_paths_json TEXT NOT NULL,
  forbidden_paths_json TEXT NOT NULL,
  acceptance_json TEXT NOT NULL,
  authorized_effects_json TEXT NOT NULL,
  derived_risk_level INTEGER NOT NULL CHECK (derived_risk_level BETWEEN 0 AND 3),
  effective_risk_level INTEGER NOT NULL CHECK (effective_risk_level BETWEEN 0 AND 3),
  max_repair_attempts INTEGER NOT NULL CHECK (max_repair_attempts >= 0),
  max_wall_minutes INTEGER NOT NULL CHECK (max_wall_minutes > 0),
  max_idle_minutes INTEGER NOT NULL CHECK (max_idle_minutes > 0),
  max_model_calls INTEGER NOT NULL CHECK (max_model_calls > 0),
  task_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (plan_id, task_id),
  FOREIGN KEY (plan_id) REFERENCES plans (plan_id) ON DELETE CASCADE
);

${TASK_RUNS_TABLE_SQL}

CREATE INDEX IF NOT EXISTS idx_task_runs_state ON task_runs (state);
CREATE INDEX IF NOT EXISTS idx_task_runs_plan_task ON task_runs (plan_id, task_id);

CREATE TABLE IF NOT EXISTS leases (
  run_id TEXT PRIMARY KEY,
  holder_id TEXT NOT NULL,
  fencing_token INTEGER NOT NULL CHECK (fencing_token >= 1),
  acquired_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  FOREIGN KEY (run_id) REFERENCES task_runs (run_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS attempts (
  attempt_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  attempt_number INTEGER NOT NULL CHECK (attempt_number >= 1),
  role TEXT NOT NULL CHECK (role IN ('maker', 'checker', 'architect')),
  status TEXT NOT NULL CHECK (status IN ('RUNNING', 'COMPLETED', 'FAILED', 'NEEDS_DECISION', 'RECOVERED', 'CANCELLED')),
  diff_hash TEXT,
  failure_fingerprint TEXT,
  counted_against_repair INTEGER NOT NULL DEFAULT 0 CHECK (counted_against_repair IN (0, 1)),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  FOREIGN KEY (run_id) REFERENCES task_runs (run_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_attempts_run ON attempts (run_id, attempt_number);

CREATE TABLE IF NOT EXISTS executions (
  execution_id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT,
  cli_version TEXT,
  billing_mode TEXT NOT NULL DEFAULT 'subscription',
  status TEXT NOT NULL CHECK (status IN ('SPAWNED', 'EXITED', 'TIMED_OUT', 'KILLED', 'INFRA_FAILURE', 'RECOVERED')),
  pid INTEGER,
  pgid INTEGER,
  proc_start_time TEXT,
  exit_code INTEGER,
  signal TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  stdout_path TEXT,
  stderr_path TEXT,
  summary TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  FOREIGN KEY (attempt_id) REFERENCES attempts (attempt_id) ON DELETE CASCADE,
  FOREIGN KEY (run_id) REFERENCES task_runs (run_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_executions_status ON executions (status);
CREATE INDEX IF NOT EXISTS idx_executions_run ON executions (run_id);

CREATE TABLE IF NOT EXISTS gate_runs (
  gate_run_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  execution_id TEXT,
  gate_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('passed', 'failed', 'errored', 'skipped')),
  exit_code INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  config_sha TEXT,
  failure_fingerprint TEXT,
  output_redacted TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (run_id) REFERENCES task_runs (run_id) ON DELETE CASCADE,
  FOREIGN KEY (attempt_id) REFERENCES attempts (attempt_id) ON DELETE CASCADE,
  FOREIGN KEY (execution_id) REFERENCES executions (execution_id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_gate_runs_run ON gate_runs (run_id, created_at);

CREATE TABLE IF NOT EXISTS reviews (
  review_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  execution_id TEXT,
  checker_provider TEXT NOT NULL,
  checker_model TEXT,
  verdict TEXT NOT NULL CHECK (verdict IN ('APPROVED', 'REJECTED_WITH_EVIDENCE', 'CONCERNS', 'UNAVAILABLE')),
  scope_compliant INTEGER NOT NULL CHECK (scope_compliant IN (0, 1)),
  summary TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  concerns_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (run_id) REFERENCES task_runs (run_id) ON DELETE CASCADE,
  FOREIGN KEY (attempt_id) REFERENCES attempts (attempt_id) ON DELETE CASCADE,
  FOREIGN KEY (execution_id) REFERENCES executions (execution_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS decisions (
  decision_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  execution_id TEXT,
  challenge_id TEXT NOT NULL UNIQUE,
  target_type TEXT NOT NULL CHECK (target_type IN ('plan', 'decision', 'quarantine')),
  content_hash TEXT NOT NULL,
  nonce TEXT NOT NULL,
  required_channel TEXT NOT NULL CHECK (required_channel IN ('telegram', 'interactive_verified')),
  risk_level INTEGER NOT NULL CHECK (risk_level BETWEEN 0 AND 3),
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'APPROVED', 'DENIED', 'EXPIRED')),
  question_json TEXT NOT NULL,
  chosen_option_id TEXT,
  answered_by TEXT,
  human_message_id TEXT,
  scope TEXT NOT NULL DEFAULT 'work_item' CHECK (scope IN ('work_item', 'project', 'org')),
  reusable INTEGER NOT NULL DEFAULT 0 CHECK (reusable IN (0, 1)),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  FOREIGN KEY (run_id) REFERENCES task_runs (run_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS integration_intents (
  integration_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  fencing_token INTEGER NOT NULL CHECK (fencing_token >= 1),
  target_ref TEXT NOT NULL,
  expected_head TEXT NOT NULL,
  ref_existed INTEGER NOT NULL DEFAULT 0 CHECK (ref_existed IN (0, 1)),
  candidate_commit TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'COMMITTED', 'ABORTED', 'CONFLICT')),
  error_detail TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (run_id) REFERENCES task_runs (run_id) ON DELETE CASCADE,
  FOREIGN KEY (attempt_id) REFERENCES attempts (attempt_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_integration_intents_status ON integration_intents (status);
CREATE INDEX IF NOT EXISTS idx_integration_intents_run ON integration_intents (run_id);

CREATE TABLE IF NOT EXISTS provider_health (
  provider TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('HEALTHY', 'COOLDOWN', 'DISABLED')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  last_error_kind TEXT,
  last_error_at TEXT,
  resume_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  stream TEXT NOT NULL,
  stream_seq INTEGER NOT NULL CHECK (stream_seq >= 1),
  run_id TEXT,
  event_type TEXT NOT NULL,
  fencing_token INTEGER,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (stream, stream_seq)
);

CREATE INDEX IF NOT EXISTS idx_events_run ON events (run_id, seq);

CREATE TABLE IF NOT EXISTS outbox (
  outbox_id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  stream TEXT NOT NULL,
  stream_seq INTEGER NOT NULL CHECK (stream_seq >= 1),
  event_type TEXT NOT NULL,
  envelope_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DELIVERED', 'FAILED')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_retry_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox (status, next_retry_at);
`;

const MIGRATION_002_SQL = `
ALTER TABLE task_runs ADD COLUMN last_decision_feedback TEXT;
ALTER TABLE task_runs ADD COLUMN last_deny_cause TEXT;

ALTER TABLE decisions ADD COLUMN is_security_critical INTEGER NOT NULL DEFAULT 0 CHECK (is_security_critical IN (0, 1));
ALTER TABLE decisions ADD COLUMN last_deny_cause TEXT;
ALTER TABLE decisions ADD COLUMN telegram_chat_id TEXT;
ALTER TABLE decisions ADD COLUMN telegram_message_id INTEGER;
ALTER TABLE decisions ADD COLUMN card_sent_at TEXT;
ALTER TABLE decisions ADD COLUMN card_send_count INTEGER NOT NULL DEFAULT 0 CHECK (card_send_count >= 0);
ALTER TABLE decisions ADD COLUMN rule_proposed INTEGER NOT NULL DEFAULT 0 CHECK (rule_proposed IN (0, 1));

CREATE INDEX IF NOT EXISTS idx_decisions_status_expires ON decisions (status, expires_at);
CREATE INDEX IF NOT EXISTS idx_decisions_run ON decisions (run_id, created_at);

CREATE TABLE IF NOT EXISTS telegram_bot_state (
  state_key TEXT PRIMARY KEY,
  int_value INTEGER,
  text_value TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS telegram_updates (
  update_id INTEGER PRIMARY KEY,
  from_id INTEGER,
  chat_id INTEGER,
  chat_type TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('callback_query', 'message', 'ignored')),
  authorized INTEGER NOT NULL CHECK (authorized IN (0, 1)),
  payload_redacted TEXT NOT NULL,
  processed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS telegram_daily_cards (
  card_log_id TEXT PRIMARY KEY,
  utc_day TEXT NOT NULL,
  decision_id TEXT NOT NULL,
  is_security_bypass INTEGER NOT NULL DEFAULT 0 CHECK (is_security_bypass IN (0, 1)),
  telegram_message_id INTEGER,
  sent_at TEXT NOT NULL,
  FOREIGN KEY (decision_id) REFERENCES decisions (decision_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_telegram_daily_cards_day ON telegram_daily_cards (utc_day);
`;

const MIGRATION_003_SQL = `
CREATE TABLE outbox_v3 (
  outbox_id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  stream TEXT NOT NULL,
  stream_seq INTEGER NOT NULL CHECK (stream_seq >= 1),
  event_type TEXT NOT NULL,
  envelope_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SENT', 'FAILED_RETRYABLE', 'FAILED_PERMANENT')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TEXT,
  last_error TEXT,
  receipt_status TEXT CHECK (receipt_status IN ('accepted', 'duplicate', 'rejected')),
  persisted_sequence INTEGER CHECK (persisted_sequence >= 0),
  projected_sequence INTEGER CHECK (projected_sequence >= 0),
  created_at TEXT NOT NULL,
  sent_at TEXT
);

INSERT INTO outbox_v3 (
  outbox_id, event_id, stream, stream_seq, event_type, envelope_json, status,
  attempts, next_attempt_at, last_error, created_at, sent_at
)
SELECT
  outbox_id,
  event_id,
  stream,
  stream_seq,
  event_type,
  envelope_json,
  CASE status
    WHEN 'DELIVERED' THEN 'SENT'
    WHEN 'FAILED' THEN 'FAILED_RETRYABLE'
    ELSE 'PENDING'
  END,
  attempts,
  next_retry_at,
  last_error,
  created_at,
  delivered_at
FROM outbox;

DROP TABLE outbox;
ALTER TABLE outbox_v3 RENAME TO outbox;

CREATE INDEX IF NOT EXISTS idx_outbox_status_next_attempt ON outbox (status, next_attempt_at);

CREATE TABLE IF NOT EXISTS memory_exposures (
  exposure_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  execution_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  fact_id TEXT NOT NULL,
  fact_version INTEGER NOT NULL CHECK (fact_version > 0),
  reason TEXT NOT NULL,
  estimated_tokens INTEGER NOT NULL CHECK (estimated_tokens >= 0),
  model TEXT NOT NULL,
  exposure TEXT NOT NULL CHECK (exposure IN ('injected', 'retrieved')),
  created_at TEXT NOT NULL,
  FOREIGN KEY (run_id) REFERENCES task_runs (run_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_memory_exposures_run ON memory_exposures (run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_memory_exposures_exec ON memory_exposures (execution_id);

CREATE TABLE IF NOT EXISTS verified_outcomes (
  outcome_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE,
  plan_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  execution_id TEXT NOT NULL,
  gate_status TEXT NOT NULL CHECK (gate_status IN ('passed', 'failed', 'errored', 'skipped')),
  failure_fingerprints_json TEXT NOT NULL,
  checker_verdict TEXT NOT NULL CHECK (checker_verdict IN ('APPROVED', 'REJECTED_WITH_EVIDENCE', 'CONCERNS', 'UNAVAILABLE')),
  repair_count INTEGER NOT NULL CHECK (repair_count >= 0),
  integrated INTEGER NOT NULL CHECK (integrated IN (0, 1)),
  input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
  cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  first_pass_provisional INTEGER NOT NULL CHECK (first_pass_provisional IN (0, 1)),
  first_pass_confirmed_7d INTEGER CHECK (first_pass_confirmed_7d IN (0, 1)),
  created_at TEXT NOT NULL,
  FOREIGN KEY (run_id) REFERENCES task_runs (run_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_verified_outcomes_plan ON verified_outcomes (plan_id, created_at);

CREATE TABLE IF NOT EXISTS shadow_resolutions (
  shadow_id TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  recommended_option_id TEXT,
  recommended_risk_level INTEGER CHECK (recommended_risk_level BETWEEN 0 AND 3),
  abstained INTEGER NOT NULL CHECK (abstained IN (0, 1)),
  rationale_redacted TEXT NOT NULL,
  citations_json TEXT NOT NULL,
  citations_valid INTEGER NOT NULL CHECK (citations_valid IN (0, 1)),
  citation_errors_json TEXT NOT NULL,
  latency_ms INTEGER NOT NULL CHECK (latency_ms >= 0),
  human_chosen_option_id TEXT,
  agreed_with_human INTEGER CHECK (agreed_with_human IN (0, 1)),
  created_at TEXT NOT NULL,
  audited_at TEXT,
  FOREIGN KEY (decision_id) REFERENCES decisions (decision_id) ON DELETE CASCADE,
  FOREIGN KEY (run_id) REFERENCES task_runs (run_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_shadow_resolutions_decision ON shadow_resolutions (decision_id);
CREATE INDEX IF NOT EXISTS idx_shadow_resolutions_run ON shadow_resolutions (run_id, created_at);

CREATE TABLE IF NOT EXISTS plan_approvals (
  challenge_id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  spec_hash TEXT NOT NULL,
  nonce TEXT NOT NULL,
  required_channel TEXT NOT NULL CHECK (required_channel IN ('telegram', 'interactive_verified')),
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'APPROVED', 'DENIED', 'EXPIRED')),
  approved_by TEXT,
  human_message_id TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_plan_approvals_spec_hash ON plan_approvals (spec_hash, status);
`;

const MIGRATION_004_SQL = `
ALTER TABLE plan_approvals ADD COLUMN spec_json TEXT;
ALTER TABLE plan_approvals ADD COLUMN task_risks_json TEXT;
ALTER TABLE plan_approvals ADD COLUMN last_deny_cause TEXT;
ALTER TABLE plan_approvals ADD COLUMN telegram_chat_id TEXT;
ALTER TABLE plan_approvals ADD COLUMN telegram_message_id INTEGER;
ALTER TABLE plan_approvals ADD COLUMN card_sent_at TEXT;
ALTER TABLE plan_approvals ADD COLUMN card_send_count INTEGER NOT NULL DEFAULT 0 CHECK (card_send_count >= 0);

CREATE INDEX IF NOT EXISTS idx_plan_approvals_status_expires ON plan_approvals (status, expires_at);

ALTER TABLE shadow_resolutions ADD COLUMN resolution_mode TEXT NOT NULL DEFAULT 'shadow' CHECK (resolution_mode IN ('shadow', 'active'));
ALTER TABLE shadow_resolutions ADD COLUMN severe_error INTEGER NOT NULL DEFAULT 0 CHECK (severe_error IN (0, 1));
ALTER TABLE shadow_resolutions ADD COLUMN severe_error_reason TEXT;
ALTER TABLE shadow_resolutions ADD COLUMN work_item_id TEXT;
ALTER TABLE shadow_resolutions ADD COLUMN plan_id TEXT;

CREATE INDEX IF NOT EXISTS idx_shadow_resolutions_mode_scope
  ON shadow_resolutions (resolution_mode, work_item_id, plan_id);
`;

const MIGRATION_005_SQL = `
CREATE TABLE IF NOT EXISTS learning_findings (
  finding_id TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('lint_test', 'anchored_fact', 'skill_candidate', 'review_flag')),
  status TEXT NOT NULL CHECK (status IN ('shadow', 'proposed_emitted', 'dismissed')),
  fingerprint TEXT NOT NULL,
  anchor TEXT NOT NULL,
  distinct_work_items INTEGER NOT NULL CHECK (distinct_work_items >= 0),
  occurrences INTEGER NOT NULL CHECK (occurrences >= 0),
  evidence_json TEXT NOT NULL,
  proposal_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_learning_findings_kind ON learning_findings (kind, status);

CREATE TABLE IF NOT EXISTS learning_runs (
  learning_run_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('shadow')),
  window_json TEXT NOT NULL,
  thresholds_json TEXT NOT NULL,
  report_hash TEXT NOT NULL,
  findings_count INTEGER NOT NULL CHECK (findings_count >= 0),
  started_at TEXT NOT NULL
);
`;

const MIGRATION_006_SQL = `
ALTER TABLE executions ADD COLUMN adapter TEXT CHECK (adapter IN ('claude', 'codex', 'agy'));
ALTER TABLE executions ADD COLUMN model_provider TEXT;
ALTER TABLE executions ADD COLUMN model_id TEXT;
ALTER TABLE executions ADD COLUMN quota_pool_id TEXT;
ALTER TABLE executions ADD COLUMN identity_verified INTEGER NOT NULL DEFAULT 0 CHECK (identity_verified IN (0, 1));
ALTER TABLE executions ADD COLUMN contributed_diff INTEGER CHECK (contributed_diff IN (0, 1));
UPDATE executions SET contributed_diff = 0 WHERE provider GLOB 'gate:*';
ALTER TABLE decisions ADD COLUMN agent_instruction_diff_hash TEXT;
`;

const MIGRATION_007_SQL = `
${TASK_RUNS_TABLE_SQL.replace('IF NOT EXISTS task_runs', 'task_runs_next')
  .replace("'WAITING_QUOTA'", "'WAITING_QUOTA', 'WAITING_CAPACITY'")
  .replace(
    '  FOREIGN KEY (plan_id, task_id)',
    `  last_decision_feedback TEXT,
  last_deny_cause TEXT,
  capacity_resume_state TEXT CHECK (capacity_resume_state IN ('QUEUED', 'RETRY_QUEUED')),
  capacity_wait_ms INTEGER NOT NULL DEFAULT 0 CHECK (capacity_wait_ms >= 0),
  pending_review_hash TEXT,
  FOREIGN KEY (plan_id, task_id)`,
  )}
INSERT INTO task_runs_next (
  run_id, plan_id, task_id, work_item_id, base_sha, target_ref, state, fencing_token,
  repair_attempts_used, model_calls_used, estimated_cost_usd, last_diff_hash,
  last_failure_fingerprint, last_gate_feedback, snapshot_id, briefing_hash, worktree_path,
  blocked_reason, integrated_commit, created_at, updated_at, completed_at,
  last_decision_feedback, last_deny_cause
) SELECT * FROM task_runs;
DROP TABLE task_runs;
ALTER TABLE task_runs_next RENAME TO task_runs;
CREATE INDEX idx_task_runs_state ON task_runs (state);
CREATE INDEX idx_task_runs_plan_task ON task_runs (plan_id, task_id);

ALTER TABLE executions ADD COLUMN invocation_outcome TEXT;
ALTER TABLE executions ADD COLUMN repair_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE executions ADD COLUMN capacity_wait_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE executions ADD COLUMN failover_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE executions ADD COLUMN gate_first_pass INTEGER CHECK (gate_first_pass IN (0, 1));
CREATE VIEW attempt_receipts AS
SELECT a.attempt_id, a.run_id, e.execution_id, a.role, e.adapter, e.model_provider,
       e.model_id, e.quota_pool_id, e.gate_first_pass, e.repair_count,
       e.input_tokens AS tokens_in, e.output_tokens AS tokens_out,
       e.duration_ms AS wall_ms, e.capacity_wait_ms, e.failover_count,
       COALESCE(e.invocation_outcome, e.status) AS outcome
FROM attempts a JOIN executions e ON e.attempt_id = a.attempt_id
WHERE e.adapter IS NOT NULL;
`;

const MIGRATION_008_SQL = `
CREATE TABLE provider_policy (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  allowed_providers_json TEXT NOT NULL,
  excluded_providers_json TEXT NOT NULL,
  preferred_order_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;
const MIGRATION_009_SQL = `
CREATE TABLE approved_plan_snapshots (
  challenge_id TEXT PRIMARY KEY REFERENCES plan_approvals(challenge_id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL,
  spec_id TEXT NOT NULL,
  plan_digest TEXT NOT NULL,
  spec_digest TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  facts_digest TEXT NOT NULL,
  policy_digest TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE acceptance_evidence (
  plan_id TEXT NOT NULL,
  criterion_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  evidence_type TEXT NOT NULL CHECK (evidence_type IN ('test', 'lint', 'contract', 'review', 'human')),
  verified INTEGER NOT NULL CHECK (verified IN (0, 1)),
  source_ref TEXT NOT NULL,
  details TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (plan_id, criterion_id, evidence_type)
);
`;

const MIGRATION_010_SQL = `
CREATE TABLE council_sessions (
  session_id TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('DRAFT','BRIEF_FROZEN','INDEPENDENT_REVIEWS','CROSS_REVIEW_OPTIONAL','SYNTHESIZED','RESOLVED','CANCELLED','TIMED_OUT','WAITING_CAPACITY')),
  brief_json TEXT NOT NULL,
  brief_digest TEXT NOT NULL,
  context_snapshot_json TEXT NOT NULL,
  policy_version INTEGER NOT NULL CHECK (policy_version >= 1),
  requested_at TEXT NOT NULL,
  deadline_at TEXT NOT NULL,
  warning TEXT,
  synthesis_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE council_reviews (
  session_id TEXT NOT NULL REFERENCES council_sessions(session_id) ON DELETE CASCADE,
  round INTEGER NOT NULL CHECK (round IN (1,2)),
  reviewer_label TEXT NOT NULL,
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (session_id, round, reviewer_label)
);
CREATE TABLE council_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES council_sessions(session_id) ON DELETE CASCADE,
  from_state TEXT,
  to_state TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_council_events_session ON council_events(session_id, seq);
`;

const MIGRATION_011_SQL = `
CREATE TABLE council_resolutions (
  session_id TEXT PRIMARY KEY REFERENCES council_sessions(session_id) ON DELETE CASCADE,
  choice TEXT NOT NULL,
  justification TEXT NOT NULL,
  memorybox_proposal_id TEXT,
  resolved_at TEXT NOT NULL
);
`;

const MIGRATION_012_SQL = `
ALTER TABLE executions ADD COLUMN skill_pack_digests TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(skill_pack_digests) AND json_type(skill_pack_digests) = 'array');
DROP VIEW attempt_receipts;
CREATE VIEW attempt_receipts AS
SELECT a.attempt_id, a.run_id, e.execution_id, a.role, e.adapter, e.model_provider,
       e.model_id, e.quota_pool_id, e.gate_first_pass, e.repair_count,
       e.input_tokens AS tokens_in, e.output_tokens AS tokens_out,
       e.duration_ms AS wall_ms, e.capacity_wait_ms, e.failover_count,
       COALESCE(e.invocation_outcome, e.status) AS outcome, e.skill_pack_digests
FROM attempts a JOIN executions e ON e.attempt_id = a.attempt_id
WHERE e.adapter IS NOT NULL;
`;

const MIGRATION_013_SQL = `
CREATE TABLE IF NOT EXISTS telegram_run_notifications (
  dedupe_key TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('APPROVED', 'BLOCKED_ON_HUMAN', 'FAILED_TERMINAL')),
  event_seq INTEGER,
  telegram_message_id INTEGER,
  sent_at TEXT NOT NULL,
  FOREIGN KEY (run_id) REFERENCES task_runs (run_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_telegram_run_notifications_run
  ON telegram_run_notifications (run_id, state);
`;

const MIGRATION_014_SQL = `
CREATE TABLE IF NOT EXISTS plan_cards (
  plan_id TEXT NOT NULL,
  card_number INTEGER NOT NULL CHECK (card_number >= 1),
  task_id TEXT NOT NULL,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  done_when_json TEXT NOT NULL,
  depends_on_json TEXT NOT NULL,
  touches_paths_json TEXT NOT NULL,
  out_of_scope TEXT NOT NULL DEFAULT '',
  max_minutes INTEGER NOT NULL CHECK (max_minutes > 0),
  max_attempts INTEGER NOT NULL CHECK (max_attempts >= 0),
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'running', 'verifying', 'done', 'waiting', 'blocked')),
  handoff_note TEXT,
  commit_sha TEXT,
  branch_name TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (plan_id, card_number),
  UNIQUE (plan_id, task_id),
  FOREIGN KEY (plan_id, task_id) REFERENCES tasks (plan_id, task_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_plan_cards_plan_status
  ON plan_cards (plan_id, status);

CREATE TABLE IF NOT EXISTS plan_anticipated_questions (
  plan_id TEXT NOT NULL,
  question_index INTEGER NOT NULL CHECK (question_index BETWEEN 1 AND 3),
  question TEXT NOT NULL,
  suggested_default TEXT NOT NULL,
  chosen_answer TEXT NOT NULL,
  approved_with_plan INTEGER NOT NULL DEFAULT 1 CHECK (approved_with_plan IN (0, 1)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (plan_id, question_index),
  FOREIGN KEY (plan_id) REFERENCES plans (plan_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS plan_publications (
  publication_id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  base_ref TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  head_sha TEXT,
  card_numbers_json TEXT NOT NULL,
  consolidated_review_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (consolidated_review_status IN ('PENDING', 'PASSED', 'FAILED', 'SKIPPED')),
  consolidated_review_summary TEXT,
  push_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (push_status IN ('PENDING', 'PUSHED', 'FAILED', 'SKIPPED')),
  pr_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (pr_status IN ('PENDING', 'CREATED', 'RECONCILED', 'FAILED', 'SKIPPED')),
  pr_number INTEGER,
  pr_url TEXT,
  handoff_proposals_emitted INTEGER NOT NULL DEFAULT 0 CHECK (handoff_proposals_emitted >= 0),
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (plan_id, branch_name),
  FOREIGN KEY (plan_id) REFERENCES plans (plan_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_plan_publications_plan
  ON plan_publications (plan_id);

INSERT OR IGNORE INTO plan_cards (
  plan_id, card_number, task_id, title, goal, done_when_json, depends_on_json,
  touches_paths_json, out_of_scope, max_minutes, max_attempts, status,
  commit_sha, branch_name, created_at, updated_at
)
SELECT
  t.plan_id,
  ROW_NUMBER() OVER (PARTITION BY t.plan_id ORDER BY t.rowid),
  t.task_id,
  t.title,
  t.objective,
  t.acceptance_json,
  t.depends_on_json,
  t.touches_paths_json,
  '',
  t.max_wall_minutes,
  t.max_repair_attempts,
  CASE COALESCE(r.state, 'QUEUED')
    WHEN 'APPROVED' THEN 'done'
    WHEN 'CLAIMED' THEN 'running'
    WHEN 'PREPARING' THEN 'running'
    WHEN 'EXECUTING' THEN 'running'
    WHEN 'RECOVERING' THEN 'running'
    WHEN 'GATE_RUNNING' THEN 'verifying'
    WHEN 'REVIEWING' THEN 'verifying'
    WHEN 'INTEGRATING' THEN 'verifying'
    WHEN 'WAITING_CAPACITY' THEN 'waiting'
    WHEN 'WAITING_QUOTA' THEN 'waiting'
    WHEN 'BLOCKED_ON_DECISION' THEN 'blocked'
    WHEN 'BLOCKED_ON_HUMAN' THEN 'blocked'
    WHEN 'FAILED_TERMINAL' THEN 'blocked'
    WHEN 'CANCELLED' THEN 'blocked'
    ELSE 'todo'
  END,
  r.integrated_commit,
  'orch/' || t.plan_id,
  t.created_at,
  COALESCE(r.updated_at, t.created_at)
FROM tasks t
LEFT JOIN task_runs r ON r.plan_id = t.plan_id AND r.task_id = t.task_id;
`;

const MIGRATION_015_SQL = `
CREATE TABLE IF NOT EXISTS telegram_memory_review_cards (
  item_id TEXT PRIMARY KEY,
  lifecycle TEXT NOT NULL CHECK (lifecycle IN ('proposed', 'contested')),
  scope TEXT NOT NULL,
  epistemic_type TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  origin TEXT NOT NULL,
  telegram_chat_id TEXT NOT NULL,
  telegram_message_id INTEGER,
  utc_day TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'SENT' CHECK (status IN ('SENT', 'APPROVED', 'REJECTED', 'ALREADY_RESOLVED')),
  sent_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_tg_mem_review_day ON telegram_memory_review_cards (utc_day);
`;

export const ORCHESTRATOR_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: '001_initial_schema',
    sql: MIGRATION_001_SQL,
  },
  {
    version: 2,
    name: '002_p1b_decisions_and_telegram',
    sql: MIGRATION_002_SQL,
  },
  {
    version: 3,
    name: '003_p1c_outbox_telemetry_shadow_and_plan_approvals',
    sql: MIGRATION_003_SQL,
  },
  {
    version: 4,
    name: '004_p3b_plan_approvals_and_l2_resolver',
    sql: MIGRATION_004_SQL,
  },
  {
    version: 5,
    name: '005_p4_learning_shadow',
    sql: MIGRATION_005_SQL,
  },
  { version: 6, name: '006_checker_provenance', sql: MIGRATION_006_SQL },
  {
    version: 7,
    name: '007_capacity_and_attempt_receipts',
    sql: MIGRATION_007_SQL,
    rebuildsReferencedTable: true,
  },
  { version: 8, name: '008_provider_policy', sql: MIGRATION_008_SQL },
  { version: 9, name: '009_blackboard_snapshots_and_acceptance', sql: MIGRATION_009_SQL },
  { version: 10, name: '010_council_sessions', sql: MIGRATION_010_SQL },
  { version: 11, name: '011_council_resolutions', sql: MIGRATION_011_SQL },
  { version: 12, name: '012_skill_pack_receipts', sql: MIGRATION_012_SQL },
  { version: 13, name: '013_telegram_run_notifications', sql: MIGRATION_013_SQL },
  { version: 14, name: '014_sequential_cards_and_publication', sql: MIGRATION_014_SQL },
  { version: 15, name: '015_telegram_memory_review_cards', sql: MIGRATION_015_SQL },
];

export function runOrchestratorMigrations(db: BetterSqlite3.Database): number[] {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedRows = db
    .prepare('SELECT version FROM schema_migrations ORDER BY version ASC')
    .all() as Array<{ readonly version: number }>;
  const applied = new Set(appliedRows.map((row) => row.version));

  const newlyApplied: number[] = [];
  const insertMigration = db.prepare(
    'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
  );

  for (const migration of ORCHESTRATOR_MIGRATIONS) {
    if (applied.has(migration.version)) {
      continue;
    }
    const applyTx = db.transaction(() => {
      // Another process may have applied this migration while we waited for the write lock.
      if (db.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(migration.version)) {
        return false;
      }
      db.exec(migration.sql);
      if (
        migration.rebuildsReferencedTable &&
        db.prepare('PRAGMA foreign_key_check').all().length > 0
      ) {
        throw new Error('Orchestrator migration would violate foreign keys');
      }
      insertMigration.run(migration.version, migration.name, new Date().toISOString());
      return true;
    });
    const restoreForeignKeys =
      migration.rebuildsReferencedTable && db.pragma('foreign_keys', { simple: true }) === 1;
    if (restoreForeignKeys) db.pragma('foreign_keys = OFF');
    try {
      if (applyTx.immediate()) newlyApplied.push(migration.version);
    } finally {
      if (restoreForeignKeys) db.pragma('foreign_keys = ON');
    }
  }

  return newlyApplied;
}
