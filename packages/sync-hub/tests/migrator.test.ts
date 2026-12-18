import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MigrationError,
  computeMigrationChecksum,
  getDefaultMigrationsDir,
  loadMigrationFiles,
  parseMigrationFilename,
  runMigrations,
  type AppliedMigrationRecord,
  type PgPoolClientLike,
  type PgPoolLike,
  type PgQueryResult,
} from '../src/index.js';

function createMockMigrationPool(options?: {
  applied?: readonly AppliedMigrationRecord[];
  failSqlContaining?: string;
}): {
  pool: PgPoolLike;
  executed: string[];
  inserted: Array<{ version: string; name: string; checksum: string }>;
} {
  const executed: string[] = [];
  const inserted: Array<{ version: string; name: string; checksum: string }> = [];
  const existing = [...(options?.applied ?? [])];

  const client: PgPoolClientLike = {
    async query<Row extends object = Record<string, unknown>>(
      text: string,
      values?: readonly unknown[],
    ): Promise<PgQueryResult<Row>> {
      const trimmed = text.trim();
      executed.push(trimmed);

      if (options?.failSqlContaining && trimmed.includes(options.failSqlContaining)) {
        throw new Error('simulated migration SQL error');
      }

      if (trimmed.startsWith('SELECT version, name, checksum')) {
        return {
          rows: existing as unknown as readonly Row[],
          rowCount: existing.length,
        };
      }

      if (trimmed.startsWith('INSERT INTO schema_migrations')) {
        const version = String(values?.[0] ?? '');
        const name = String(values?.[1] ?? '');
        const checksum = String(values?.[2] ?? '');
        inserted.push({ version, name, checksum });
        existing.push({
          version,
          name,
          checksum,
          applied_at: new Date().toISOString(),
        });
      }

      return { rows: [], rowCount: 0 };
    },
    release(): void {},
  };

  const pool: PgPoolLike = {
    async query<Row extends object = Record<string, unknown>>(): Promise<PgQueryResult<Row>> {
      return { rows: [], rowCount: 0 };
    },
    async connect(): Promise<PgPoolClientLike> {
      return client;
    },
    async end(): Promise<void> {},
  };

  return { pool, executed, inserted };
}

describe('Sync Hub migration runner', () => {
  it('loads the repository SQL migrations in deterministic order with valid checksums', async () => {
    const migrations = await loadMigrationFiles(getDefaultMigrationsDir());

    expect(migrations.map((m) => m.filename)).toEqual([
      '0001_initial_schema.sql',
      '0002_rls_and_grants.sql',
      '0003_review_queue_indexes.sql',
      '0004_team_notifications_signature_and_index.sql',
      '0005_summary_events_index.sql',
    ]);
    for (const migration of migrations) {
      expect(migration.checksum).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(migration.checksum).toBe(computeMigrationChecksum(migration.sql));
    }

    // Verify critical invariants in the SQL files
    expect(migrations[0]?.sql).toContain('CREATE TABLE memory_events');
    expect(migrations[0]?.sql).toContain('UNIQUE (tenant_id, operation_id)');
    expect(migrations[0]?.sql).toContain('FOREIGN KEY (tenant_id, project_id)');
    expect(migrations[0]?.sql).toContain('FOREIGN KEY (tenant_id, ref_memory_id)');
    expect(migrations[1]?.sql).toContain('FORCE ROW LEVEL SECURITY');
    expect(migrations[1]?.sql).toContain("nullif(current_setting('app.tenant_id', true), '')");
    expect(migrations[1]?.sql).toContain(
      'GRANT SELECT, INSERT ON TABLE memory_events TO memorybox_app',
    );
  });

  it('normalizes CRLF when computing checksums and validates filenames', () => {
    expect(computeMigrationChecksum('SELECT 1;\r\nSELECT 2;\r\n')).toBe(
      computeMigrationChecksum('SELECT 1;\nSELECT 2;\n'),
    );
    expect(parseMigrationFilename('0001_initial_schema.sql')).toEqual({
      version: '0001',
      name: 'initial_schema',
    });
    expect(() => parseMigrationFilename('bad-name.sql')).toThrow(MigrationError);
  });

  it('rejects duplicate migration versions in a directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-mig-dup-'));
    try {
      await writeFile(join(dir, '0001_first.sql'), 'SELECT 1;\n', 'utf8');
      await writeFile(join(dir, '0001_second.sql'), 'SELECT 2;\n', 'utf8');
      await expect(loadMigrationFiles(dir)).rejects.toMatchObject({
        code: 'INVALID_MIGRATION_FILE',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('applies pending migrations under advisory lock and skips them on re-run', async () => {
    const { pool, executed, inserted } = createMockMigrationPool();

    const first = await runMigrations(pool);
    expect(first).toEqual({
      applied: [
        '0001_initial_schema.sql',
        '0002_rls_and_grants.sql',
        '0003_review_queue_indexes.sql',
        '0004_team_notifications_signature_and_index.sql',
        '0005_summary_events_index.sql',
      ],
      skipped: [],
      total: 5,
    });
    expect(inserted).toHaveLength(5);
    expect(executed[0]).toContain('pg_advisory_lock');
    expect(executed[executed.length - 1]).toContain('pg_advisory_unlock');

    const second = await runMigrations(pool);
    expect(second).toEqual({
      applied: [],
      skipped: [
        '0001_initial_schema.sql',
        '0002_rls_and_grants.sql',
        '0003_review_queue_indexes.sql',
        '0004_team_notifications_signature_and_index.sql',
        '0005_summary_events_index.sql',
      ],
      total: 5,
    });
  });

  it('fails fast with MIGRATION_CHECKSUM_MISMATCH if an applied migration changed', async () => {
    const { pool } = createMockMigrationPool({
      applied: [
        {
          version: '0001',
          name: 'initial_schema',
          checksum: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
          applied_at: '2026-12-18T00:00:00Z',
        },
      ],
    });

    await expect(runMigrations(pool)).rejects.toMatchObject({
      code: 'MIGRATION_CHECKSUM_MISMATCH',
      version: '0001',
    });
  });

  it('rolls back the transaction and unlocks advisory lock when a migration SQL fails', async () => {
    const { pool, executed } = createMockMigrationPool({
      failSqlContaining: 'CREATE POLICY tenant_isolation_tenants',
    });

    await expect(runMigrations(pool)).rejects.toMatchObject({
      code: 'MIGRATION_FAILED',
      version: '0002',
    });

    expect(executed).toContain('ROLLBACK');
    expect(executed[executed.length - 1]).toContain('pg_advisory_unlock');
  });
});
