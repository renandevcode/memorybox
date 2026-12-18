import {
  AGENT_KINDS,
  BOOTSTRAP_MAX_TOKENS,
  TELEMETRY_BOOTSTRAP_NEAR_CEILING_MAX,
  TELEMETRY_BOOTSTRAP_NEAR_CEILING_P95,
  TELEMETRY_HIGH_DAEMON_ERROR_RATE,
  TELEMETRY_HIGH_DAEMON_P95_MS,
  TELEMETRY_HIGH_SYNC_CONFLICT_RATE,
  TELEMETRY_MIN_PUSHES_FOR_CONFLICT_ALERT,
  TELEMETRY_MIN_RPCS_FOR_ERROR_ALERT,
  computePercentile,
  err,
  ok,
  roundMetric,
  type AgentKind,
  type BootstrapAgentTokenDistribution,
  type BootstrapTokenDistribution,
  type DaemonLatencyDistribution,
  type DaemonOperationLatency,
  type MemoryReceipt,
  type MetricsSummaryOutput,
  type MetricsWarning,
  type ReceiptReuseMetrics,
  type Result,
  type SyncConflictMetrics,
  type TelemetryEventRecord,
} from '@memorybox/core';
import type { LocalStorage } from '@memorybox/storage-local';
import { DaemonError } from '../errors.js';

export interface ComputeMetricsSummaryOptions {
  readonly storage: LocalStorage;
  readonly telemetryEnabled: boolean;
  readonly configWarning: string | null;
  readonly since: string;
  readonly until: string;
  readonly asOf: string;
}

function summarizeBootstrapTokens(counts: readonly number[]): BootstrapTokenDistribution {
  const n = counts.length;
  if (n === 0) {
    return {
      count: 0,
      avg: 0,
      p50: 0,
      p95: 0,
      max: 0,
      within_budget_count: 0,
      within_budget_rate: 0,
      near_ceiling_count: 0,
    };
  }

  const sorted = [...counts].sort((a, b) => a - b);
  let sum = 0;
  let withinBudget = 0;
  let nearCeiling = 0;
  for (const val of sorted) {
    sum += val;
    if (val <= BOOTSTRAP_MAX_TOKENS) {
      withinBudget += 1;
    }
    if (val >= TELEMETRY_BOOTSTRAP_NEAR_CEILING_P95) {
      nearCeiling += 1;
    }
  }

  return {
    count: n,
    avg: roundMetric(sum / n, 2),
    p50: roundMetric(computePercentile(sorted, 50), 2),
    p95: roundMetric(computePercentile(sorted, 95), 2),
    max: Math.max(0, Math.round(sorted[n - 1] ?? 0)),
    within_budget_count: withinBudget,
    within_budget_rate: roundMetric(withinBudget / n, 4),
    near_ceiling_count: nearCeiling,
  };
}

function summarizeDaemonLatency(
  events: readonly TelemetryEventRecord[],
): DaemonLatencyDistribution {
  const n = events.length;
  if (n === 0) {
    return {
      count: 0,
      error_count: 0,
      error_rate: 0,
      avg_ms: 0,
      p50_ms: 0,
      p95_ms: 0,
      max_ms: 0,
      error_codes: {},
    };
  }

  const durations: number[] = [];
  let sumMs = 0;
  let errorCount = 0;
  const errorCodes: Record<string, number> = {};

  for (const ev of events) {
    const dur = ev.duration_ms ?? 0;
    durations.push(dur);
    sumMs += dur;
    if (!ev.ok) {
      errorCount += 1;
      const code = ev.error_code ?? 'UNKNOWN_ERROR';
      errorCodes[code] = (errorCodes[code] ?? 0) + 1;
    }
  }

  durations.sort((a, b) => a - b);

  return {
    count: n,
    error_count: errorCount,
    error_rate: roundMetric(errorCount / n, 4),
    avg_ms: roundMetric(sumMs / n, 2),
    p50_ms: roundMetric(computePercentile(durations, 50), 2),
    p95_ms: roundMetric(computePercentile(durations, 95), 2),
    max_ms: roundMetric(durations[durations.length - 1] ?? 0, 2),
    error_codes: errorCodes,
  };
}

function summarizeSyncConflicts(events: readonly TelemetryEventRecord[]): SyncConflictMetrics {
  let syncRuns = 0;
  let pushedAccepted = 0;
  let pushedConflicts = 0;
  let pushedAlreadyProcessed = 0;
  let pushedFailed = 0;
  let pulledEvents = 0;
  let revokedUnauthorized = 0;
  let revokedLease = 0;

  for (const ev of events) {
    syncRuns += 1;
    pushedAccepted += ev.pushed_accepted ?? 0;
    pushedConflicts += ev.pushed_conflicts ?? 0;
    pushedAlreadyProcessed += ev.pushed_already_processed ?? 0;
    pushedFailed += ev.pushed_failed ?? 0;
    pulledEvents += ev.pulled_events ?? 0;
    if (ev.revoked_code === 'UNAUTHORIZED_REVOKED') {
      revokedUnauthorized += 1;
    } else if (ev.revoked_code === 'LEASE_REVOKED') {
      revokedLease += 1;
    }
  }

  const totalPushes = pushedAccepted + pushedConflicts;
  const conflictRate = totalPushes > 0 ? roundMetric(pushedConflicts / totalPushes, 4) : 0;

  return {
    sync_runs: syncRuns,
    pushed_accepted: pushedAccepted,
    pushed_conflicts: pushedConflicts,
    pushed_already_processed: pushedAlreadyProcessed,
    pushed_failed: pushedFailed,
    pulled_events: pulledEvents,
    total_pushes_for_conflict_rate: totalPushes,
    conflict_rate: conflictRate,
    revoked_unauthorized_count: revokedUnauthorized,
    revoked_lease_count: revokedLease,
  };
}

function summarizeReceiptReuse(receipts: readonly MemoryReceipt[]): ReceiptReuseMetrics {
  const totalReceipts = receipts.length;
  if (totalReceipts === 0) {
    return {
      total_receipts: 0,
      unique_sessions: 0,
      receipts_with_items: 0,
      receipt_injection_rate: 0,
      total_item_injections: 0,
      unique_injected_items: 0,
      reused_items_count: 0,
      item_reuse_rate: 0,
      multi_session_reused_items: 0,
      multi_session_reuse_rate: 0,
      cross_agent_reused_items: 0,
    };
  }

  const sessions = new Set<string>();
  let receiptsWithItems = 0;
  let totalItemInjections = 0;

  const itemStats = new Map<
    string,
    { receiptCount: number; sessions: Set<string>; agents: Set<string> }
  >();

  for (const receipt of receipts) {
    sessions.add(receipt.session_id);
    const uniqueInReceipt = [...new Set(receipt.injected_item_ids)];
    if (uniqueInReceipt.length > 0) {
      receiptsWithItems += 1;
    }
    for (const itemId of uniqueInReceipt) {
      totalItemInjections += 1;
      let entry = itemStats.get(itemId);
      if (entry === undefined) {
        entry = { receiptCount: 0, sessions: new Set<string>(), agents: new Set<string>() };
        itemStats.set(itemId, entry);
      }
      entry.receiptCount += 1;
      entry.sessions.add(receipt.session_id);
      entry.agents.add(receipt.agent);
    }
  }

  const uniqueInjectedItems = itemStats.size;
  let reusedItemsCount = 0;
  let multiSessionReusedItems = 0;
  let crossAgentReusedItems = 0;

  for (const entry of itemStats.values()) {
    if (entry.receiptCount >= 2) {
      reusedItemsCount += 1;
    }
    if (entry.sessions.size >= 2) {
      multiSessionReusedItems += 1;
    }
    if (entry.agents.size >= 2) {
      crossAgentReusedItems += 1;
    }
  }

  return {
    total_receipts: totalReceipts,
    unique_sessions: sessions.size,
    receipts_with_items: receiptsWithItems,
    receipt_injection_rate: roundMetric(receiptsWithItems / totalReceipts, 4),
    total_item_injections: totalItemInjections,
    unique_injected_items: uniqueInjectedItems,
    reused_items_count: reusedItemsCount,
    item_reuse_rate:
      uniqueInjectedItems > 0 ? roundMetric(reusedItemsCount / uniqueInjectedItems, 4) : 0,
    multi_session_reused_items: multiSessionReusedItems,
    multi_session_reuse_rate:
      uniqueInjectedItems > 0 ? roundMetric(multiSessionReusedItems / uniqueInjectedItems, 4) : 0,
    cross_agent_reused_items: crossAgentReusedItems,
  };
}

function buildMetricsWarnings(
  bootstrapOverall: BootstrapTokenDistribution,
  daemonOverall: DaemonLatencyDistribution,
  syncConflicts: SyncConflictMetrics,
): MetricsWarning[] {
  const warnings: MetricsWarning[] = [];

  if (bootstrapOverall.count > 0) {
    const overBudgetCount = bootstrapOverall.count - bootstrapOverall.within_budget_count;
    if (overBudgetCount > 0) {
      warnings.push({
        code: 'bootstrap_over_budget',
        severity: 'critical',
        message: `${overBudgetCount} bootstrap(s) exceeded the ${BOOTSTRAP_MAX_TOKENS}-token hard ceiling (max=${bootstrapOverall.max})`,
      });
    } else if (
      bootstrapOverall.p95 >= TELEMETRY_BOOTSTRAP_NEAR_CEILING_P95 ||
      bootstrapOverall.max >= TELEMETRY_BOOTSTRAP_NEAR_CEILING_MAX
    ) {
      warnings.push({
        code: 'bootstrap_near_ceiling',
        severity: 'warn',
        message: `bootstrap_token_count approaching ${BOOTSTRAP_MAX_TOKENS}-token ceiling (p95=${bootstrapOverall.p95}, max=${bootstrapOverall.max})`,
      });
    }
  }

  if (
    syncConflicts.total_pushes_for_conflict_rate >= TELEMETRY_MIN_PUSHES_FOR_CONFLICT_ALERT &&
    syncConflicts.conflict_rate >= TELEMETRY_HIGH_SYNC_CONFLICT_RATE
  ) {
    warnings.push({
      code: 'high_sync_conflict_rate',
      severity: 'warn',
      message: `Sync conflict rate is ${(syncConflicts.conflict_rate * 100).toFixed(1)}% (${syncConflicts.pushed_conflicts}/${syncConflicts.total_pushes_for_conflict_rate} pushes contested; threshold >= ${(TELEMETRY_HIGH_SYNC_CONFLICT_RATE * 100).toFixed(0)}%)`,
    });
  }

  const totalRevocations =
    syncConflicts.revoked_lease_count + syncConflicts.revoked_unauthorized_count;
  if (totalRevocations > 0) {
    warnings.push({
      code: 'sync_revocation_detected',
      severity: 'critical',
      message: `Detected ${totalRevocations} sync revocation event(s) (LEASE_REVOKED=${syncConflicts.revoked_lease_count}, UNAUTHORIZED_REVOKED=${syncConflicts.revoked_unauthorized_count})`,
    });
  }

  if (
    daemonOverall.count >= TELEMETRY_MIN_RPCS_FOR_ERROR_ALERT &&
    daemonOverall.error_rate >= TELEMETRY_HIGH_DAEMON_ERROR_RATE
  ) {
    warnings.push({
      code: 'high_daemon_error_rate',
      severity: 'warn',
      message: `Daemon RPC error rate is ${(daemonOverall.error_rate * 100).toFixed(1)}% (${daemonOverall.error_count}/${daemonOverall.count} calls failed; threshold >= ${(TELEMETRY_HIGH_DAEMON_ERROR_RATE * 100).toFixed(0)}%)`,
    });
  }

  if (daemonOverall.count > 0 && daemonOverall.p95_ms >= TELEMETRY_HIGH_DAEMON_P95_MS) {
    warnings.push({
      code: 'high_daemon_latency',
      severity: 'warn',
      message: `Daemon RPC p95 latency is ${daemonOverall.p95_ms}ms (threshold >= ${TELEMETRY_HIGH_DAEMON_P95_MS}ms)`,
    });
  }

  return warnings;
}

export function computeMetricsSummary(
  options: ComputeMetricsSummaryOptions,
): Result<MetricsSummaryOutput, DaemonError> {
  const eventsResult = options.storage.listTelemetryEventsInWindow({
    since: options.since,
    until: options.until,
  });
  if (!eventsResult.ok) {
    return err(
      new DaemonError('STORAGE_ERROR', eventsResult.error.message, {
        cause: eventsResult.error,
      }),
    );
  }

  const events = eventsResult.value;
  const bootstrapEvents: TelemetryEventRecord[] = [];
  const rpcEvents: TelemetryEventRecord[] = [];
  const syncEvents: TelemetryEventRecord[] = [];

  for (const ev of events) {
    if (ev.event_type === 'bootstrap') {
      bootstrapEvents.push(ev);
    } else if (ev.event_type === 'daemon_rpc') {
      rpcEvents.push(ev);
    } else if (ev.event_type === 'sync_run') {
      syncEvents.push(ev);
    }
  }

  // 1. bootstrap_token_count (overall + by_agent)
  const overallBootstrapCounts = bootstrapEvents
    .map((ev) => ev.token_count)
    .filter((v): v is number => v !== null);
  const bootstrapOverall = summarizeBootstrapTokens(overallBootstrapCounts);

  const byAgentCounts = new Map<AgentKind, number[]>();
  for (const agent of AGENT_KINDS) {
    byAgentCounts.set(agent, []);
  }
  for (const ev of bootstrapEvents) {
    if (ev.agent !== null && ev.token_count !== null) {
      byAgentCounts.get(ev.agent)?.push(ev.token_count);
    }
  }
  const byAgent: BootstrapAgentTokenDistribution[] = [];
  for (const agent of AGENT_KINDS) {
    const counts = byAgentCounts.get(agent) ?? [];
    if (counts.length > 0) {
      byAgent.push({
        agent,
        ...summarizeBootstrapTokens(counts),
      });
    }
  }

  // 2. Daemon RPC latency & errors (overall + by_method)
  const daemonOverall = summarizeDaemonLatency(rpcEvents);
  const rpcByMethodMap = new Map<string, TelemetryEventRecord[]>();
  for (const ev of rpcEvents) {
    const methodName = ev.method ?? 'unknown';
    let list = rpcByMethodMap.get(methodName);
    if (list === undefined) {
      list = [];
      rpcByMethodMap.set(methodName, list);
    }
    list.push(ev);
  }
  const byMethod: DaemonOperationLatency[] = [...rpcByMethodMap.entries()]
    .map(([method, list]) => ({
      method,
      ...summarizeDaemonLatency(list),
    }))
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return a.method.localeCompare(b.method);
    });

  // 3. Sync conflict rate
  const syncConflicts = summarizeSyncConflicts(syncEvents);

  // 4. MemoryReceipt reuse rate (strictly linked to opt-in telemetry bootstrap receipt_ids)
  const receiptIds = bootstrapEvents
    .map((ev) => ev.receipt_id)
    .filter((id): id is string => id !== null);
  const receiptsResult = options.storage.getMemoryReceiptsByIds(receiptIds);
  if (!receiptsResult.ok) {
    return err(
      new DaemonError('STORAGE_ERROR', receiptsResult.error.message, {
        cause: receiptsResult.error,
      }),
    );
  }
  const receiptReuse = summarizeReceiptReuse(receiptsResult.value);

  const warnings = buildMetricsWarnings(bootstrapOverall, daemonOverall, syncConflicts);

  return ok({
    as_of: options.asOf,
    telemetry_enabled: options.telemetryEnabled,
    local_only: true,
    phone_home: false,
    config_warning: options.configWarning,
    since: options.since,
    until: options.until,
    total_events_in_window: events.length,
    bootstrap_tokens: {
      budget_ceiling: BOOTSTRAP_MAX_TOKENS,
      overall: bootstrapOverall,
      by_agent: byAgent,
    },
    daemon_latency: {
      overall: daemonOverall,
      by_method: byMethod,
    },
    sync_conflicts: syncConflicts,
    receipt_reuse: receiptReuse,
    warnings,
  });
}
