/**
 * Pure vector helpers for the local embedding index (no I/O, no runtime model dependency).
 */

/**
 * Cosine similarity in [-1, 1]. Returns 0 for mismatched dimensions or zero-norm vectors, so a
 * malformed row can never produce a spurious match.
 */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) {
    return 0;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** Copies a SQLite BLOB into an aligned Float32Array (SQLite buffers are not guaranteed aligned). */
export function float32FromBlob(blob: Uint8Array): Float32Array {
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer, 0, copy.byteLength / Float32Array.BYTES_PER_ELEMENT);
}

/** Serializes a Float32Array as little-endian raw bytes for a BLOB column. */
export function float32ToBlob(vector: Float32Array): Buffer {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
}
