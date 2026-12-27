import type { LocalStorage } from '@memorybox/storage-local';
import type { QueryEmbedder } from './local-embedder.js';

/** Upper bound on passage text sent to the model (keeps indexing cost predictable). */
export const EMBEDDING_PASSAGE_MAX_CHARS = 2000;

export function buildPassageText(item: {
  title: string;
  summary: string;
  body_md: string;
}): string {
  return `${item.title}\n${item.summary}\n${item.body_md}`.slice(0, EMBEDDING_PASSAGE_MAX_CHARS);
}

export interface EmbeddingIndexResult {
  readonly indexed: number;
  /** Candidates still missing/stale after this batch (run again to continue). */
  readonly remaining: number;
}

/**
 * Explicit incremental indexing: embeds only ACTIVE items whose embedding is missing or whose
 * content_hash changed for the embedder's model. Never invoked from context compile.
 */
export async function indexEmbeddingBatch(
  storage: LocalStorage,
  embedder: QueryEmbedder & { embedPassage(text: string): Promise<Float32Array> },
  batchSize: number,
  nowIso: string,
): Promise<EmbeddingIndexResult> {
  const candidatesRes = storage.listEmbeddingCandidates(embedder.modelId, batchSize);
  if (!candidatesRes.ok) {
    throw new Error(`embedding candidates unavailable: ${candidatesRes.error.code}`);
  }
  const rows = [];
  for (const candidate of candidatesRes.value) {
    const vector = await embedder.embedPassage(buildPassageText(candidate));
    rows.push({
      item_id: candidate.id,
      model_id: embedder.modelId,
      content_hash: candidate.content_hash,
      vector,
      updated_at: nowIso,
    });
  }
  if (rows.length > 0) {
    const written = storage.upsertMemoryItemEmbeddings(rows);
    if (!written.ok) {
      throw new Error(`embedding upsert failed: ${written.error.code}`);
    }
  }
  const remainingRes = storage.listEmbeddingCandidates(embedder.modelId, batchSize);
  return {
    indexed: rows.length,
    remaining: remainingRes.ok ? remainingRes.value.length : -1,
  };
}
