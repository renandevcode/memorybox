/**
 * Pinned local embedding model (Etapa 1b). Single source of truth for:
 *  - the upstream revision (`resolve/<revision>/...` URLs are immutable);
 *  - every artifact's exact size and SHA-256 (verified before any load: fail-closed on mismatch);
 *  - the E5 input prefixes and output dimensionality.
 *
 * Changing any value here is a model change: it invalidates stored embeddings (model_id changes).
 */
export const EMBEDDING_MODEL_REPO = 'Xenova/multilingual-e5-small';
export const EMBEDDING_MODEL_REVISION = '761b726dd34fb83930e26aab4e9ac3899aa1fa78';
/** Stored in `memory_item_embeddings.model_id`. Includes repo, revision and quantization. */
export const EMBEDDING_MODEL_ID = `${EMBEDDING_MODEL_REPO}@${EMBEDDING_MODEL_REVISION.slice(0, 8)}:q8`;
export const EMBEDDING_DIMS = 384;
export const EMBEDDING_QUERY_PREFIX = 'query: ';
export const EMBEDDING_PASSAGE_PREFIX = 'passage: ';
/** Transformers.js dtype that maps to `onnx/model_quantized.onnx` (INT8). */
export const EMBEDDING_DTYPE = 'q8';

export interface PinnedModelFile {
  readonly path: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export const EMBEDDING_MODEL_FILES: readonly PinnedModelFile[] = [
  {
    path: 'config.json',
    sizeBytes: 658,
    sha256: 'cb99455288675345e1a4f411438d5d0adbba5fbd3a67ea4fb03c015433b996c1',
  },
  {
    path: 'tokenizer.json',
    sizeBytes: 17082730,
    sha256: '0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39',
  },
  {
    path: 'tokenizer_config.json',
    sizeBytes: 443,
    sha256: 'a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b',
  },
  {
    path: 'special_tokens_map.json',
    sizeBytes: 167,
    sha256: 'd05497f1da52c5e09554c0cd874037a083e1dc1b9cfd48034d1c717f1afc07a7',
  },
  {
    path: 'onnx/model_quantized.onnx',
    sizeBytes: 118308185,
    sha256: 'f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193',
  },
];

/** Immutable download URL for one pinned artifact (used only by the explicit setup command). */
export function modelFileUrl(relativePath: string): string {
  return `https://huggingface.co/${EMBEDDING_MODEL_REPO}/resolve/${EMBEDDING_MODEL_REVISION}/${relativePath}`;
}
