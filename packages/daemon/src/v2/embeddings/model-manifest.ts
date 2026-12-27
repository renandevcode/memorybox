/**
 * Pinned local embedding model (Etapa 1b, paraphrase-multilingual-MiniLM-L12-v2 INT8). Single source of truth for:
 *  - the upstream revision (`resolve/<revision>/...` URLs are immutable);
 *  - every artifact's exact size and SHA-256 (verified before any load: fail-closed on mismatch);
 *  - the input prefixes (none for this model) and output dimensionality.
 *
 * Changing any value here is a model change: it invalidates stored embeddings (model_id changes).
 */
export const EMBEDDING_MODEL_REPO = 'Xenova/paraphrase-multilingual-MiniLM-L12-v2';
export const EMBEDDING_MODEL_REVISION = '2c4055b12046f11709e9df2c122e59ffbdc2f900';
/** Stored in `memory_item_embeddings.model_id`. Includes repo, revision and quantization. */
export const EMBEDDING_MODEL_ID = `${EMBEDDING_MODEL_REPO}@${EMBEDDING_MODEL_REVISION.slice(0, 8)}:q8`;
export const EMBEDDING_DIMS = 384;
/** paraphrase-multilingual models take raw text (no E5-style prefixes). */
export const EMBEDDING_QUERY_PREFIX = '';
export const EMBEDDING_PASSAGE_PREFIX = '';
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
    sizeBytes: 673,
    sha256: '05b570bff786faa5c4604152aa16f19f77ed6dfc31e47dd0f3dd987078693ac7',
  },
  {
    path: 'tokenizer.json',
    sizeBytes: 17082913,
    sha256: 'b60b6b43406a48bf3638526314f3d232d97058bc93472ff2de930d43686fa441',
  },
  {
    path: 'tokenizer_config.json',
    sizeBytes: 496,
    sha256: '3f5961b9ac86288cccdb97f32fb848d6187c78e1603958c53f3ea1f296b7d8a2',
  },
  {
    path: 'special_tokens_map.json',
    sizeBytes: 280,
    sha256: '06e405a36dfe4b9604f484f6a1e619af1a7f7d09e34a8555eb0b77b66318067f',
  },
  {
    path: 'onnx/model_quantized.onnx',
    sizeBytes: 118308126,
    sha256: '66fc00f5f29afcaff34092e1bdd20008ca3918265a82fb9695a551e510cc4ebc',
  },
];

/** Immutable download URL for one pinned artifact (used only by the explicit setup command). */
export function modelFileUrl(relativePath: string): string {
  return `https://huggingface.co/${EMBEDDING_MODEL_REPO}/resolve/${EMBEDDING_MODEL_REVISION}/${relativePath}`;
}
