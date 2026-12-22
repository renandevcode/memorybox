#!/usr/bin/env node
import { redactString } from '@memorybox/orch-runtime';
import { runOrchCli } from './cli.js';

runOrchCli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    process.stderr.write(
      `[orch] Fatal error: ${redactString(error instanceof Error ? error.message : String(error))}\n`,
    );
    process.exitCode = 1;
  });
