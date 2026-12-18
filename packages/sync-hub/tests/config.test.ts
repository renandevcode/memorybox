import { describe, expect, it } from 'vitest';
import {
  SyncHubConfigError,
  parseMigratorConfig,
  parseSyncHubConfig,
  redactDatabaseUrl,
} from '../src/index.js';

describe('Sync Hub configuration', () => {
  it('parses defaults and required APP_DATABASE_URL without requiring MIGRATOR_DATABASE_URL', () => {
    const config = parseSyncHubConfig({
      APP_DATABASE_URL: 'postgres://memorybox_app:secret@127.0.0.1:5433/memorybox',
    });

    expect(config).toEqual({
      host: '127.0.0.1',
      port: 8787,
      logLevel: 'info',
      appDatabaseUrl: 'postgres://memorybox_app:secret@127.0.0.1:5433/memorybox',
      pgPoolMax: 10,
      pgStatementTimeoutMs: 10000,
      pgConnectTimeoutMs: 5000,
    });
  });

  it('parses custom host, port, pool limits and optional MIGRATOR_DATABASE_URL', () => {
    const config = parseSyncHubConfig({
      HOST: '0.0.0.0',
      PORT: '9090',
      LOG_LEVEL: 'warn',
      APP_DATABASE_URL: 'postgresql://memorybox_app:pw@db.internal:5432/memorybox',
      MIGRATOR_DATABASE_URL: 'postgres://memorybox_migrator:pw@db.internal:5432/memorybox',
      PG_POOL_MAX: '25',
      PG_STATEMENT_TIMEOUT_MS: '5000',
      PG_CONNECT_TIMEOUT_MS: '2000',
    });

    expect(config.host).toBe('0.0.0.0');
    expect(config.port).toBe(9090);
    expect(config.logLevel).toBe('warn');
    expect(config.pgPoolMax).toBe(25);
    expect(config.migratorDatabaseUrl).toBe(
      'postgres://memorybox_migrator:pw@db.internal:5432/memorybox',
    );
  });

  it('rejects missing or non-postgres APP_DATABASE_URL and invalid PORT without leaking credentials', () => {
    expect(() => parseSyncHubConfig({})).toThrow(SyncHubConfigError);

    expect(() =>
      parseSyncHubConfig({
        APP_DATABASE_URL: 'mysql://user:super_secret_pw@127.0.0.1:3306/memorybox',
        PORT: '70000',
      }),
    ).toThrow(SyncHubConfigError);

    try {
      parseSyncHubConfig({
        APP_DATABASE_URL: 'http://user:super_secret_pw@127.0.0.1/db',
      });
    } catch (error) {
      expect(error).toBeInstanceOf(SyncHubConfigError);
      expect((error as Error).message).not.toContain('super_secret_pw');
    }
  });

  it('parses migrator config separately and requires MIGRATOR_DATABASE_URL', () => {
    expect(() => parseMigratorConfig({})).toThrow(SyncHubConfigError);

    const migrator = parseMigratorConfig({
      MIGRATOR_DATABASE_URL: 'postgres://memorybox_migrator:dev@127.0.0.1:5433/memorybox',
    });
    expect(migrator.migratorDatabaseUrl).toBe(
      'postgres://memorybox_migrator:dev@127.0.0.1:5433/memorybox',
    );
    expect(migrator.pgStatementTimeoutMs).toBe(30000);
  });

  it('redacts passwords in database URLs', () => {
    expect(
      redactDatabaseUrl('postgres://memorybox_app:top_secret_pw@127.0.0.1:5433/memorybox'),
    ).toBe('postgres://memorybox_app:***@127.0.0.1:5433/memorybox');
    expect(redactDatabaseUrl('not-a-url')).toBe('<redacted-database-url>');
  });
});
