#!/usr/bin/env node
if (process.env.MEMORYBOX_ROLE === 'executor') process.exit(1);
const { runOrchMcp } = await import('./index.js');
process.exitCode = await runOrchMcp(process.argv.slice(2));
