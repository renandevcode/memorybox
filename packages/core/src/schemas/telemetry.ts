import { z } from 'zod';
import { AgentKindSchema } from '../enums.js';
import { UlidSchema } from '../ulid.js';
import { BOOTSTRAP_MAX_TOKENS } from './memory-receipt.js';
import { IsoUtcDatetimeSchema } from './provenance.js';

export const TELEMETRY_CONFIG_VERSION = 1 as const;
export const TELEMETRY_DEFAULT_RETENTION_DAYS = 30;
export const TELEMETRY_MIN_RETENTION_DAYS = 1;
export const TELEMETRY_MAX_RETENTION_DAYS = 365;
export const TELEMETRY_DEFAULT_MAX_EVENTS = 10_000;
export const TELEMETRY_MIN_MAX_EVENTS = 100;
export const TELEMETRY_MAX_MAX_EVENTS = 200_000;
export const TELEMETRY_DEFAULT_WINDOW = '30d';

export const TELEMETRY_BOOTSTRAP_NEAR_CEILING_P95 = 1350;
export const TELEMETRY_BOOTSTRAP_NEAR_CEILING_MAX = 1425;
export const TELEMETRY_HIGH_SYNC_CONFLICT_RATE = 0.1;
export const TELEMETRY_MIN_PUSHES_FOR_CONFLICT_ALERT = 5;
export const TELEMETRY_HIGH_DAEMON_ERROR_RATE = 0.05;
export const TELEMETRY_MIN_RPCS_FOR_ERROR_ALERT = 10;
export const TELEMETRY_HIGH_DAEMON_P95_MS = 250;

export const TELEMETRY_COLLECTED_FIELDS = [
  'bootstrap_token_count (integer token estimate per agent: claude-code, codex, antigravity)',
  'daemon_rpc latency_ms, method name, client_kind, ok boolean, and short UPPER_SNAKE_CASE error_code',
  'sync_run counters (accepted, already_processed, conflict_contested, failed, pulled_events, revoked_code)',
  'opaque ULID receipt_id and session_id references for MemoryReceipt item reuse aggregation',
  'UTC event timestamps (pruned automatically by retention_days and max_events)',
] as const;

export const TELEMETRY_NEVER_COLLECTED_FIELDS = [
  'memory titles, summaries, or body_md content',
  'search queries, FTS terms, or prompt text',
  'repository paths, file paths, or related_paths',
  'auth tokens, JWTs, secrets, tenant_ids, or Sync Hub URLs',
  'free-form error messages or stack traces',
  'any external network / phone-home transmission (100% local SQLite + ~/.memorybox/telemetry.json)',
] as const;

export const TELEMETRY_EVENT_TYPES = ['daemon_rpc', 'bootstrap', 'sync_run'] as const;
export const TelemetryEventTypeSchema = z.enum(TELEMETRY_EVENT_TYPES);
export type TelemetryEventType = z.infer<typeof TelemetryEventTypeSchema>;

export const TELEMETRY_REVOKED_CODES = ['LEASE_REVOKED', 'UNAUTHORIZED_REVOKED'] as const;
export const TelemetryRevokedCodeSchema = z.enum(TELEMETRY_REVOKED_CODES);
export type TelemetryRevokedCode = z.infer<typeof TelemetryRevokedCodeSchema>;

export const TELEMETRY_ERROR_CODE_REGEX = /^[A-Z0-9_]{1,64}$/;
export const TelemetryErrorCodeSchema = z.string().regex(TELEMETRY_ERROR_CODE_REGEX);
export type TelemetryErrorCode = z.infer<typeof TelemetryErrorCodeSchema>;

export const TelemetryConfigSchema = z
  .object({
    version: z.literal(TELEMETRY_CONFIG_VERSION).default(TELEMETRY_CONFIG_VERSION),
    enabled: z.boolean().default(false),
    updated_at: IsoUtcDatetimeSchema.nullable().default(null),
    retention_days: z
      .number()
      .int()
      .min(TELEMETRY_MIN_RETENTION_DAYS)
      .max(TELEMETRY_MAX_RETENTION_DAYS)
      .default(TELEMETRY_DEFAULT_RETENTION_DAYS),
    max_events: z
      .number()
      .int()
      .min(TELEMETRY_MIN_MAX_EVENTS)
      .max(TELEMETRY_MAX_MAX_EVENTS)
      .default(TELEMETRY_DEFAULT_MAX_EVENTS),
  })
  .strict();
export type TelemetryConfig = z.infer<typeof TelemetryConfigSchema>;

export const TelemetryStatusOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  enabled: z.boolean(),
  local_only: z.literal(true),
  phone_home: z.literal(false),
  updated_at: IsoUtcDatetimeSchema.nullable(),
  config_path: z.string().min(1),
  config_warning: z.string().min(1).nullable(),
  retention_days: z
    .number()
    .int()
    .min(TELEMETRY_MIN_RETENTION_DAYS)
    .max(TELEMETRY_MAX_RETENTION_DAYS),
  max_events: z.number().int().min(TELEMETRY_MIN_MAX_EVENTS).max(TELEMETRY_MAX_MAX_EVENTS),
  stored_events_count: z.number().int().nonnegative(),
  oldest_event_at: IsoUtcDatetimeSchema.nullable(),
  newest_event_at: IsoUtcDatetimeSchema.nullable(),
  collected_fields: z.array(z.string().min(1)),
  never_collected_fields: z.array(z.string().min(1)),
});
export type TelemetryStatusOutput = z.infer<typeof TelemetryStatusOutputSchema>;

export const TelemetrySetInputSchema = z
  .object({
    enabled: z.boolean(),
    retention_days: z
      .number()
      .int()
      .min(TELEMETRY_MIN_RETENTION_DAYS)
      .max(TELEMETRY_MAX_RETENTION_DAYS)
      .optional(),
    max_events: z
      .number()
      .int()
      .min(TELEMETRY_MIN_MAX_EVENTS)
      .max(TELEMETRY_MAX_MAX_EVENTS)
      .optional(),
  })
  .strict();
export type TelemetrySetInput = z.infer<typeof TelemetrySetInputSchema>;

export const TelemetrySetOutputSchema = TelemetryStatusOutputSchema.extend({
  pruned_events: z.number().int().nonnegative(),
});
export type TelemetrySetOutput = z.infer<typeof TelemetrySetOutputSchema>;

export const TelemetryResetOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  enabled: z.boolean(),
  deleted_events: z.number().int().nonnegative(),
  receipts_preserved: z.literal(true),
});
export type TelemetryResetOutput = z.infer<typeof TelemetryResetOutputSchema>;

export const MetricsSummaryInputSchema = z
  .object({
    since: IsoUtcDatetimeSchema.optional(),
    until: IsoUtcDatetimeSchema.optional(),
  })
  .strict();
export type MetricsSummaryInput = z.infer<typeof MetricsSummaryInputSchema>;

export const BootstrapTokenDistributionSchema = z.object({
  count: z.number().int().nonnegative(),
  avg: z.number().nonnegative(),
  p50: z.number().nonnegative(),
  p95: z.number().nonnegative(),
  max: z.number().int().nonnegative(),
  within_budget_count: z.number().int().nonnegative(),
  within_budget_rate: z.number().min(0).max(1),
  near_ceiling_count: z.number().int().nonnegative(),
});
export type BootstrapTokenDistribution = z.infer<typeof BootstrapTokenDistributionSchema>;

export const BootstrapAgentTokenDistributionSchema = BootstrapTokenDistributionSchema.extend({
  agent: AgentKindSchema,
});
export type BootstrapAgentTokenDistribution = z.infer<typeof BootstrapAgentTokenDistributionSchema>;

export const BootstrapTokenMetricsSchema = z.object({
  budget_ceiling: z.number().int().positive().default(BOOTSTRAP_MAX_TOKENS),
  overall: BootstrapTokenDistributionSchema,
  by_agent: z.array(BootstrapAgentTokenDistributionSchema),
});
export type BootstrapTokenMetrics = z.infer<typeof BootstrapTokenMetricsSchema>;

export const DaemonLatencyDistributionSchema = z.object({
  count: z.number().int().nonnegative(),
  error_count: z.number().int().nonnegative(),
  error_rate: z.number().min(0).max(1),
  avg_ms: z.number().nonnegative(),
  p50_ms: z.number().nonnegative(),
  p95_ms: z.number().nonnegative(),
  max_ms: z.number().nonnegative(),
  error_codes: z.record(z.number().int().nonnegative()),
});
export type DaemonLatencyDistribution = z.infer<typeof DaemonLatencyDistributionSchema>;

export const DaemonOperationLatencySchema = DaemonLatencyDistributionSchema.extend({
  method: z.string().min(1),
});
export type DaemonOperationLatency = z.infer<typeof DaemonOperationLatencySchema>;

export const DaemonLatencyMetricsSchema = z.object({
  overall: DaemonLatencyDistributionSchema,
  by_method: z.array(DaemonOperationLatencySchema),
});
export type DaemonLatencyMetrics = z.infer<typeof DaemonLatencyMetricsSchema>;

export const SyncConflictMetricsSchema = z.object({
  sync_runs: z.number().int().nonnegative(),
  pushed_accepted: z.number().int().nonnegative(),
  pushed_conflicts: z.number().int().nonnegative(),
  pushed_already_processed: z.number().int().nonnegative(),
  pushed_failed: z.number().int().nonnegative(),
  pulled_events: z.number().int().nonnegative(),
  total_pushes_for_conflict_rate: z.number().int().nonnegative(),
  conflict_rate: z.number().min(0).max(1),
  revoked_unauthorized_count: z.number().int().nonnegative(),
  revoked_lease_count: z.number().int().nonnegative(),
});
export type SyncConflictMetrics = z.infer<typeof SyncConflictMetricsSchema>;

export const ReceiptReuseMetricsSchema = z.object({
  total_receipts: z.number().int().nonnegative(),
  unique_sessions: z.number().int().nonnegative(),
  receipts_with_items: z.number().int().nonnegative(),
  receipt_injection_rate: z.number().min(0).max(1),
  total_item_injections: z.number().int().nonnegative(),
  unique_injected_items: z.number().int().nonnegative(),
  reused_items_count: z.number().int().nonnegative(),
  item_reuse_rate: z.number().min(0).max(1),
  multi_session_reused_items: z.number().int().nonnegative(),
  multi_session_reuse_rate: z.number().min(0).max(1),
  cross_agent_reused_items: z.number().int().nonnegative(),
});
export type ReceiptReuseMetrics = z.infer<typeof ReceiptReuseMetricsSchema>;

export const METRICS_WARNING_CODES = [
  'bootstrap_over_budget',
  'bootstrap_near_ceiling',
  'high_sync_conflict_rate',
  'sync_revocation_detected',
  'high_daemon_error_rate',
  'high_daemon_latency',
] as const;
export const MetricsWarningCodeSchema = z.enum(METRICS_WARNING_CODES);
export type MetricsWarningCode = z.infer<typeof MetricsWarningCodeSchema>;

export const MetricsWarningSchema = z.object({
  code: MetricsWarningCodeSchema,
  severity: z.enum(['warn', 'critical']),
  message: z.string().min(1),
});
export type MetricsWarning = z.infer<typeof MetricsWarningSchema>;

export const MetricsSummaryOutputSchema = z.object({
  as_of: IsoUtcDatetimeSchema,
  telemetry_enabled: z.boolean(),
  local_only: z.literal(true),
  phone_home: z.literal(false),
  config_warning: z.string().min(1).nullable(),
  since: IsoUtcDatetimeSchema,
  until: IsoUtcDatetimeSchema,
  total_events_in_window: z.number().int().nonnegative(),
  bootstrap_tokens: BootstrapTokenMetricsSchema,
  daemon_latency: DaemonLatencyMetricsSchema,
  sync_conflicts: SyncConflictMetricsSchema,
  receipt_reuse: ReceiptReuseMetricsSchema,
  warnings: z.array(MetricsWarningSchema),
});
export type MetricsSummaryOutput = z.infer<typeof MetricsSummaryOutputSchema>;

export const TelemetryEventRecordSchema = z.object({
  id: UlidSchema,
  event_type: TelemetryEventTypeSchema,
  method: z.string().min(1).nullable(),
  client_kind: z
    .enum(['claude-code', 'codex', 'antigravity', 'cli', 'orchestrator', 'telegram_hitl'])
    .nullable(),
  agent: AgentKindSchema.nullable(),
  ok: z.boolean(),
  error_code: TelemetryErrorCodeSchema.nullable(),
  duration_ms: z.number().nonnegative().nullable(),
  token_count: z.number().int().nonnegative().nullable(),
  receipt_id: UlidSchema.nullable(),
  session_id: UlidSchema.nullable(),
  pushed_accepted: z.number().int().nonnegative().nullable(),
  pushed_already_processed: z.number().int().nonnegative().nullable(),
  pushed_conflicts: z.number().int().nonnegative().nullable(),
  pushed_failed: z.number().int().nonnegative().nullable(),
  pulled_events: z.number().int().nonnegative().nullable(),
  revoked_code: TelemetryRevokedCodeSchema.nullable(),
  created_at: IsoUtcDatetimeSchema,
});
export type TelemetryEventRecord = z.infer<typeof TelemetryEventRecordSchema>;

export function roundMetric(value: number, decimals = 2): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Deterministic nearest-rank percentile over a pre-sorted ascending array.
 * Returns 0 when the array is empty.
 */
export function computePercentile(sortedAsc: readonly number[], percentile: number): number {
  const n = sortedAsc.length;
  if (n === 0) {
    return 0;
  }
  if (percentile <= 0) {
    return sortedAsc[0] ?? 0;
  }
  if (percentile >= 100) {
    return sortedAsc[n - 1] ?? 0;
  }
  const index = Math.min(n - 1, Math.max(0, Math.ceil((percentile / 100) * n) - 1));
  return sortedAsc[index] ?? 0;
}

/**
 * Normalizes an error code into a strict UPPER_SNAKE_CASE identifier so free-form
 * error text, file paths, or secrets can never leak into telemetry storage.
 */
export function sanitizeTelemetryErrorCode(
  raw: string | null | undefined,
): TelemetryErrorCode | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (TELEMETRY_ERROR_CODE_REGEX.test(trimmed)) {
    return trimmed;
  }
  return 'UNKNOWN_ERROR';
}
