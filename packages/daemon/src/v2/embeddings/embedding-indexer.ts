import type { LocalStorage } from '@memorybox/storage-local';
import type { EmbeddingProvider } from './local-embedder.js';
import { indexEmbeddingBatch } from './index-embeddings.js';

export interface EmbeddingIndexerOptions {
  readonly storage: LocalStorage;
  readonly embedder: EmbeddingProvider;
  readonly nowIso: () => string;
  readonly debounceMs?: number;
  readonly batchSize?: number;
  readonly onError?: (message: string) => void;
}

/**
 * Background, non-blocking incremental indexer (Etapa 1b). Runs only after the model is ready
 * (`enable()`), coalesces bursts of writes (debounce), is single-flight, and never runs inside a
 * query or compile call. Errors are reported through `onError`, never swallowed.
 */
export class EmbeddingIndexer {
  private readonly options: EmbeddingIndexerOptions;
  private enabled = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private scheduled: Promise<void> | null = null;
  private running: Promise<void> | null = null;
  private rerunRequested = false;

  public constructor(options: EmbeddingIndexerOptions) {
    this.options = options;
  }

  /** Called once the model passed warmup. Until then scheduling is a no-op. */
  public enable(): void {
    this.enabled = true;
    this.schedule();
  }

  /** Debounced trigger (used by item writes and startup). Returns immediately. */
  public schedule(): void {
    if (!this.enabled) {
      return;
    }
    if (this.timer !== null) {
      return;
    }
    this.scheduled = new Promise<void>((resolve) => {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.run().then(() => {
          this.scheduled = null;
          resolve();
        });
      }, this.options.debounceMs ?? 500);
      this.timer.unref();
    });
  }

  /** Resolves when no indexing pass is in flight (for tests and shutdown). */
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

  private async drain(): Promise<void> {
    const batchSize = this.options.batchSize ?? 32;
    try {
      for (;;) {
        const batch = await indexEmbeddingBatch(
          this.options.storage,
          this.options.embedder,
          batchSize,
          this.options.nowIso(),
        );
        if (batch.indexed === 0) {
          return;
        }
      }
    } catch (cause) {
      this.options.onError?.(cause instanceof Error ? cause.message : String(cause));
    }
  }
}
