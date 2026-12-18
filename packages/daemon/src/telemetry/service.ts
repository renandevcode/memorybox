import {
  TELEMETRY_COLLECTED_FIELDS,
  TELEMETRY_DEFAULT_WINDOW,
  TELEMETRY_NEVER_COLLECTED_FIELDS,
  err,
  ok,
  resolveSummaryWindow,
  sanitizeTelemetryErrorCode,
  type AgentKind,
  type ClientKind,
  type DaemonMethod,
  type MetricsSummaryInput,
  type MetricsSummaryOutput,
  type Result,
  type SyncRunOutput,
  type TelemetryConfig,
  type TelemetryResetOutput,
  type TelemetrySetInput,
  type TelemetrySetOutput,
  type TelemetryStatusOutput,
} from '@memorybox/core';
import type { LocalStorage } from '@memorybox/storage-local';
import { DaemonError } from '../errors.js';
import {
  createDefaultTelemetryConfig,
  loadTelemetryConfig,
  saveTelemetryConfigAtomic,
} from './config.js';
import { computeMetricsSummary } from './metrics-aggregator.js';

const PRUNE_EVERY_N_WRITES = 100;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Self-exclusion set: inspecting or toggling local telemetry does NOT pollute
 * Daemon RPC latency metrics or generate recursive telemetry records.
 */
export const TELEMETRY_EXCLUDED_RPC_METHODS: ReadonlySet<DaemonMethod> = new Set<DaemonMethod>([
  'telemetry_status',
  'telemetry_set',
  'telemetry_reset',
  'metrics_summary',
]);

export interface LocalTelemetryServiceOptions {
  readonly storage: LocalStorage;
  readonly configPath: string;
  readonly now?: () => Date;
}

export interface RecordDaemonRpcInput {
  readonly method: DaemonMethod;
  readonly clientKind: ClientKind;
  readonly durationMs: number;
  readonly ok: boolean;
  readonly errorCode?: string | null;
}

export interface RecordBootstrapInput {
  readonly agent: AgentKind;
  readonly tokenCount: number;
  readonly durationMs: number;
  readonly receiptId: string;
  readonly sessionId: string;
}

/**
 * 100% Local Opt-In Telemetry Service (zero phone-home, strict privacy guarantees).
 *
 * - Defaults to `enabled: false` (records ZERO events until explicitly opted in).
 * - Persists config atomically to `~/.memorybox/telemetry.json` (`0600`).
 * - Recording methods are best-effort and never throw or break Daemon RPCs.
 * - Enforces retention (`retention_days` + `max_events`) on startup and every 100 writes.
 */
export class LocalTelemetryService {
  private readonly storage: LocalStorage;
  public readonly configPath: string;
  private readonly now: () => Date;
  private config: TelemetryConfig = createDefaultTelemetryConfig();
  private configWarning: string | null = null;
  private writesSincePrune = 0;

  public constructor(options: LocalTelemetryServiceOptions) {
    this.storage = options.storage;
    this.configPath = options.configPath;
    this.now = options.now ?? (() => new Date());
  }

  public async initialize(): Promise<void> {
    const loaded = await loadTelemetryConfig(this.configPath);
    this.config = loaded.config;
    this.configWarning = loaded.warning;
    this.pruneBestEffort();
  }

  public isEnabled(): boolean {
    return this.config.enabled;
  }

  public getConfig(): TelemetryConfig {
    return this.config;
  }

  public getConfigWarning(): string | null {
    return this.configWarning;
  }

  public getStatus(): Result<TelemetryStatusOutput, DaemonError> {
    const statsResult = this.storage.getTelemetryStorageStats();
    if (!statsResult.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', statsResult.error.message, {
          cause: statsResult.error,
        }),
      );
    }

    return ok({
      as_of: this.now().toISOString(),
      enabled: this.config.enabled,
      local_only: true,
      phone_home: false,
      updated_at: this.config.updated_at,
      config_path: this.configPath,
      config_warning: this.configWarning,
      retention_days: this.config.retention_days,
      max_events: this.config.max_events,
      stored_events_count: statsResult.value.count,
      oldest_event_at: statsResult.value.oldest_event_at,
      newest_event_at: statsResult.value.newest_event_at,
      collected_fields: [...TELEMETRY_COLLECTED_FIELDS],
      never_collected_fields: [...TELEMETRY_NEVER_COLLECTED_FIELDS],
    });
  }

  public async setConfig(
    input: TelemetrySetInput,
  ): Promise<Result<TelemetrySetOutput, DaemonError>> {
    const nowIso = this.now().toISOString();
    const nextConfig: TelemetryConfig = {
      version: 1,
      enabled: input.enabled,
      updated_at: nowIso,
      retention_days: input.retention_days ?? this.config.retention_days,
      max_events: input.max_events ?? this.config.max_events,
    };

    const saved = await saveTelemetryConfigAtomic(this.configPath, nextConfig);
    if (!saved.ok) {
      return saved;
    }

    this.config = saved.value;
    this.configWarning = null;

    const prunedEvents = this.pruneBestEffort();
    const statusResult = this.getStatus();
    if (!statusResult.ok) {
      return statusResult;
    }

    return ok({
      ...statusResult.value,
      pruned_events: prunedEvents,
    });
  }

  public reset(): Result<TelemetryResetOutput, DaemonError> {
    const cleared = this.storage.clearTelemetryEvents();
    if (!cleared.ok) {
      return err(
        new DaemonError('STORAGE_ERROR', cleared.error.message, {
          cause: cleared.error,
        }),
      );
    }

    this.writesSincePrune = 0;
    return ok({
      as_of: this.now().toISOString(),
      enabled: this.config.enabled,
      deleted_events: cleared.value,
      receipts_preserved: true,
    });
  }

  public getMetricsSummary(
    input: MetricsSummaryInput = {},
  ): Result<MetricsSummaryOutput, DaemonError> {
    const nowDate = this.now();
    const nowIso = nowDate.toISOString();

    let sinceIso: string;
    let untilIso: string;

    if (input.since === undefined && input.until === undefined) {
      const resolved = resolveSummaryWindow({
        since: TELEMETRY_DEFAULT_WINDOW,
        now: nowDate,
      });
      if (!resolved.ok) {
        return err(new DaemonError('INVALID_REQUEST', resolved.error.message));
      }
      sinceIso = resolved.value.since;
      untilIso = resolved.value.until;
    } else {
      const resolved = resolveSummaryWindow({
        since: input.since ?? TELEMETRY_DEFAULT_WINDOW,
        until: input.until,
        now: nowDate,
      });
      if (!resolved.ok) {
        return err(new DaemonError('INVALID_REQUEST', resolved.error.message));
      }
      sinceIso = resolved.value.since;
      untilIso = resolved.value.until;
    }

    return computeMetricsSummary({
      storage: this.storage,
      telemetryEnabled: this.config.enabled,
      configWarning: this.configWarning,
      since: sinceIso,
      until: untilIso,
      asOf: nowIso,
    });
  }

  public recordDaemonRpc(input: RecordDaemonRpcInput): void {
    if (!this.config.enabled) {
      return;
    }
    if (TELEMETRY_EXCLUDED_RPC_METHODS.has(input.method)) {
      return;
    }

    try {
      const createdAt = this.now().toISOString();
      this.storage.insertTelemetryEvent({
        event_type: 'daemon_rpc',
        method: input.method,
        client_kind: input.clientKind,
        ok: input.ok,
        error_code: input.ok ? null : sanitizeTelemetryErrorCode(input.errorCode),
        duration_ms: Math.max(0, input.durationMs),
        created_at: createdAt,
      });
      this.onEventRecorded();
    } catch {
      // Best-effort: telemetry failures must never impact Daemon RPC reliability.
    }
  }

  public recordBootstrap(input: RecordBootstrapInput): void {
    if (!this.config.enabled) {
      return;
    }

    try {
      const createdAt = this.now().toISOString();
      this.storage.insertTelemetryEvent({
        event_type: 'bootstrap',
        method: 'context_bootstrap',
        agent: input.agent,
        ok: true,
        duration_ms: Math.max(0, input.durationMs),
        token_count: Math.max(0, Math.round(input.tokenCount)),
        receipt_id: input.receiptId,
        session_id: input.sessionId,
        created_at: createdAt,
      });
      this.onEventRecorded();
    } catch {
      // Best-effort: telemetry failures must never impact context_bootstrap.
    }
  }

  public recordSyncRun(output: SyncRunOutput): void {
    if (!this.config.enabled) {
      return;
    }

    try {
      const createdAt = this.now().toISOString();
      this.storage.insertTelemetryEvent({
        event_type: 'sync_run',
        method: 'sync_run',
        client_kind: 'cli',
        ok: output.status === 'synced',
        error_code: output.revoked_code ?? null,
        pushed_accepted: output.pushed_accepted,
        pushed_already_processed: output.pushed_already_processed,
        pushed_conflicts: output.pushed_conflicts,
        pushed_failed: output.pushed_failed,
        pulled_events: output.pulled_events,
        revoked_code: output.revoked_code ?? null,
        created_at: createdAt,
      });
      this.onEventRecorded();
    } catch {
      // Best-effort: telemetry failures must never impact sync_run.
    }
  }

  private onEventRecorded(): void {
    this.writesSincePrune += 1;
    if (this.writesSincePrune >= PRUNE_EVERY_N_WRITES) {
      this.writesSincePrune = 0;
      this.pruneBestEffort();
    }
  }

  private pruneBestEffort(): number {
    try {
      const cutoffMs = this.now().getTime() - this.config.retention_days * MS_PER_DAY;
      const cutoffIso = new Date(cutoffMs).toISOString();
      const pruned = this.storage.pruneTelemetryEvents({
        cutoffIso,
        maxEvents: this.config.max_events,
      });
      return pruned.ok ? pruned.value : 0;
    } catch {
      return 0;
    }
  }
}
