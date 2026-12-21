import {
  EventReceiptSchema,
  OutboxEventEnvelopeSchema,
  type EventReceipt,
  type UdsOrchestratorCapability,
} from '@memorybox/contracts';
import { generateUlid } from '@memorybox/orch-core';
import type { OrchestratorRepository, OutboxRecord } from '@memorybox/orch-persistence';
import { redactText } from '@memorybox/redaction';
import {
  ForbiddenUdsCapabilityError,
  isOfflineTransportError,
  resolveDefaultMemoryBoxSocketPath,
  sendNdjsonOverUds,
  validateRequiredOrchestratorCapabilities,
  type UdsJsonResponse,
} from './uds-transport.js';

export { ForbiddenUdsCapabilityError, resolveDefaultMemoryBoxSocketPath };

export interface OutboxDrainerOptions {
  readonly repo: OrchestratorRepository;
  readonly socketPath?: string;
  readonly token: string;
  readonly capabilities?: readonly string[];
  readonly batchSize?: number;
  readonly connectTimeoutMs?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
}

export interface OutboxDrainReport {
  readonly attempted: number;
  readonly sent: number;
  readonly accepted: number;
  readonly duplicate: number;
  readonly retryable: number;
  readonly permanent: number;
  readonly offline: boolean;
}

const PERMANENT_ERROR_CODES = new Set([
  'VALIDATION_ERROR',
  'INVALID_PARAMS',
  'SCHEMA_ERROR',
  'REJECTED',
  'UNSUPPORTED_SCHEMA_VERSION',
]);

export function validateOrchestratorCapabilities(
  capabilities: readonly string[],
): readonly UdsOrchestratorCapability[] {
  return validateRequiredOrchestratorCapabilities(capabilities, 'events:append');
}

/**
 * Asynchronous UDS Outbox Drainer (P1C / ADR-005 / CONTRACTS_SPEC §5).
 *
 * Sends `OutboxEventEnvelope`-validated rows to Memory Box `daemon.sock` using NDJSON framing
 * (`{ id, token, method: 'events.append', params }`), validates `EventReceipt` responses, and
 * NEVER blocks or fails the Orchestrator loop if the Memory Box daemon is offline or unreachable.
 */
export class OutboxDrainer {
  private readonly repo: OrchestratorRepository;
  private readonly socketPath: string;
  private readonly token: string;
  readonly capabilities: readonly UdsOrchestratorCapability[];
  private readonly batchSize: number;
  private readonly connectTimeoutMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;

  constructor(options: OutboxDrainerOptions) {
    this.repo = options.repo;
    this.socketPath = options.socketPath ?? resolveDefaultMemoryBoxSocketPath();
    this.token = options.token;
    this.capabilities = validateOrchestratorCapabilities(options.capabilities ?? ['events:append']);
    this.batchSize = Math.max(1, Math.floor(options.batchSize ?? 50));
    this.connectTimeoutMs = Math.max(200, Math.floor(options.connectTimeoutMs ?? 5_000));
    this.baseBackoffMs = Math.max(50, Math.floor(options.baseBackoffMs ?? 1_000));
    this.maxBackoffMs = Math.max(this.baseBackoffMs, Math.floor(options.maxBackoffMs ?? 300_000));
  }

  private computeNextAttemptIso(currentAttempts: number, nowMs: number): string {
    const exponent = Math.min(currentAttempts, 16);
    const delayMs = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** exponent);
    return new Date(nowMs + delayMs).toISOString();
  }

  async drainOnce(options?: { readonly nowIso?: string }): Promise<OutboxDrainReport> {
    const nowIso = options?.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);
    const effectiveNowMs = Number.isNaN(nowMs) ? Date.now() : nowMs;
    const dueRows = this.repo.listDueOutbox({ nowIso, limit: this.batchSize });

    let attempted = 0;
    let sent = 0;
    let accepted = 0;
    let duplicate = 0;
    let retryable = 0;
    let permanent = 0;
    let offline = false;

    for (const row of dueRows) {
      attempted += 1;
      const outcome = await this.deliverSingleRow(row, effectiveNowMs);
      if (outcome === 'accepted') {
        sent += 1;
        accepted += 1;
      } else if (outcome === 'duplicate') {
        sent += 1;
        duplicate += 1;
      } else if (outcome === 'permanent') {
        permanent += 1;
      } else {
        retryable += 1;
        if (outcome === 'offline') {
          offline = true;
        }
      }
    }

    return {
      attempted,
      sent,
      accepted,
      duplicate,
      retryable,
      permanent,
      offline,
    };
  }

  private async deliverSingleRow(
    row: OutboxRecord,
    nowMs: number,
  ): Promise<'accepted' | 'duplicate' | 'retryable' | 'offline' | 'permanent'> {
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(row.envelope_json) as unknown;
    } catch (err) {
      const msg = redactText(
        `Invalid JSON in outbox row ${String(row.outbox_id)}: ${err instanceof Error ? err.message : String(err)}`,
      ).redacted;
      this.repo.markOutboxFailedPermanent({ outboxId: row.outbox_id, error: msg });
      return 'permanent';
    }

    const envelopeCheck = OutboxEventEnvelopeSchema.safeParse(parsedRaw);
    if (!envelopeCheck.success) {
      const msg = redactText(
        `Outbox envelope failed schema validation: ${envelopeCheck.error.message}`,
      ).redacted;
      this.repo.markOutboxFailedPermanent({ outboxId: row.outbox_id, error: msg });
      return 'permanent';
    }

    const envelope = envelopeCheck.data;
    const reqId = generateUlid(nowMs);
    const requestLine = JSON.stringify({
      id: reqId,
      token: this.token,
      method: 'events.append',
      params: envelope,
    });

    let responseLine: string;
    try {
      responseLine = await sendNdjsonOverUds({
        socketPath: this.socketPath,
        payloadLine: requestLine,
        timeoutMs: this.connectTimeoutMs,
      });
    } catch (err) {
      const isOffline = isOfflineTransportError(err);
      const errMsg = redactText(err instanceof Error ? err.message : String(err)).redacted;
      this.repo.markOutboxFailedRetryable({
        outboxId: row.outbox_id,
        error: errMsg,
        nextAttemptAt: this.computeNextAttemptIso(row.attempts, nowMs),
      });
      return isOffline ? 'offline' : 'retryable';
    }

    let parsedResp: UdsJsonResponse;
    try {
      parsedResp = JSON.parse(responseLine) as UdsJsonResponse;
    } catch (err) {
      const errMsg = redactText(
        `Invalid NDJSON response from daemon: ${err instanceof Error ? err.message : String(err)}`,
      ).redacted;
      this.repo.markOutboxFailedRetryable({
        outboxId: row.outbox_id,
        error: errMsg,
        nextAttemptAt: this.computeNextAttemptIso(row.attempts, nowMs),
      });
      return 'retryable';
    }

    if (parsedResp.ok !== true) {
      const errCode =
        typeof parsedResp.error?.code === 'string' ? parsedResp.error.code : 'UDS_ERROR';
      const errMessage =
        typeof parsedResp.error?.message === 'string'
          ? parsedResp.error.message
          : 'Daemon returned ok=false';
      const sanitizedErr = redactText(`[${errCode}] ${errMessage}`).redacted;

      if (PERMANENT_ERROR_CODES.has(errCode)) {
        this.repo.markOutboxFailedPermanent({
          outboxId: row.outbox_id,
          error: sanitizedErr,
        });
        return 'permanent';
      }

      this.repo.markOutboxFailedRetryable({
        outboxId: row.outbox_id,
        error: sanitizedErr,
        nextAttemptAt: this.computeNextAttemptIso(row.attempts, nowMs),
      });
      return 'retryable';
    }

    const receiptCheck = EventReceiptSchema.safeParse(parsedResp.result);
    if (!receiptCheck.success) {
      const errMsg = redactText(
        `Invalid EventReceipt from daemon: ${receiptCheck.error.message}`,
      ).redacted;
      this.repo.markOutboxFailedRetryable({
        outboxId: row.outbox_id,
        error: errMsg,
        nextAttemptAt: this.computeNextAttemptIso(row.attempts, nowMs),
      });
      return 'retryable';
    }

    const receipt: EventReceipt = receiptCheck.data;
    if (receipt.event_id !== envelope.event_id) {
      const errMsg = `Receipt event_id mismatch: expected ${envelope.event_id}, got ${receipt.event_id}`;
      this.repo.markOutboxFailedRetryable({
        outboxId: row.outbox_id,
        error: errMsg,
        nextAttemptAt: this.computeNextAttemptIso(row.attempts, nowMs),
      });
      return 'retryable';
    }

    if (receipt.status === 'accepted' || receipt.status === 'duplicate') {
      this.repo.markOutboxSent({
        outboxId: row.outbox_id,
        receiptStatus: receipt.status,
        persistedSequence: receipt.persisted_sequence,
        projectedSequence: receipt.projected_sequence,
        sentAt: new Date(nowMs).toISOString(),
      });
      return receipt.status;
    }

    const rejectReason = redactText(receipt.reason ?? 'Rejected by Memory Box daemon').redacted;
    this.repo.markOutboxFailedPermanent({
      outboxId: row.outbox_id,
      error: rejectReason,
      receiptStatus: 'rejected',
      persistedSequence: receipt.persisted_sequence,
      projectedSequence: receipt.projected_sequence,
    });
    return 'permanent';
  }
}
