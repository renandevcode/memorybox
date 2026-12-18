#!/usr/bin/env node
import { runCli } from './cli.js';

async function main(): Promise<void> {
  const exitCode = await runCli(process.argv.slice(2));
  process.exitCode = exitCode;
}

main().catch((error: unknown) => {
  process.stderr.write(
    `[mb] Fatal error: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
