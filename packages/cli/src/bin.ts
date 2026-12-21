#!/usr/bin/env node
// SEC-001: Executor guard on first executable line — zero I/O, no module loading, no UDS socket probe.
if (process.env['MEMORYBOX_ROLE'] === 'executor' && process.argv[2] === 'hook') {
  process.exit(0);
}

async function main(): Promise<void> {
  const { runCli } = await import('./cli.js');
  const exitCode = await runCli(process.argv.slice(2));
  process.exitCode = exitCode;
}

main().catch((error: unknown) => {
  process.stderr.write(
    `[mb] Fatal error: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
