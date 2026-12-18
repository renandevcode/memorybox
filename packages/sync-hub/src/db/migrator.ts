import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeSha256 } from '@memorybox/core';
import { MigrationError } from '../errors.js';
import type { PgPoolLike } from './types.js';

export interface MigrationFile {
  readonly version: string;
  readonly name: string;
  readonly filename: string;
  readonly sql: string;
  readonly checksum: string;
}

export interface AppliedMigrationRecord {
  readonly version: string;
  readonly name: string;
  readonly checksum: string;
  readonly applied_at: string;
}

export interface MigrationRunReport {
  readonly applied: readonly string[];
  readonly skipped: readonly string[];
  readonly total: number;
}

export interface RunMigrationsOptions {
  readonly migrationsDir?: string;
}

const MIGRATION_FILENAME_REGEX = /^(\d{4})_([a-z0-9_]+)\.sql$/;

// Fixed 64-bit advisory lock key reserved for Memory Box Sync Hub migrations
const MIGRATION_ADVISORY_LOCK_KEY = '731942856103847291';

const ENSURE_SCHEMA_MIGRATIONS_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
BEGIN
  REVOKE ALL ON TABLE schema_migrations FROM PUBLIC;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'memorybox_app') THEN
    REVOKE ALL ON TABLE schema_migrations FROM memorybox_app;
  END IF;
END
$$;
`;

export function getDefaultMigrationsDir(): string {
  return fileURLToPath(new URL('../../migrations', import.meta.url));
}

export function parseMigrationFilename(filename: string): { version: string; name: string } {
  const match = MIGRATION_FILENAME_REGEX.exec(filename);
  if (!match) {
    throw new MigrationError(
      'INVALID_MIGRATION_FILE',
      `Invalid migration filename "${filename}". Expected NNNN_snake_case.sql.`,
    );
  }
  const version = match[1];
  const name = match[2];
  if (!version || !name) {
    throw new MigrationError(
      'INVALID_MIGRATION_FILE',
      `Invalid migration filename "${filename}". Expected NNNN_snake_case.sql.`,
    );
  }
  return { version, name };
}

export function computeMigrationChecksum(sql: string): string {
  const normalized = sql.replace(/\r\n/g, '\n');
  return computeSha256(normalized);
}

export async function loadMigrationFiles(
  migrationsDir: string = getDefaultMigrationsDir(),
): Promise<readonly MigrationFile[]> {
  const entries = await readdir(migrationsDir, { withFileTypes: true });
  const sqlFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, 'en'));

  const seenVersions = new Set<string>();
  const migrations: MigrationFile[] = [];

  for (const filename of sqlFiles) {
    const { version, name } = parseMigrationFilename(filename);
    if (seenVersions.has(version)) {
      throw new MigrationError(
        'INVALID_MIGRATION_FILE',
        `Duplicate migration version "${version}" in ${migrationsDir}.`,
        { version },
      );
    }
    seenVersions.add(version);

    const sql = await readFile(join(migrationsDir, filename), 'utf8');
    if (sql.trim().length === 0) {
      throw new MigrationError('INVALID_MIGRATION_FILE', `Migration file "${filename}" is empty.`, {
        version,
      });
    }

    migrations.push({
      version,
      name,
      filename,
      sql,
      checksum: computeMigrationChecksum(sql),
    });
  }

  return migrations;
}

export async function runMigrations(
  pool: PgPoolLike,
  options: RunMigrationsOptions = {},
): Promise<MigrationRunReport> {
  const migrations = await loadMigrationFiles(options.migrationsDir);
  const client = await pool.connect();
  let lockAcquired = false;
  let releaseError: Error | undefined;

  try {
    await client.query('SELECT pg_advisory_lock($1::bigint)', [MIGRATION_ADVISORY_LOCK_KEY]);
    lockAcquired = true;

    await client.query(ENSURE_SCHEMA_MIGRATIONS_SQL);

    const existingResult = await client.query<AppliedMigrationRecord>(
      'SELECT version, name, checksum, applied_at::text AS applied_at FROM schema_migrations ORDER BY version ASC',
    );
    const existingByVersion = new Map<string, AppliedMigrationRecord>(
      existingResult.rows.map((row) => [row.version, row]),
    );

    const applied: string[] = [];
    const skipped: string[] = [];

    for (const migration of migrations) {
      const existing = existingByVersion.get(migration.version);
      if (existing) {
        if (existing.checksum !== migration.checksum) {
          throw new MigrationError(
            'MIGRATION_CHECKSUM_MISMATCH',
            `Checksum mismatch for already-applied migration ${migration.version} (${migration.filename}). Expected ${existing.checksum}, got ${migration.checksum}.`,
            { version: migration.version },
          );
        }
        skipped.push(migration.filename);
        continue;
      }

      let txOpen = false;
      try {
        await client.query('BEGIN');
        txOpen = true;
        await client.query(migration.sql);
        await client.query(
          'INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
          [migration.version, migration.name, migration.checksum],
        );
        await client.query('COMMIT');
        txOpen = false;
        applied.push(migration.filename);
      } catch (error) {
        if (txOpen) {
          try {
            await client.query('ROLLBACK');
          } catch (rollbackErr) {
            releaseError =
              rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
          }
        }
        throw new MigrationError(
          'MIGRATION_FAILED',
          `Failed applying migration ${migration.filename}: ${error instanceof Error ? error.message : String(error)}`,
          { version: migration.version, cause: error },
        );
      }
    }

    return {
      applied,
      skipped,
      total: migrations.length,
    };
  } finally {
    if (lockAcquired && !releaseError) {
      try {
        await client.query('SELECT pg_advisory_unlock($1::bigint)', [MIGRATION_ADVISORY_LOCK_KEY]);
      } catch (unlockErr) {
        releaseError = unlockErr instanceof Error ? unlockErr : new Error(String(unlockErr));
      }
    }
    client.release(releaseError);
  }
}
