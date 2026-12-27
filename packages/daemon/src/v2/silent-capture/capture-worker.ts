import {
  MemoryItemSchema,
  computeMemoryContentHash,
  generateUlid,
  type MemoryItem,
} from '@memorybox/core';
import { redactText } from '@memorybox/redaction';
import type { CaptureJobRow, LocalStorage } from '@memorybox/storage-local';
import { deriveSummaryFromBody } from '../../token-budget.js';
import type { CandidateExtractor } from './candidate-extractor.js';
import { planCaptureProposals } from './capture-planner.js';

export interface SessionCaptureWorkerOptions {
  readonly storage: LocalStorage;
  readonly extractor: CandidateExtractor;
  readonly nowIso: () => string;
  readonly debounceMs?: number;
  readonly maxAttempts?: number;
  readonly maxProposalsPerJob?: number;
  readonly maxPendingPerToken?: number;
  readonly retryBackoffMs?: number;
  /** Finished (done/failed) jobs older than this are purged during a worker pass. Default 7 days. */
  readonly retentionMs?: number;
  readonly onError?: (message: string) => void;
}

export const CAPTURE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface SessionCaptureJobInput {
  readonly token_id: string;
  readonly client_kind: string;
  readonly user_id: string;
  readonly tenant_id: string | null;
  readonly project_id: string;
  /** Must already be redacted by the caller; the worker redacts again defensively (SEC-008). */
  readonly text_redacted: string;
  readonly source_hash: string;
  readonly captured_at: string;
}

/**
 * Background silent-capture worker (Etapa 2a). It only runs queued jobs: enqueueing is a fast
 * synchronous SQLite insert and never waits for extraction. Single-flight; failures are retried with
 * backoff and finally recorded as `failed`; errors are reported through `onError`, never swallowed.
 * Every produced item is a `proposed` quarantine entry (SEC-002), never `active`.
 */
export class SessionCaptureWorker {
  private readonly options: SessionCaptureWorkerOptions;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private scheduled: Promise<void> | null = null;
  private running: Promise<void> | null = null;
  private rerunRequested = false;

  public constructor(options: SessionCaptureWorkerOptions) {
    this.options = options;
  }

  /** Synchronous, fast enqueue. Returns the job id. */
  public enqueue(job: SessionCaptureJobInput, jobId: string = generateUlid()) {
    const res = this.options.storage.enqueueCaptureJob(
      { id: jobId, ...job },
      this.options.maxPendingPerToken ?? 20,
    );
    if (res.ok) {
      this.schedule();
    }
    return res.ok ? { ok: true as const, value: jobId } : res;
  }

  public schedule(): void {
    if (this.timer !== null) return;
    this.scheduled = new Promise<void>((resolve) => {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.run().then(() => {
          this.scheduled = null;
          resolve();
        });
      }, this.options.debounceMs ?? 250);
      this.timer.unref();
    });
  }

  /** Resolves when no pass is pending or running (tests, shutdown). */
  public async whenIdle(): Promise<void> {
    for (
      let pending = this.scheduled ?? this.running;
      pending !== null;
      pending = this.scheduled ?? this.running
    ) {
      await pending;
    }
  }

  private run(): Promise<void> {
    if (this.running !== null) {
      this.rerunRequested = true;
      return this.running;
    }
    this.running = this.drain().finally(() => {
      this.running = null;
      if (this.rerunRequested) {
        this.rerunRequested = false;
        this.schedule();
      }
    });
    return this.running;
  }

  /** Idempotency: a transcript this token already queued (pending or done) is not queued again. */
  public isAlreadyCaptured(tokenId: string, sourceHash: string): boolean {
    const res = this.options.storage.hasCaptureJobForHash(tokenId, sourceHash);
    return res.ok && res.value;
  }

  private async drain(): Promise<void> {
    const { storage } = this.options;
    this.purgeExpired();
    for (;;) {
      const claimed = storage.claimDueCaptureJob(this.options.nowIso());
      if (!claimed.ok) {
        this.options.onError?.(`claim failed: ${claimed.error.message}`);
        return;
      }
      if (claimed.value === null) return;
      await this.process(claimed.value);
    }
  }

  private purgeExpired(): void {
    const retentionMs = this.options.retentionMs ?? CAPTURE_RETENTION_MS;
    const cutoff = new Date(Date.parse(this.options.nowIso()) - retentionMs).toISOString();
    const purged = this.options.storage.purgeFinishedCaptureJobs(cutoff);
    if (!purged.ok) {
      this.options.onError?.(`capture retention purge failed: ${purged.error.message}`);
    }
  }

  private async process(job: CaptureJobRow): Promise<void> {
    const { storage } = this.options;
    try {
      const nowIso = this.options.nowIso();
      const text = redactText(job.text_redacted).redacted;
      const candidates = this.options.extractor.extract(text);
      const existing = storage.listCaptureDedupCandidates({
        tenantId: job.tenant_id,
        projectId: job.project_id,
        limit: 500,
      });
      if (!existing.ok) throw existing.error;

      const plan = planCaptureProposals({
        candidates,
        existing: existing.value,
        maxProposals: this.options.maxProposalsPerJob ?? 8,
      });

      for (const planned of plan.proposals) {
        const title = redactText(planned.candidate.title).redacted.trim();
        const bodyMd = redactText(planned.candidate.body).redacted.trim() || title;
        const summary = deriveSummaryFromBody(bodyMd, title);
        const item: MemoryItem = {
          id: generateUlid(),
          tenant_id: job.tenant_id,
          project_id: job.project_id,
          scope: 'project',
          epistemic_type: planned.candidate.epistemic_type,
          lifecycle: 'proposed',
          origin: 'agent',
          title,
          summary,
          body_md: bodyMd,
          valid_from: nowIso,
          valid_to: null,
          replaces_id: planned.replacesId,
          related_paths: [],
          commit_sha: null,
          // SEC-003: provenance is derived here from the authenticated session and the captured job,
          // never from any field of the producer payload.
          provenance: {
            author_id: job.user_id,
            source_ref: `session-capture:${job.client_kind}:${job.captured_at}:${job.source_hash.slice(0, 16)}`,
            session_id: job.token_id,
          },
          version: 1,
          content_hash: computeMemoryContentHash({ title, summary, body_md: bodyMd }),
          updated_at: nowIso,
        };
        const validated = MemoryItemSchema.safeParse(item);
        if (!validated.success) continue;
        const written = storage.upsertIndexedItem(validated.data, null);
        if (!written.ok) throw written.error;
      }

      const done = storage.completeCaptureJob(job.id, nowIso);
      if (!done.ok) throw done.error;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      this.options.onError?.(
        `capture job ${job.id} failed (attempt ${String(job.attempts)}): ${message}`,
      );
      const maxAttempts = this.options.maxAttempts ?? 3;
      const backoff = (this.options.retryBackoffMs ?? 1000) * 2 ** (job.attempts - 1);
      const nowMs = Date.parse(this.options.nowIso());
      const next = new Date(nowMs + backoff).toISOString();
      const recorded = storage.failCaptureJob(
        job,
        message,
        next,
        maxAttempts,
        this.options.nowIso(),
      );
      if (!recorded.ok) {
        this.options.onError?.(`could not record capture failure: ${recorded.error.message}`);
      }
    }
  }
}
