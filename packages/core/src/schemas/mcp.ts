import { z } from 'zod';
import { AgentKindSchema, EpistemicTypeSchema, ScopeSchema } from '../enums.js';
import { ContentHashSchema } from '../hash.js';
import { UlidSchema } from '../ulid.js';
import { HandoffPacketSchema } from './handoff-packet.js';
import { MemoryCardSchema, MemoryItemSchema } from './memory-item.js';
import { BOOTSTRAP_MAX_TOKENS } from './memory-receipt.js';
import { CommitShaSchema, IsoUtcDatetimeSchema } from './provenance.js';

export const CLIENT_KINDS = ['claude-code', 'codex', 'cli'] as const;
export const ClientKindSchema = z.enum(CLIENT_KINDS);
export type ClientKind = z.infer<typeof ClientKindSchema>;

export const SEARCH_SCOPES = ['personal', 'project', 'org', 'all'] as const;
export const SearchScopeSchema = z.enum(SEARCH_SCOPES);
export type SearchScope = z.infer<typeof SearchScopeSchema>;

export const STALE_REASONS = ['offline_cache', 'lease_expired'] as const;
export const StaleReasonSchema = z.enum(STALE_REASONS);
export type StaleReason = z.infer<typeof StaleReasonSchema>;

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
  handoff: HandoffSummarySchema.optional(),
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
});
export type DaemonHealthOutput = z.infer<typeof DaemonHealthOutputSchema>;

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

// UDS NDJSON IPC Envelope
export const DAEMON_METHODS = [
  'health',
  'reindex',
  'cli_handoff',
  'context_bootstrap',
  'memory_search',
  'memory_get',
  'memory_propose',
  'memory_handoff',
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
