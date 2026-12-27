import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EMBEDDING_MODEL_FILES, type PinnedModelFile } from './model-manifest.js';

export interface ModelIntegrityFailure {
  readonly path: string;
  readonly reason: 'missing' | 'size_mismatch' | 'sha256_mismatch';
  readonly detail: string;
}

/** Streaming SHA-256 of a file (never loads the whole artifact into memory). */
export async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve());
    stream.on('error', reject);
  });
  return hash.digest('hex');
}

/**
 * Verifies every pinned artifact under `modelDir` (size first, then SHA-256). Returns the first
 * failure found, or `null` when all artifacts match the manifest exactly.
 */
export async function verifyModelDir(
  modelDir: string,
  files: readonly PinnedModelFile[] = EMBEDDING_MODEL_FILES,
): Promise<ModelIntegrityFailure | null> {
  for (const file of files) {
    const absolute = path.join(modelDir, file.path);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(absolute);
    } catch {
      return { path: file.path, reason: 'missing', detail: 'artifact not found in model dir' };
    }
    if (!stat.isFile() || stat.size !== file.sizeBytes) {
      return {
        path: file.path,
        reason: 'size_mismatch',
        detail: `expected ${String(file.sizeBytes)} bytes, found ${String(stat.size)}`,
      };
    }
    const digest = await sha256File(absolute);
    if (digest !== file.sha256) {
      return { path: file.path, reason: 'sha256_mismatch', detail: 'SHA-256 differs from pin' };
    }
  }
  return null;
}
