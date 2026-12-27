#!/usr/bin/env node
/**
 * Explicit reindex of local embeddings (Etapa 1b). Incremental by default: only active items with a
 * missing embedding or a changed content_hash are embedded. `--force` drops this model's embeddings
 * first and re-embeds every active item.
 *
 * Usage: pnpm embeddings:reindex [--force] [--db <path>] [--models-dir <dir>]
 * Stop the daemon before running against the same database to avoid writer contention.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    force: { type: 'boolean', default: false },
    db: { type: 'string' },
    'models-dir': { type: 'string' },
  },
  strict: true,
});

const { getDefaultDaemonPaths } = await import(path.join(root, 'packages/daemon/dist/index.js'));
const { LocalEmbedder } = await import(
  path.join(root, 'packages/daemon/dist/v2/embeddings/local-embedder.js')
);
const { indexEmbeddingBatch } = await import(
  path.join(root, 'packages/daemon/dist/v2/embeddings/index-embeddings.js')
);
const { LocalStorage } = await import(path.join(root, 'packages/storage-local/dist/index.js'));

const defaults = getDefaultDaemonPaths();
const dbPath = values.db ? path.resolve(values.db) : defaults.dbPath;
const modelsDir = values['models-dir']
  ? path.resolve(values['models-dir'])
  : (process.env['MEMORYBOX_MODELS_DIR'] ?? path.join(os.homedir(), '.memorybox', 'models'));

const opened = LocalStorage.open({ vaultDir: defaults.vaultDir, dbPath });
if (!opened.ok) {
  process.stderr.write(`Erro ao abrir o banco: ${opened.error.message}\n`);
  process.exitCode = 2;
} else {
  const storage = opened.value;
  try {
    const embedder = new LocalEmbedder({ modelsDir });
    const warmupError = await embedder.warmup();
    if (warmupError !== null) {
      process.stderr.write(`Modelo indisponível (${warmupError.code}): ${warmupError.message}\n`);
      process.exitCode = 1;
    } else {
      if (values.force) {
        const cleared = storage.deleteMemoryItemEmbeddings(embedder.modelId);
        if (!cleared.ok) throw cleared.error;
        process.stdout.write(
          `[embeddings:reindex] --force: removidos ${String(cleared.value)} embeddings de ${embedder.modelId}\n`,
        );
      }
      let total = 0;
      const started = Date.now();
      for (;;) {
        const batch = await indexEmbeddingBatch(storage, embedder, 64, new Date().toISOString());
        total += batch.indexed;
        if (batch.indexed === 0) break;
      }
      process.stdout.write(
        `[embeddings:reindex] ${String(total)} itens indexados em ${String(Date.now() - started)} ms (modelo ${embedder.modelId})\n`,
      );
    }
  } finally {
    storage.close();
  }
}
