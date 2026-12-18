#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { parseMigratorConfig, redactDatabaseUrl } from '../config.js';
import { runMigrations } from './migrator.js';
import { createPgPool } from './pool.js';

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const normalizedArgs = rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs;

  const { values } = parseArgs({
    args: normalizedArgs,
    options: {
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    process.stdout.write(
      'Usage: memorybox-sync-hub-migrate [--json]\nRequires MIGRATOR_DATABASE_URL in environment.\n',
    );
    return;
  }

  const config = parseMigratorConfig(process.env);
  const pool = createPgPool(config.migratorDatabaseUrl, {
    max: 1,
    statementTimeoutMs: config.pgStatementTimeoutMs,
    connectTimeoutMs: config.pgConnectTimeoutMs,
    applicationName: 'memorybox-sync-hub-migrator',
  });

  try {
    const report = await runMigrations(pool);
    if (values.json) {
      process.stdout.write(`${JSON.stringify(report)}\n`);
    } else {
      process.stdout.write(
        `Migrations complete on ${redactDatabaseUrl(config.migratorDatabaseUrl)}: applied=${report.applied.length}, skipped=${report.skipped.length}, total=${report.total}\n`,
      );
      for (const file of report.applied) {
        process.stdout.write(`  + ${file}\n`);
      }
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Migration error: ${message}\n`);
  process.exitCode = 1;
});
