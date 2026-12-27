import {
  SKILL_TEXT_MAX_BYTES,
  SkillAgentSchema,
  SkillIdentifierSchema,
  SkillScopeSchema,
} from '@memorybox/contracts';
import { z } from 'zod';
import {
  AgentKindSchema,
  EpistemicTypeSchema,
  LifecycleSchema,
  OriginSchema,
  ScopeSchema,
} from '../enums.js';
import { ContentHashSchema } from '../hash.js';
import { UlidSchema } from '../ulid.js';
import { HandoffPacketSchema } from './handoff-packet.js';
import { MemoryCardSchema, MemoryItemSchema } from './memory-item.js';
import { BOOTSTRAP_MAX_TOKENS, MemoryReceiptSchema } from './memory-receipt.js';
import {
  SanitizedNotifySummarySchema,
  TEAM_NOTIFY_MAX_LIMIT,
  TEAM_NOTIFY_MAX_TTL_HOURS,
  TeamNotificationRecordSchema,
} from './notifications.js';
import { CommitShaSchema, IsoUtcDatetimeSchema, ProvenanceSchema } from './provenance.js';
import {
  GitEvidenceSummarySchema,
  SUMMARY_MAX_COMMITS,
  SUMMARY_MAX_LIMIT,
  SummaryApprovedItemSchema,
  SummaryReceiptStatsSchema,
  SummaryReviewAuditEntrySchema,
  SummaryReviewAuditStatsSchema,
} from './summary.js';
import { WorkCheckpointSummarySchema } from './work-item.js';

export const CLIENT_KINDS = [
  'claude-code',
  'codex',
  'antigravity',
  'cli',
  'orchestrator',
  'telegram_hitl',
] as const;
export const ClientKindSchema = z.enum(CLIENT_KINDS);
export type ClientKind = z.infer<typeof ClientKindSchema>;

export const SEARCH_SCOPES = ['personal', 'project', 'org', 'all'] as const;
export const SearchScopeSchema = z.enum(SEARCH_SCOPES);
export type SearchScope = z.infer<typeof SearchScopeSchema>;

export const STALE_REASONS = [
  'offline_cache',
  'lease_expired',
  'lease_revoked',
  'clock_rollback',
  'lease_invalid',
] as const;
export const StaleReasonSchema = z.enum(STALE_REASONS);
export type StaleReason = z.infer<typeof StaleReasonSchema>;

export const LEASE_HEALTH_STATES = [
  'active',
  'expiring_soon',
  'lease_expired',
  'lease_revoked',
  'clock_rollback',
  'lease_invalid',
] as const;
export const LeaseHealthStateSchema = z.enum(LEASE_HEALTH_STATES);
export type LeaseHealthState = z.infer<typeof LeaseHealthStateSchema>;

export const LeaseStatusSummarySchema = z.object({
  tenant_id: z.string().min(1),
  user_id: z.string().min(1),
  device_id: z.string().min(1),
  state: LeaseHealthStateSchema,
  acl_version: z.number().int().min(0),
  sync_cursor: z.number().int().min(0),
  lease_issued_at: IsoUtcDatetimeSchema,
  lease_expires_at: IsoUtcDatetimeSchema,
  last_seen_utc: IsoUtcDatetimeSchema,
  remaining_ms: z.number().int().nullable(),
  revoked: z.boolean(),
  message: z.string().min(1),
});
export type LeaseStatusSummary = z.infer<typeof LeaseStatusSummarySchema>;

export const HandoffSummarySchema = z.object({
  id: UlidSchema,
  agent_from: AgentKindSchema,
  branch: z.string().min(1),
  head_sha: CommitShaSchema,
  diff_stat: z.string().optional(),
  summary: z.string().min(1),
  next_steps: z.array(z.string().min(1)),
  open_questions: z.array(z.string().min(1)),
  blockers: z.array(z.string().min(1)),
  modified_files: z.array(z.string().min(1)),
  failing_checks: z.array(z.string().min(1)).default([]),
  created_at: IsoUtcDatetimeSchema,
});
export type HandoffSummary = z.infer<typeof HandoffSummarySchema>;

export const TeamNotificationCardSchema = z.object({
  id: UlidSchema,
  from: z.string().min(1),
  summary: z.string().min(1).max(280),
  ref_memory_id: UlidSchema.nullable().optional(),
  urgent: z.boolean(),
  created_at: IsoUtcDatetimeSchema,
  untrusted: z.literal(true).optional(),
  taint: z.literal('tainted').optional(),
  verified_sender: z.boolean().optional(),
  expires_at: IsoUtcDatetimeSchema.optional(),
});
export type TeamNotificationCard = z.infer<typeof TeamNotificationCardSchema>;

// 1. context_bootstrap
export const ContextBootstrapInputSchema = z
  .object({
    repo_path: z.string().trim().min(1),
    agent: AgentKindSchema,
    since_receipt_id: UlidSchema.optional(),
  })
  .strict();
export type ContextBootstrapInput = z.infer<typeof ContextBootstrapInputSchema>;

export const ContextBootstrapOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  receipt_id: UlidSchema,
  constitution_hash: ContentHashSchema,
  stale: z.boolean(),
  stale_reason: StaleReasonSchema.optional(),
  stale_message: z.string().min(1).optional(),
  handoff: HandoffSummarySchema.optional(),
  work_checkpoint: WorkCheckpointSummarySchema.optional(),
  delta_items: z.array(MemoryCardSchema),
  contested_alerts: z.array(z.string().min(1)),
  pending_notifications: z.array(TeamNotificationCardSchema),
  token_estimate: z.number().int().min(0).max(BOOTSTRAP_MAX_TOKENS),
});
export type ContextBootstrapOutput = z.infer<typeof ContextBootstrapOutputSchema>;

// 2. memory_search
export const MemorySearchInputSchema = z
  .object({
    query: z.string().trim().min(1),
    scope: SearchScopeSchema.optional(),
    epistemic_types: z.array(EpistemicTypeSchema).min(1).optional(),
    limit: z.number().int().min(1).max(20).optional(),
    repo_path: z.string().trim().min(1).optional(),
    project_id: z.string().trim().min(1).optional(),
  })
  .strict();
export type MemorySearchInput = z.infer<typeof MemorySearchInputSchema>;

export const MemorySearchOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  stale: z.boolean(),
  stale_reason: StaleReasonSchema.optional(),
  stale_message: z.string().min(1).optional(),
  cards: z.array(MemoryCardSchema),
});
export type MemorySearchOutput = z.infer<typeof MemorySearchOutputSchema>;

// 3. memory_get
export const MemoryGetInputSchema = z
  .object({
    id: UlidSchema,
  })
  .strict();
export type MemoryGetInput = z.infer<typeof MemoryGetInputSchema>;

export const MemoryGetOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  stale: z.boolean(),
  stale_reason: StaleReasonSchema.optional(),
  stale_message: z.string().min(1).optional(),
  item: MemoryItemSchema,
});
export type MemoryGetOutput = z.infer<typeof MemoryGetOutputSchema>;

// 4. memory_propose
export const MemoryProposeInputSchema = z
  .object({
    scope: ScopeSchema,
    epistemic_type: EpistemicTypeSchema,
    title: z.string().trim().min(1).max(200),
    body_md: z.string().min(1),
    summary: z.string().trim().min(1).max(280).optional(),
    replaces_id: UlidSchema.optional(),
    related_paths: z.array(z.string().min(1)).optional(),
    commit_sha: CommitShaSchema.optional(),
    source_ref: z.string().trim().min(1).optional(),
    repo_path: z.string().trim().min(1).optional(),
    project_id: z.string().trim().min(1).optional(),
  })
  .strict();
export type MemoryProposeInput = z.infer<typeof MemoryProposeInputSchema>;

export const MemoryProposeOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  stale: z.boolean(),
  id: UlidSchema,
  lifecycle: z.enum(['active', 'proposed']),
  requires_human_approval: z.boolean(),
});
export type MemoryProposeOutput = z.infer<typeof MemoryProposeOutputSchema>;

// 5. memory_handoff
export const MemoryHandoffInputSchema = z
  .object({
    summary: z.string().trim().min(1),
    next_steps: z.array(z.string().trim().min(1)),
    open_questions: z.array(z.string().trim().min(1)).optional(),
    blockers: z.array(z.string().trim().min(1)).optional(),
    repo_path: z.string().trim().min(1).optional(),
  })
  .strict();
export type MemoryHandoffInput = z.infer<typeof MemoryHandoffInputSchema>;

export const MemoryHandoffOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  stale: z.boolean(),
  id: UlidSchema,
  repo_id: z.string().min(1),
  agent_from: AgentKindSchema,
  checksum: ContentHashSchema,
  created_at: IsoUtcDatetimeSchema,
});
export type MemoryHandoffOutput = z.infer<typeof MemoryHandoffOutputSchema>;

// 6. context_compile (interactive MCP task-oriented context compilation)
export const McpContextCompileInputSchema = z
  .object({
    repo_path: z.string().trim().min(1),
    task_summary: z.string().trim().min(1).max(2000).optional(),
    query: z.string().trim().min(1).max(2000).optional(),
    paths: z.array(z.string().trim().min(1).max(500)).max(200).optional(),
    work_item_id: UlidSchema.optional(),
    token_budget: z.number().int().min(100).max(8000).optional(),
    scope: SearchScopeSchema.optional(),
    project_id: z.string().trim().min(1).max(200).optional(),
    tenant_id: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
export type McpContextCompileInput = z.infer<typeof McpContextCompileInputSchema>;

export const McpContextCompileOutputSchema = z.object({
  schema_version: z.literal(1),
  as_of: IsoUtcDatetimeSchema,
  snapshot_id: z.string().min(1),
  briefing: z.string(),
  briefing_hash: z.string().min(1),
  knowledge_revision: z.string().min(1),
  policy_revision: z.string().min(1),
  code_index_revision: z.string().min(1).optional(),
  fact_ids: z.array(z.string().min(1)),
  symbols: z.array(z.string().min(1)),
  degradation_reasons: z.array(z.string().min(1)),
  warnings: z.array(z.string()),
  abstained: z.boolean(),
  abstention_reason: z.string().min(1).optional(),
});
export type McpContextCompileOutput = z.infer<typeof McpContextCompileOutputSchema>;

// 7. skills_resolve (interactive MCP progressive skill discovery & full load)
export const MCP_SKILLS_RESOLVE_MODES = ['catalog', 'full'] as const;
export const McpSkillsResolveModeSchema = z.enum(MCP_SKILLS_RESOLVE_MODES);
export type McpSkillsResolveMode = z.infer<typeof McpSkillsResolveModeSchema>;

export const McpSkillsResolveInputSchema = z
  .object({
    mode: McpSkillsResolveModeSchema.optional(),
    skill_id: SkillIdentifierSchema.optional(),
    skill_name: z.string().trim().min(1).max(120).optional(),
    repo_path: z.string().trim().min(1).optional(),
    scope: SkillScopeSchema.optional(),
    tenant_id: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
export type McpSkillsResolveInput = z.infer<typeof McpSkillsResolveInputSchema>;

export const McpSkillCatalogItemSchema = z
  .object({
    id: SkillIdentifierSchema,
    name: z.string().min(1),
    description: z.string().min(1),
    scope: SkillScopeSchema,
    version: z.string().min(1),
  })
  .strict();
export type McpSkillCatalogItem = z.infer<typeof McpSkillCatalogItemSchema>;

export const McpSkillFullItemSchema = z
  .object({
    id: SkillIdentifierSchema,
    name: z.string().min(1),
    description: z.string().min(1),
    scope: SkillScopeSchema,
    version: z.string().min(1),
    pack_id: SkillIdentifierSchema,
    digest: ContentHashSchema,
    content: z.string().max(SKILL_TEXT_MAX_BYTES),
  })
  .strict();
export type McpSkillFullItem = z.infer<typeof McpSkillFullItemSchema>;

export const McpSkillsResolveOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  mode: McpSkillsResolveModeSchema,
  agent: SkillAgentSchema,
  catalog: z.array(McpSkillCatalogItemSchema).optional(),
  skill: McpSkillFullItemSchema.optional(),
});
export type McpSkillsResolveOutput = z.infer<typeof McpSkillsResolveOutputSchema>;

// Daemon health (internal UDS method, not exposed as MCP tool)
export const SqliteIntegritySchema = z.object({
  quick_check_ok: z.boolean(),
  fts5_ready: z.boolean(),
  item_count: z.number().int().nonnegative(),
});
export type SqliteIntegrity = z.infer<typeof SqliteIntegritySchema>;

export const DaemonHealthOutputSchema = z.object({
  status: z.literal('ok'),
  pid: z.number().int().positive(),
  uptime_ms: z.number().nonnegative(),
  socket_path: z.string().min(1),
  sqlite_pragmas: z.object({
    journal_mode: z.string(),
    synchronous: z.number(),
    foreign_keys: z.number(),
    busy_timeout: z.number(),
  }),
  sqlite_integrity: SqliteIntegritySchema.optional(),
  leases: z.array(LeaseStatusSummarySchema).optional(),
  keystore_backend: z.string().min(1).optional(),
  file_keystore_opt_in: z.boolean().optional(),
  telemetry_enabled: z.boolean().optional(),
  telemetry_config_warning: z.string().min(1).nullable().optional(),
});
export type DaemonHealthOutput = z.infer<typeof DaemonHealthOutputSchema>;

// Daemon sync_run (internal UDS method for CLI only, never exposed as MCP tool)
export const SyncRunInputSchema = z
  .object({
    tenant_id: z.string().trim().min(1).max(128).optional(),
    hub_url: z.string().trim().min(1).max(1024).optional(),
    hub_token: z.string().trim().min(1).max(4096).optional(),
    device_id: z.string().trim().min(1).max(200).optional(),
    pull_limit: z.number().int().min(1).max(500).optional(),
    max_pull_pages: z.number().int().min(1).max(100).optional(),
  })
  .strict();
export type SyncRunInput = z.infer<typeof SyncRunInputSchema>;

export const SyncRunOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  status: z.enum(['synced', 'revoked']),
  tenant_id: z.string().min(1),
  pushed_accepted: z.number().int().nonnegative(),
  pushed_already_processed: z.number().int().nonnegative(),
  pushed_conflicts: z.number().int().nonnegative(),
  pushed_failed: z.number().int().nonnegative(),
  pulled_events: z.number().int().nonnegative(),
  next_cursor: z.number().int().nonnegative(),
  acl_version: z.number().int().nonnegative(),
  lease_expires_at: IsoUtcDatetimeSchema.nullable(),
  purged: z.boolean(),
  revoked_code: z.enum(['LEASE_REVOKED', 'UNAUTHORIZED_REVOKED']).optional(),
  message: z.string().min(1),
});
export type SyncRunOutput = z.infer<typeof SyncRunOutputSchema>;

// Daemon reindex (internal UDS method for CLI only, never exposed as MCP tool)
export const ReindexInputSchema = z
  .object({
    strict_hash: z.boolean().optional(),
    fail_on_error: z.boolean().optional(),
  })
  .strict();
export type ReindexInput = z.infer<typeof ReindexInputSchema>;

export const ReindexFileErrorSchema = z.object({
  relative_path: z.string().min(1),
  code: z.string().min(1),
  message: z.string().min(1),
});
export type ReindexFileErrorPayload = z.infer<typeof ReindexFileErrorSchema>;

export const ReindexOutputSchema = z.object({
  indexed_count: z.number().int().nonnegative(),
  skipped_count: z.number().int().nonnegative(),
  hash_drift_files: z.array(z.string().min(1)),
  errors: z.array(ReindexFileErrorSchema),
  duration_ms: z.number().nonnegative(),
});
export type ReindexOutput = z.infer<typeof ReindexOutputSchema>;

// Daemon passive handoff (internal UDS method for CLI only, never exposed as MCP tool)
export const CLI_HANDOFF_MODES = ['capture', 'show'] as const;
export const CliHandoffModeSchema = z.enum(CLI_HANDOFF_MODES);
export type CliHandoffMode = z.infer<typeof CliHandoffModeSchema>;

export const CliHandoffInputSchema = z
  .object({
    repo_path: z.string().trim().min(1),
    mode: CliHandoffModeSchema.default('capture'),
    agent_from: AgentKindSchema.optional(),
    summary: z.string().trim().min(1).optional(),
    next_steps: z.array(z.string().trim().min(1)).optional(),
    open_questions: z.array(z.string().trim().min(1)).optional(),
    blockers: z.array(z.string().trim().min(1)).optional(),
    failing_checks: z.array(z.string().trim().min(1)).optional(),
    write_file: z.boolean().optional(),
  })
  .strict();
export type CliHandoffInput = z.infer<typeof CliHandoffInputSchema>;

export const CliHandoffOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  source: z.enum(['captured', 'existing', 'none']),
  packet: HandoffPacketSchema.nullable(),
  handoff_file_path: z.string().min(1).nullable(),
  git_exclude_updated: z.boolean(),
});
export type CliHandoffOutput = z.infer<typeof CliHandoffOutputSchema>;

// Daemon quarantine review (internal UDS methods for CLI only, never exposed as MCP tools)
export const REVIEW_SCOPES = ['project', 'org', 'all'] as const;
export const ReviewScopeFilterSchema = z.enum(REVIEW_SCOPES);
export type ReviewScopeFilter = z.infer<typeof ReviewScopeFilterSchema>;

export const REVIEW_QUEUE_LIFECYCLES = ['proposed', 'contested'] as const;
export const ReviewQueueLifecycleSchema = z.enum(REVIEW_QUEUE_LIFECYCLES);
export type ReviewQueueLifecycle = z.infer<typeof ReviewQueueLifecycleSchema>;

export const REVIEW_STATUS_FILTERS = ['proposed', 'contested', 'all'] as const;
export const ReviewStatusFilterSchema = z.enum(REVIEW_STATUS_FILTERS);
export type ReviewStatusFilter = z.infer<typeof ReviewStatusFilterSchema>;

export const REVIEW_AUDIT_ACTIONS = [
  'approve',
  'reject',
  'conflict_contested',
  'resolve_contested',
] as const;
export const ReviewAuditActionSchema = z.enum(REVIEW_AUDIT_ACTIONS);
export type ReviewAuditAction = z.infer<typeof ReviewAuditActionSchema>;

export const REVIEW_AUDIT_ACTOR_KINDS = ['human', 'system'] as const;
export const ReviewAuditActorKindSchema = z.enum(REVIEW_AUDIT_ACTOR_KINDS);
export type ReviewAuditActorKind = z.infer<typeof ReviewAuditActorKindSchema>;

export const REVIEW_AUDIT_CHANNELS = ['cli', 'telegram_hitl'] as const;
export const ReviewAuditChannelSchema = z.enum(REVIEW_AUDIT_CHANNELS);
export type ReviewAuditChannel = z.infer<typeof ReviewAuditChannelSchema>;

export const ReviewAuditEventSchema = z.object({
  id: UlidSchema,
  item_id: UlidSchema,
  target_item_id: UlidSchema.nullable(),
  action: ReviewAuditActionSchema,
  actor_id: z.string().min(1),
  actor_kind: ReviewAuditActorKindSchema,
  previous_lifecycle: LifecycleSchema,
  new_lifecycle: LifecycleSchema,
  reason: z.string().nullable(),
  channel: ReviewAuditChannelSchema.optional(),
  approved_by: z.string().min(1).nullable().optional(),
  human_message_id: z.string().min(1).nullable().optional(),
  created_at: IsoUtcDatetimeSchema,
});
export type ReviewAuditEvent = z.infer<typeof ReviewAuditEventSchema>;

export const ReviewQueueItemSchema = z.object({
  id: UlidSchema,
  tenant_id: z.string().min(1).nullable(),
  project_id: z.string().min(1).nullable(),
  scope: z.enum(['project', 'org']),
  epistemic_type: EpistemicTypeSchema,
  lifecycle: ReviewQueueLifecycleSchema,
  origin: OriginSchema,
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(280),
  replaces_id: UlidSchema.nullable(),
  related_paths: z.array(z.string().min(1)),
  provenance: ProvenanceSchema,
  version: z.number().int().min(1),
  valid_from: IsoUtcDatetimeSchema,
  updated_at: IsoUtcDatetimeSchema,
});
export type ReviewQueueItem = z.infer<typeof ReviewQueueItemSchema>;

export const ReviewListInputSchema = z
  .object({
    scope: ReviewScopeFilterSchema.optional(),
    status: ReviewStatusFilterSchema.optional(),
    project_id: z.string().trim().min(1).optional(),
    repo_path: z.string().trim().min(1).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict();
export type ReviewListInput = z.infer<typeof ReviewListInputSchema>;

export const ReviewListOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  items: z.array(ReviewQueueItemSchema),
});
export type ReviewListOutput = z.infer<typeof ReviewListOutputSchema>;

export const ReviewApproveInputSchema = z
  .object({
    id: UlidSchema,
    reason: z.string().trim().min(1).max(500).optional(),
    resolve_conflict: z.boolean().optional(),
    approved_by: z.string().trim().min(1).max(120).optional(),
    human_message_id: z.string().trim().min(1).max(120).optional(),
  })
  .strict();
export type ReviewApproveInput = z.infer<typeof ReviewApproveInputSchema>;

export const ReviewApproveOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  outcome: z.enum(['approved', 'contested']),
  item: MemoryItemSchema,
  superseded_item: MemoryItemSchema.nullable(),
  conflict_reason: z.string().min(1).nullable(),
  audit_event: ReviewAuditEventSchema,
});
export type ReviewApproveOutput = z.infer<typeof ReviewApproveOutputSchema>;

export const ReviewRejectInputSchema = z
  .object({
    id: UlidSchema,
    reason: z.string().trim().min(1).max(500).optional(),
    approved_by: z.string().trim().min(1).max(120).optional(),
    human_message_id: z.string().trim().min(1).max(120).optional(),
  })
  .strict();
export type ReviewRejectInput = z.infer<typeof ReviewRejectInputSchema>;

export const ReviewRejectOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  item: MemoryItemSchema,
  audit_event: ReviewAuditEventSchema,
});
export type ReviewRejectOutput = z.infer<typeof ReviewRejectOutputSchema>;

// Daemon session taint tracking (internal UDS methods, never exposed as MCP tools)
export const SessionTaintStateSchema = z.object({
  token_id: UlidSchema,
  client_kind: ClientKindSchema,
  tainted: z.boolean(),
  taint_reason: z.string().min(1).nullable(),
  tainted_at: IsoUtcDatetimeSchema.nullable(),
  taint_source: z.string().min(1).nullable(),
});
export type SessionTaintState = z.infer<typeof SessionTaintStateSchema>;

export const SessionStatusInputSchema = z
  .object({
    token_id: UlidSchema.optional(),
    client_kind: ClientKindSchema.optional(),
  })
  .strict();
export type SessionStatusInput = z.infer<typeof SessionStatusInputSchema>;

export const SessionStatusOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  sessions: z.array(SessionTaintStateSchema),
});
export type SessionStatusOutput = z.infer<typeof SessionStatusOutputSchema>;

export const SessionTaintInputSchema = z
  .object({
    token_id: UlidSchema.optional(),
    client_kind: ClientKindSchema.optional(),
    reason: z.string().trim().min(1).max(500),
    source: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
export type SessionTaintInput = z.infer<typeof SessionTaintInputSchema>;

export const SessionTaintOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  sessions: z.array(SessionTaintStateSchema),
});
export type SessionTaintOutput = z.infer<typeof SessionTaintOutputSchema>;

export const SessionUntaintInputSchema = z
  .object({
    token_id: UlidSchema.optional(),
    client_kind: ClientKindSchema.optional(),
    all: z.boolean().optional(),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();
export type SessionUntaintInput = z.infer<typeof SessionUntaintInputSchema>;

export const SessionUntaintOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  cleared_count: z.number().int().nonnegative(),
  sessions: z.array(SessionTaintStateSchema),
});
export type SessionUntaintOutput = z.infer<typeof SessionUntaintOutputSchema>;

// Daemon receipt auditing (internal UDS methods for CLI only, never exposed as MCP tools)
export const ReceiptInjectedItemSummarySchema = z.discriminatedUnion('found', [
  z.object({
    id: UlidSchema,
    found: z.literal(true),
    scope: ScopeSchema,
    epistemic_type: EpistemicTypeSchema,
    lifecycle: LifecycleSchema,
    title: z.string().trim().min(1).max(200),
    summary: z.string().trim().min(1).max(280),
  }),
  z.object({
    id: UlidSchema,
    found: z.literal(false),
  }),
]);
export type ReceiptInjectedItemSummary = z.infer<typeof ReceiptInjectedItemSummarySchema>;

export const ReceiptListInputSchema = z
  .object({
    repo_path: z.string().trim().min(1).optional(),
    repo_id: z.string().trim().min(1).optional(),
    agent: AgentKindSchema.optional(),
    session_id: z.string().trim().min(1).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();
export type ReceiptListInput = z.infer<typeof ReceiptListInputSchema>;

export const ReceiptListOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  receipts: z.array(MemoryReceiptSchema),
});
export type ReceiptListOutput = z.infer<typeof ReceiptListOutputSchema>;

export const ReceiptGetInputSchema = z
  .object({
    id: UlidSchema,
  })
  .strict();
export type ReceiptGetInput = z.infer<typeof ReceiptGetInputSchema>;

export const ReceiptGetOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  receipt: MemoryReceiptSchema,
  injected_items: z.array(ReceiptInjectedItemSummarySchema),
  handoff: HandoffSummarySchema.nullable(),
});
export type ReceiptGetOutput = z.infer<typeof ReceiptGetOutputSchema>;

// Daemon commit-verified context lint (internal UDS method for CLI only, never exposed as MCP tool)
export const LINT_FINDING_CODES = [
  'stale_related_paths',
  'expired_valid_to',
  'invalid_related_path',
  'unknown_commit_sha',
  'not_a_git_repo',
  'unborn_head',
] as const;
export const LintFindingCodeSchema = z.enum(LINT_FINDING_CODES);
export type LintFindingCode = z.infer<typeof LintFindingCodeSchema>;

export const LINT_SEVERITIES = ['error', 'warning'] as const;
export const LintSeveritySchema = z.enum(LINT_SEVERITIES);
export type LintSeverity = z.infer<typeof LintSeveritySchema>;

export const LintFindingSchema = z.object({
  code: LintFindingCodeSchema,
  severity: LintSeveritySchema,
  item_id: UlidSchema.nullable(),
  scope: ScopeSchema.optional(),
  epistemic_type: EpistemicTypeSchema.optional(),
  title: z.string().min(1).optional(),
  commit_sha: CommitShaSchema.nullable().optional(),
  valid_to: IsoUtcDatetimeSchema.nullable().optional(),
  affected_paths: z.array(z.string().min(1)).default([]),
  invalid_paths: z.array(z.string().min(1)).default([]),
  message: z.string().min(1),
});
export type LintFinding = z.infer<typeof LintFindingSchema>;

export const LintRepoInputSchema = z
  .object({
    repo_path: z.string().trim().min(1),
    project_id: z.string().trim().min(1).optional(),
    scope: SearchScopeSchema.optional(),
    epistemic_types: z.array(EpistemicTypeSchema).min(1).optional(),
    all_types: z.boolean().optional(),
    include_global_personal: z.boolean().optional(),
    include_working_tree: z.boolean().optional(),
  })
  .strict();
export type LintRepoInput = z.infer<typeof LintRepoInputSchema>;

export const LintRepoOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  repo_path: z.string().min(1),
  repo_id: z.string().min(1),
  is_git_repo: z.boolean(),
  git_root: z.string().min(1).nullable(),
  head_sha: CommitShaSchema.nullable(),
  checked_items_count: z.number().int().nonnegative(),
  stale_count: z.number().int().nonnegative(),
  expired_count: z.number().int().nonnegative(),
  invalid_path_count: z.number().int().nonnegative(),
  warning_count: z.number().int().nonnegative(),
  error_count: z.number().int().nonnegative(),
  findings: z.array(LintFindingSchema),
});
export type LintRepoOutput = z.infer<typeof LintRepoOutputSchema>;

// Daemon quick note capture (internal UDS method for CLI only, never exposed as MCP tool)
export const CLI_NOTE_MAX_TEXT_LENGTH = 16_384;

export const CliNoteInputSchema = z
  .object({
    text: z.string().trim().min(1).max(CLI_NOTE_MAX_TEXT_LENGTH),
    title: z.string().trim().min(1).max(200).optional(),
    scope: ScopeSchema.default('personal'),
    epistemic_type: EpistemicTypeSchema.default('observation'),
    related_paths: z.array(z.string().trim().min(1).max(500)).max(100).optional(),
    project_id: z.string().trim().min(1).max(200).optional(),
    repo_path: z.string().trim().min(1).optional(),
    tenant_id: z.string().trim().min(1).max(128).optional(),
    source_ref: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
export type CliNoteInput = z.infer<typeof CliNoteInputSchema>;

export const CliNoteOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  stale: z.boolean(),
  id: UlidSchema,
  scope: ScopeSchema,
  epistemic_type: EpistemicTypeSchema,
  lifecycle: z.enum(['active', 'proposed']),
  requires_human_approval: z.boolean(),
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(280),
  project_id: z.string().min(1).nullable(),
  tenant_id: z.string().min(1).nullable(),
  file_path: z.string().min(1).nullable(),
  outbox_operation_id: UlidSchema.nullable(),
  queued_for_sync: z.boolean(),
});
export type CliNoteOutput = z.infer<typeof CliNoteOutputSchema>;

// Daemon sanitized team notifications (internal UDS methods for CLI only, never exposed as MCP tools)
export const CliNotifySendInputSchema = z
  .object({
    to_principal_id: z.string().trim().min(1).max(200),
    summary: SanitizedNotifySummarySchema,
    project_id: z.string().trim().min(1).max(200).nullable().optional(),
    repo_path: z.string().trim().min(1).optional(),
    ref_memory_id: UlidSchema.nullable().optional(),
    urgent: z.boolean().optional().default(false),
    expires_at: IsoUtcDatetimeSchema.optional(),
    ttl_hours: z.number().int().min(1).max(TEAM_NOTIFY_MAX_TTL_HOURS).optional(),
    tenant_id: z.string().trim().min(1).max(128).optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    if (body.expires_at !== undefined && body.ttl_hours !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ttl_hours'],
        message: 'Specify either expires_at or ttl_hours, not both',
      });
    }
  });
export type CliNotifySendInput = z.infer<typeof CliNotifySendInputSchema>;

export const CliNotifySendOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  id: UlidSchema,
  tenant_id: z.string().min(1),
  from_principal_id: z.string().min(1),
  to_principal_id: z.string().min(1),
  project_id: z.string().min(1).nullable(),
  summary: z.string().min(1).max(280),
  ref_memory_id: UlidSchema.nullable(),
  urgent: z.boolean(),
  expires_at: IsoUtcDatetimeSchema,
  outbox_operation_id: UlidSchema,
  queued_for_sync: z.literal(true),
});
export type CliNotifySendOutput = z.infer<typeof CliNotifySendOutputSchema>;

export const CliNotifyListInputSchema = z
  .object({
    tenant_id: z.string().trim().min(1).max(128).optional(),
    project_id: z.string().trim().min(1).max(200).optional(),
    repo_path: z.string().trim().min(1).optional(),
    include_acked: z.boolean().optional().default(false),
    include_expired: z.boolean().optional().default(false),
    limit: z.number().int().min(1).max(TEAM_NOTIFY_MAX_LIMIT).optional(),
  })
  .strict();
export type CliNotifyListInput = z.infer<typeof CliNotifyListInputSchema>;

export const CliNotifyListOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  tenant_id: z.string().min(1),
  notifications: z.array(TeamNotificationRecordSchema),
});
export type CliNotifyListOutput = z.infer<typeof CliNotifyListOutputSchema>;

export const CliNotifyAckInputSchema = z
  .object({
    id: UlidSchema,
    tenant_id: z.string().trim().min(1).max(128).optional(),
    acked_at: IsoUtcDatetimeSchema.optional(),
    enqueue_outbox: z.boolean().optional().default(true),
  })
  .strict();
export type CliNotifyAckInput = z.infer<typeof CliNotifyAckInputSchema>;

export const CliNotifyAckOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  id: UlidSchema,
  tenant_id: z.string().min(1),
  acked_at: IsoUtcDatetimeSchema,
  already_acked: z.boolean(),
  outbox_operation_id: UlidSchema.nullable(),
  queued_for_sync: z.boolean(),
});
export type CliNotifyAckOutput = z.infer<typeof CliNotifyAckOutputSchema>;

// Daemon sprint evidence summary (internal UDS method for CLI only, never exposed as MCP tool)
export const CliSummaryInputSchema = z
  .object({
    repo_path: z.string().trim().min(1),
    since: IsoUtcDatetimeSchema,
    until: IsoUtcDatetimeSchema,
    project_id: z.string().trim().min(1).max(200).optional(),
    scope: SearchScopeSchema.optional(),
    include_global_personal: z.boolean().optional().default(true),
    max_commits: z.number().int().min(1).max(SUMMARY_MAX_COMMITS).optional(),
    limit: z.number().int().min(1).max(SUMMARY_MAX_LIMIT).optional(),
  })
  .strict();
export type CliSummaryInput = z.infer<typeof CliSummaryInputSchema>;

export const CliSummaryOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  repo_id: z.string().min(1),
  project_id: z.string().min(1).nullable(),
  since: IsoUtcDatetimeSchema,
  until: IsoUtcDatetimeSchema,
  stale: z.boolean(),
  stale_reason: StaleReasonSchema.optional(),
  stale_message: z.string().min(1).optional(),
  git: GitEvidenceSummarySchema,
  approved_items: z.array(SummaryApprovedItemSchema),
  approved_items_truncated: z.boolean(),
  review_audit_stats: SummaryReviewAuditStatsSchema,
  review_audit_events: z.array(SummaryReviewAuditEntrySchema),
  receipt_stats: SummaryReceiptStatsSchema,
});
export type CliSummaryOutput = z.infer<typeof CliSummaryOutputSchema>;

// Daemon code.db indexing (internal UDS method for CLI only, never exposed as MCP tool or orchestrator)
export const CodeIndexInputSchema = z
  .object({
    repo_path: z.string().trim().min(1),
    repo_id: z.string().trim().min(1).optional(),
    base_commit: CommitShaSchema.nullable().optional(),
    force_rebuild: z.boolean().optional().default(false),
  })
  .strict();
export type CodeIndexInput = z.infer<typeof CodeIndexInputSchema>;

export const CodeIndexOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  repo_id: z.string().min(1),
  base_commit: CommitShaSchema.nullable(),
  index_revision: z.string().min(1),
  files_scanned: z.number().int().nonnegative(),
  files_indexed: z.number().int().nonnegative(),
  files_skipped: z.number().int().nonnegative(),
  files_removed: z.number().int().nonnegative(),
  symbol_count: z.number().int().nonnegative(),
  edge_count: z.number().int().nonnegative(),
  duration_ms: z.number().nonnegative(),
});
export type CodeIndexOutput = z.infer<typeof CodeIndexOutputSchema>;

// UDS NDJSON IPC Envelope
export const DAEMON_METHODS = [
  'health',
  'reindex',
  'code_index',
  'cli_handoff',
  'cli_note',
  'cli_notify_send',
  'cli_notify_list',
  'cli_notify_ack',
  'cli_summary',
  'cli_session_capture',
  'review_list',
  'review_approve',
  'review_reject',
  'session_status',
  'session_taint',
  'session_untaint',
  'receipt_list',
  'receipt_get',
  'lint_repo',
  'sync_run',
  'telemetry_status',
  'telemetry_set',
  'telemetry_reset',
  'metrics_summary',
  'context_bootstrap',
  'context_compile',
  'memory_search',
  'memory_get',
  'memory_propose',
  'memory_handoff',
  'skills_resolve',
  'events.append',
  'work.link',
  'work.checkpoint',
  'notes.capture',
  'context.compile',
  'skills.resolve',
] as const;
export const DaemonMethodSchema = z.enum(DAEMON_METHODS);
export type DaemonMethod = z.infer<typeof DaemonMethodSchema>;

export const DaemonRequestSchema = z
  .object({
    id: z.string().min(1).max(128),
    token: z.string().min(1),
    method: DaemonMethodSchema,
    params: z.unknown().optional(),
  })
  .strict();
export type DaemonRequest = z.infer<typeof DaemonRequestSchema>;

export const DaemonErrorPayloadSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  details: z.record(z.unknown()).optional(),
});
export type DaemonErrorPayload = z.infer<typeof DaemonErrorPayloadSchema>;

export const DaemonResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    id: z.string().min(1),
    ok: z.literal(true),
    result: z.unknown(),
  }),
  z.object({
    id: z.string().min(1),
    ok: z.literal(false),
    error: DaemonErrorPayloadSchema,
  }),
]);
export type DaemonResponse = z.infer<typeof DaemonResponseSchema>;
