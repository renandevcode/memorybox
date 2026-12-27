import * as path from 'node:path';
import {
  EMBEDDING_DIMS,
  EMBEDDING_DTYPE,
  EMBEDDING_MODEL_FILES,
  EMBEDDING_MODEL_ID,
  EMBEDDING_MODEL_REPO,
  EMBEDDING_PASSAGE_PREFIX,
  EMBEDDING_QUERY_PREFIX,
  type PinnedModelFile,
} from './model-manifest.js';
import { verifyModelDir } from './model-verify.js';

/** Minimal shape of the feature-extraction callable used here (transformers.js pipeline). */
export type FeatureExtractor = (
  input: string,
  options: { pooling: 'mean'; normalize: boolean },
) => Promise<{ data: ArrayLike<number> }>;

/** Loads a feature extractor strictly from `modelsDir` (no network). Injected in tests. */
export type ExtractorLoader = (modelsDir: string) => Promise<FeatureExtractor>;

/** What the router needs from an embedder: model identity and query embedding only. */
export interface QueryEmbedder {
  readonly modelId: string;
  embedQuery(text: string): Promise<Float32Array>;
}

export type EmbeddingErrorCode =
  | 'MODEL_NOT_INSTALLED'
  | 'INTEGRITY_MISMATCH'
  | 'LOAD_FAILED'
  | 'INFERENCE_FAILED'
  | 'DIMENSION_MISMATCH';

export class EmbeddingError extends Error {
  public readonly code: EmbeddingErrorCode;

  public constructor(code: EmbeddingErrorCode, message: string) {
    super(message);
    this.name = 'EmbeddingError';
    this.code = code;
  }
}

/** Default loader: transformers.js with remote access disabled (zero egress at runtime). */
export const defaultExtractorLoader: ExtractorLoader = async (modelsDir) => {
  const transformers = await import('@huggingface/transformers');
  transformers.env.allowRemoteModels = false;
  transformers.env.allowLocalModels = true;
  transformers.env.localModelPath = `${path.resolve(modelsDir)}${path.sep}`;
  // Single-threaded ONNX session: a short query embedding does not benefit from a thread pool, and
  // idle/spinning ORT workers inside the daemon process inflate compile tail latency (Etapa 1b).
  const extractor = await transformers.pipeline('feature-extraction', EMBEDDING_MODEL_REPO, {
    dtype: EMBEDDING_DTYPE,
    local_files_only: true,
    session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 },
  });
  return (input, options) => extractor(input, options) as ReturnType<FeatureExtractor>;
};

export interface LocalEmbedderOptions {
  readonly modelsDir: string;
  readonly queryCacheSize?: number;
  readonly loader?: ExtractorLoader;
  /**
   * Pins to verify against. Production never passes this (defaults to the manifest); tests use it
   * to exercise the verified path with small fixture files.
   */
  readonly modelFiles?: readonly PinnedModelFile[];
}

/** Normalizes query text for the LRU key and for model input (NFC, trimmed, single spaces, lowercase). */
export function normalizeEmbeddingText(text: string): string {
  return text.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Local multilingual embedder (CPU, ONNX INT8). Fail-closed: the model is only used after every
 * pinned artifact matches its SHA-256; any failure is memoized and reported, never retried silently.
 */
export class LocalEmbedder implements QueryEmbedder {
  public readonly modelId = EMBEDDING_MODEL_ID;
  public readonly dims = EMBEDDING_DIMS;
  private readonly modelsDir: string;
  private readonly loader: ExtractorLoader;
  private readonly modelFiles: readonly PinnedModelFile[];
  private readonly queryCacheSize: number;
  private readonly queryCache = new Map<string, Float32Array>();
  private readyPromise: Promise<FeatureExtractor> | null = null;

  public constructor(options: LocalEmbedderOptions) {
    this.modelsDir = options.modelsDir;
    this.loader = options.loader ?? defaultExtractorLoader;
    this.modelFiles = options.modelFiles ?? EMBEDDING_MODEL_FILES;
    this.queryCacheSize = Math.max(1, options.queryCacheSize ?? 256);
  }

  /**
   * Verifies integrity and loads the model once, then runs one inference to warm the ONNX session.
   * Resolves to the failure instead of throwing, so callers can degrade without breaking compile.
   */
  public async warmup(): Promise<EmbeddingError | null> {
    try {
      const extractor = await this.ensureLoaded();
      await extractor('warmup', { pooling: 'mean', normalize: true });
      return null;
    } catch (cause) {
      return cause instanceof EmbeddingError
        ? cause
        : new EmbeddingError('LOAD_FAILED', String((cause as Error).message ?? cause));
    }
  }

  /** Query embedding with LRU cache keyed by normalized text. */
  public async embedQuery(text: string): Promise<Float32Array> {
    const key = normalizeEmbeddingText(text);
    const cached = this.queryCache.get(key);
    if (cached !== undefined) {
      // Refresh recency (Map preserves insertion order).
      this.queryCache.delete(key);
      this.queryCache.set(key, cached);
      return cached;
    }
    const vector = await this.embedRaw(`${EMBEDDING_QUERY_PREFIX}${key}`);
    this.queryCache.set(key, vector);
    if (this.queryCache.size > this.queryCacheSize) {
      const oldest = this.queryCache.keys().next().value;
      if (oldest !== undefined) {
        this.queryCache.delete(oldest);
      }
    }
    return vector;
  }

  /** Passage embedding (indexing only). Not cached: each stored document is embedded once. */
  public async embedPassage(text: string): Promise<Float32Array> {
    return this.embedRaw(`${EMBEDDING_PASSAGE_PREFIX}${normalizeEmbeddingText(text)}`);
  }

  public isCached(text: string): boolean {
    return this.queryCache.has(normalizeEmbeddingText(text));
  }

  private async embedRaw(input: string): Promise<Float32Array> {
    const extractor = await this.ensureLoaded();
    let output: { data: ArrayLike<number> };
    try {
      output = await extractor(input, { pooling: 'mean', normalize: true });
    } catch (cause) {
      throw new EmbeddingError('INFERENCE_FAILED', String((cause as Error).message ?? cause));
    }
    const vector = Float32Array.from(output.data);
    if (vector.length !== this.dims) {
      throw new EmbeddingError(
        'DIMENSION_MISMATCH',
        `expected ${String(this.dims)} dims, got ${String(vector.length)}`,
      );
    }
    return vector;
  }

  private ensureLoaded(): Promise<FeatureExtractor> {
    if (this.readyPromise === null) {
      this.readyPromise = this.loadVerified();
    }
    return this.readyPromise;
  }

  private async loadVerified(): Promise<FeatureExtractor> {
    const modelDir = path.join(this.modelsDir, EMBEDDING_MODEL_REPO);
    const failure = await verifyModelDir(modelDir, this.modelFiles).catch((cause: unknown) => ({
      path: '*',
      reason: 'missing' as const,
      detail: String((cause as Error).message ?? cause),
    }));
    if (failure !== null) {
      const code: EmbeddingErrorCode =
        failure.reason === 'missing' ? 'MODEL_NOT_INSTALLED' : 'INTEGRITY_MISMATCH';
      throw new EmbeddingError(
        code,
        `${failure.reason} for ${failure.path}: ${failure.detail}. Run "pnpm embeddings:setup".`,
      );
    }
    try {
      return await this.loader(this.modelsDir);
    } catch (cause) {
      throw new EmbeddingError('LOAD_FAILED', String((cause as Error).message ?? cause));
    }
  }
}

/** An embedder that can also embed stored passages (indexing). LocalEmbedder implements both. */
export interface EmbeddingProvider extends QueryEmbedder {
  embedPassage(text: string): Promise<Float32Array>;
}
