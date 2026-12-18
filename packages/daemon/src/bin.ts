#!/usr/bin/env node
import { MemoryBoxDaemon, getDefaultDaemonPaths } from './daemon.js';

async function main(): Promise<void> {
  const defaults = getDefaultDaemonPaths(process.env['MEMORYBOX_HOME']);
  const daemon = new MemoryBoxDaemon({
    vaultDir: process.env['MEMORYBOX_VAULT_DIR'] ?? defaults.vaultDir,
    dbPath: process.env['MEMORYBOX_DB_PATH'] ?? defaults.dbPath,
    socketPath: process.env['MEMORYBOX_SOCKET_PATH'] ?? defaults.socketPath,
    tokenStorePath: process.env['MEMORYBOX_TOKEN_STORE_PATH'] ?? defaults.tokenStorePath,
  });

  const started = await daemon.start();
  if (!started.ok) {
    process.stderr.write(
      `[memorybox-daemon] Failed to start (${started.error.code}): ${started.error.message}\n`,
    );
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
