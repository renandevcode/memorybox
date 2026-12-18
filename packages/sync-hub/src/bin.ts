#!/usr/bin/env node
import { parseSyncHubConfig } from './config.js';
import { startSyncHubServer } from './server.js';

async function main(): Promise<void> {
  const config = parseSyncHubConfig(process.env);
  const running = await startSyncHubServer(config);

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    running.server.log.info({ signal }, 'Shutting down Sync Hub');
    running
      .close()
      .then(() => {
        process.exit(0);
      })
      .catch((error: unknown) => {
        running.server.log.error({ err: error }, 'Error during graceful shutdown');
        process.exit(1);
      });
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Sync Hub startup failed: ${message}\n`);
  process.exitCode = 1;
});
