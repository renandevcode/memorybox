#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadShimConfig } from './config.js';
import { createMcpShimServer } from './server.js';
import { DaemonUdsClient } from './uds-client.js';

async function main(): Promise<void> {
  const configResult = await loadShimConfig(process.env);
  if (!configResult.ok) {
    process.stderr.write(
      `[memorybox-mcp-shim] Configuration error (${configResult.error.code}): ${configResult.error.message}\n`,
    );
    process.exitCode = 1;
    return;
  }

  const client = new DaemonUdsClient({
    socketPath: configResult.value.socketPath,
    token: configResult.value.token,
    timeoutMs: configResult.value.timeoutMs,
  });

  const server = createMcpShimServer({ client });
  const transport = new StdioServerTransport();

  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) {
      return;
    }
    closing = true;
    try {
      await server.close();
    } catch (error) {
      process.stderr.write(
        `[memorybox-mcp-shim] Error closing transport: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  };

  process.once('SIGINT', () => {
    void shutdown();
  });
  process.once('SIGTERM', () => {
    void shutdown();
  });

  await server.connect(transport);
}

void main().catch((error: unknown) => {
  process.stderr.write(
    `[memorybox-mcp-shim] Fatal error: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
