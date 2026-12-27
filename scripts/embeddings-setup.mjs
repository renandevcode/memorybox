#!/usr/bin/env node
/**
 * Explicit, one-off setup of the pinned local embedding model (Etapa 1b).
 *
 * This is the ONLY place in the project that touches the network for embeddings. The daemon
 * itself never downloads: it loads strictly from the local directory (zero runtime egress).
 *
 * For each pinned artifact: skip if already present and verified; otherwise download to a
 * `.part` file, check size and SHA-256 against the pin, then atomically rename. Any mismatch
 * deletes the partial file and fails the command (fail-closed).
 *
 * Usage: pnpm embeddings:setup [--models-dir <dir>]   (default: ~/.memorybox/models)
 */
import { createWriteStream } from 'node:fs';
import process from 'node:process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = await import(
  path.join(root, 'packages/daemon/dist/v2/embeddings/model-manifest.js')
);
const verifier = await import(
  path.join(root, 'packages/daemon/dist/v2/embeddings/model-verify.js')
);

function parseModelsDir(argv) {
  const index = argv.indexOf('--models-dir');
  if (index !== -1 && argv[index + 1]) {
    return path.resolve(argv[index + 1]);
  }
  return path.join(os.homedir(), '.memorybox', 'models');
}

const modelsRoot = parseModelsDir(process.argv.slice(2));
const modelDir = path.join(modelsRoot, manifest.EMBEDDING_MODEL_REPO);
await fs.mkdir(path.join(modelDir, 'onnx'), { recursive: true });

process.stdout.write(
  `[embeddings:setup] model ${manifest.EMBEDDING_MODEL_REPO}@${manifest.EMBEDDING_MODEL_REVISION}\n`,
);
process.stdout.write(`[embeddings:setup] target ${modelDir}\n`);

let downloaded = 0;
for (const file of manifest.EMBEDDING_MODEL_FILES) {
  const target = path.join(modelDir, file.path);
  const existing = await verifier.verifyModelDir(modelDir, [file]);
  if (existing === null) {
    process.stdout.write(`[embeddings:setup] ok (already verified) ${file.path}\n`);
    continue;
  }
  const url = manifest.modelFileUrl(file.path);
  const partial = `${target}.part`;
  process.stdout.write(`[embeddings:setup] downloading ${file.path} (${file.sizeBytes} bytes)\n`);
  const response = await globalThis.fetch(url, { redirect: 'follow' });
  if (!response.ok || response.body === null) {
    throw new Error(`download failed for ${file.path}: HTTP ${response.status}`);
  }
  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(partial));
    const actual = await fs.stat(partial);
    if (actual.size !== file.sizeBytes) {
      throw new Error(
        `size mismatch for ${file.path}: expected ${file.sizeBytes}, got ${actual.size}`,
      );
    }
    const digest = await verifier.sha256File(partial);
    if (digest !== file.sha256) {
      throw new Error(`SHA-256 mismatch for ${file.path}: refusing to install`);
    }
    await fs.rename(partial, target);
    downloaded += 1;
    process.stdout.write(`[embeddings:setup] verified ${file.path}\n`);
  } catch (error) {
    await fs.rm(partial, { force: true });
    throw error;
  }
}

const finalCheck = await verifier.verifyModelDir(modelDir);
if (finalCheck !== null) {
  throw new Error(
    `model verification failed after setup: ${finalCheck.path} (${finalCheck.reason})`,
  );
}
process.stdout.write(
  `[embeddings:setup] done: ${downloaded} downloaded, all ${manifest.EMBEDDING_MODEL_FILES.length} artifacts verified\n`,
);
