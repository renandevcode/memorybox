#!/usr/bin/env node
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { MemoryBoxDaemon, getDefaultDaemonPaths } from './daemon.js';
import { loadSyncConfig } from './sync/index.js';
import { LocalEmbedder } from './v2/embeddings/local-embedder.js';

interface PidFileRecord {
  readonly version: 1;
  readonly pid: number;
  readonly socket_path: string;
  readonly base_dir: string;
  readonly started_at: string;
}

async function writePidFileAtomic(pidFilePath: string, record: PidFileRecord): Promise<void> {
  const dir = path.dirname(pidFilePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(
    dir,
    `.daemon.pid.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const payload = `${JSON.stringify(record, null, 2)}\n`;
  const handle = await fs.open(tempPath, 'wx', 0o600);
  try {
    await handle.writeFile(payload, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (process.platform !== 'win32') {
    await fs.chmod(tempPath, 0o600);
  }
  await fs.rename(tempPath, pidFilePath);
}

async function removeOwnPidFile(pidFilePath: string, expectedPid: number): Promise<void> {
  try {
    const raw = await fs.readFile(pidFilePath, 'utf8');
    const parsed = JSON.parse(raw) as { pid?: unknown };
    if (parsed.pid !== expectedPid) {
      return;
    }
    await fs.unlink(pidFilePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      // Best-effort cleanup if file is corrupted or unreadable during shutdown.
      try {
        await fs.unlink(pidFilePath);
      } catch {
        // Ignore secondary cleanup error.
      }
    }
  }
}

async function main(): Promise<void> {
  const defaults = getDefaultDaemonPaths(process.env['MEMORYBOX_HOME']);
  const socketPath = process.env['MEMORYBOX_SOCKET_PATH'] ?? defaults.socketPath;
  const pidFilePath =
    process.env['MEMORYBOX_PID_FILE'] ?? path.join(path.dirname(socketPath), 'daemon.pid');

  const syncConfigResult = await loadSyncConfig({
    baseDir: defaults.baseDir,
    env: process.env,
  });
  if (!syncConfigResult.ok) {
    process.stderr.write(
      `[memorybox-daemon] Invalid sync configuration (${syncConfigResult.error.code}): ${syncConfigResult.error.message}\n`,
    );
    process.exitCode = 1;
    return;
  }

  // Etapa 1b: local query embedder. Warmup runs in the background so startup never waits for the
  // model; until it is ready (or if it is not installed) compile degrades to FTS5/BM25 with a warning.
  const embedderModelsDir =
    process.env['MEMORYBOX_MODELS_DIR'] ?? path.join(defaults.baseDir, 'models');
  const queryEmbedder = new LocalEmbedder({ modelsDir: embedderModelsDir });
  const reportEmbeddingError = (message: string): void => {
    process.stderr.write(`[memorybox-daemon] embeddings: ${message}\n`);
  };

  const daemon = new MemoryBoxDaemon({
    queryEmbedder,
    onEmbeddingError: reportEmbeddingError,
    continuityOnly: process.env['MEMORYBOX_PILOT_CONTINUITY_ONLY'] === '1',
    vaultDir: process.env['MEMORYBOX_VAULT_DIR'] ?? defaults.vaultDir,
    dbPath: process.env['MEMORYBOX_DB_PATH'] ?? defaults.dbPath,
    cacheDir: process.env['MEMORYBOX_CACHE_DIR'] ?? defaults.cacheDir,
    socketPath,
    tokenStorePath: process.env['MEMORYBOX_TOKEN_STORE_PATH'] ?? defaults.tokenStorePath,
    hubUrl: syncConfigResult.value.hubUrl,
    hubPublicKeyPem: syncConfigResult.value.hubPublicKeyPem,
    defaultTenantId: syncConfigResult.value.tenantId,
    defaultDeviceId: syncConfigResult.value.deviceId,
  });
  void queryEmbedder.warmup().then((warmupError) => {
    if (warmupError !== null) {
      reportEmbeddingError(
        `local model unavailable (${warmupError.code}); compile uses FTS5/BM25 only`,
      );
      return;
    }
    daemon.enableEmbeddingIndexing();
  });

  const started = await daemon.start();
  if (!started.ok) {
    process.stderr.write(
      `[memorybox-daemon] Failed to start (${started.error.code}): ${started.error.message}\n`,
    );
    process.exitCode = 1;
    return;
  }

  try {
    await writePidFileAtomic(pidFilePath, {
      version: 1,
      pid: process.pid,
      socket_path: daemon.socketPath,
      base_dir: defaults.baseDir,
      started_at: new Date().toISOString(),
    });
  } catch (error) {
    process.stderr.write(
      `[memorybox-daemon] Failed to write PID file "${pidFilePath}": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    await daemon.stop();
    process.exitCode = 1;
    return;
  }

  process.stderr.write(
    `[memorybox-daemon] Listening on ${daemon.socketPath} (pid=${process.pid})\n`,
  );

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    process.stderr.write(`[memorybox-daemon] Received ${signal}, shutting down cleanly...\n`);
    try {
      await daemon.stop();
      await removeOwnPidFile(pidFilePath, process.pid);
    } catch (error) {
      process.stderr.write(
        `[memorybox-daemon] Error during shutdown: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    }
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

void main();
