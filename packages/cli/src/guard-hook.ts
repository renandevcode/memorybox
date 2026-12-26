#!/usr/bin/env node
// Lightweight hook entrypoint (dist/guard-hook.js). Keep imports minimal: this runs on every
// Claude Code hook event, so loading the full CLI (daemon, storage, sqlite) would add ~700 ms.
import { runGuardHook } from './guardrails/hook-entry.js';

const [subcommand, ...rest] = process.argv.slice(2);
const io = {
  cwd: process.cwd(),
  env: process.env,
  stdout: (text: string): void => {
    process.stdout.write(text);
  },
  stderr: (text: string): void => {
    process.stderr.write(text);
  },
};

runGuardHook(subcommand, rest, io)
  .then((code) => {
    process.exitCode = code;
  })
  .catch(() => {
    process.exitCode = 0; // fail-open
  });
