import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  SyncHubConfigError,
  parseMigratorConfig,
  parseSyncHubConfig,
  redactDatabaseUrl,
} from '../src/index.js';
import { TEST_LEASE_PRIVATE_KEY_BASE64, TEST_LEASE_PRIVATE_KEY_PEM } from './support/lease-key.js';

const SECRET = 'config-test-session-secret-0123456789abcdef';

describe('Sync Hub configuration', () => {
  it('parses defaults and required APP_DATABASE_URL without requiring MIGRATOR_DATABASE_URL', () => {
    const config = parseSyncHubConfig({
      APP_DATABASE_URL: 'postgres://memorybox_app:secret@127.0.0.1:5433/memorybox',
      SYNC_HUB_SESSION_SECRET: SECRET,
      SYNC_HUB_LEASE_PRIVATE_KEY: TEST_LEASE_PRIVATE_KEY_BASE64,
    });

    expect(config).toEqual({
      host: '127.0.0.1',
      port: 8787,
      logLevel: 'info',
      appDatabaseUrl: 'postgres://memorybox_app:secret@127.0.0.1:5433/memorybox',
      pgPoolMax: 10,
      pgStatementTimeoutMs: 10000,
      pgConnectTimeoutMs: 5000,
      sessionSecret: SECRET,
      leasePrivateKey: TEST_LEASE_PRIVATE_KEY_BASE64,
      captureRateLimitMax: 30,
      captureRateLimitWindowMs: 60000,
      notifyRateLimitMax: 20,
      notifyRateLimitWindowMs: 60000,
      corsOrigins: [],
    });
  });

  it('parses capture rate limit and opt-in CORS origins while rejecting wildcard "*"', () => {
    const base = {
      APP_DATABASE_URL: 'postgres://memorybox_app:pw@127.0.0.1:5433/memorybox',
      SYNC_HUB_SESSION_SECRET: SECRET,
      SYNC_HUB_LEASE_PRIVATE_KEY: TEST_LEASE_PRIVATE_KEY_BASE64,
    };

    const parsed = parseSyncHubConfig({
      ...base,
      CAPTURE_RATE_LIMIT_MAX: '15',
      CAPTURE_RATE_LIMIT_WINDOW_MS: '30000',
      SYNC_HUB_CORS_ORIGINS: 'https://capture.example.com, http://localhost:4173',
    });

    expect(parsed.captureRateLimitMax).toBe(15);
    expect(parsed.captureRateLimitWindowMs).toBe(30000);
    expect(parsed.corsOrigins).toEqual(['https://capture.example.com', 'http://localhost:4173']);

    expect(() =>
      parseSyncHubConfig({
        ...base,
        SYNC_HUB_CORS_ORIGINS: '*',
      }),
    ).toThrow(SyncHubConfigError);

    expect(() =>
      parseSyncHubConfig({
        ...base,
        SYNC_HUB_CORS_ORIGINS: 'http://insecure.example.com',
      }),
    ).toThrow(SyncHubConfigError);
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
      SYNC_HUB_SESSION_SECRET: SECRET,
      SYNC_HUB_LEASE_PRIVATE_KEY: TEST_LEASE_PRIVATE_KEY_PEM,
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

  it('requires SYNC_HUB_SESSION_SECRET with at least 32 bytes and never echoes it', () => {
    const base = {
      APP_DATABASE_URL: 'postgres://memorybox_app:pw@127.0.0.1:5433/memorybox',
      SYNC_HUB_LEASE_PRIVATE_KEY: TEST_LEASE_PRIVATE_KEY_BASE64,
    };
    expect(() => parseSyncHubConfig(base)).toThrow(SyncHubConfigError);

    const shortSecret = 'too-short-secret-31-bytes-xxxxx';
    expect(Buffer.byteLength(shortSecret)).toBe(31);
    try {
      parseSyncHubConfig({ ...base, SYNC_HUB_SESSION_SECRET: shortSecret });
      expect.unreachable('short secret must be rejected');
    } catch (error) {
      expect(error).toBeInstanceOf(SyncHubConfigError);
      expect((error as Error).message).not.toContain(shortSecret);
    }

    const exact = 'x'.repeat(32);
    expect(parseSyncHubConfig({ ...base, SYNC_HUB_SESSION_SECRET: exact }).sessionSecret).toBe(
      exact,
    );
  });

  it('requires a valid Ed25519 SYNC_HUB_LEASE_PRIVATE_KEY and never echoes key material', () => {
    const base = {
      APP_DATABASE_URL: 'postgres://memorybox_app:pw@127.0.0.1:5433/memorybox',
      SYNC_HUB_SESSION_SECRET: SECRET,
    };
    expect(() => parseSyncHubConfig(base)).toThrow(SyncHubConfigError);

    const bogusKey = 'not-a-valid-ed25519-private-key-material-xyz';
    try {
      parseSyncHubConfig({ ...base, SYNC_HUB_LEASE_PRIVATE_KEY: bogusKey });
      expect.unreachable('invalid lease key must be rejected');
    } catch (error) {
      expect(error).toBeInstanceOf(SyncHubConfigError);
      expect((error as Error).message).not.toContain(bogusKey);
    }

    // Non-Ed25519 private key (RSA) must be rejected without echoing the PEM
    const rsaPem = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    try {
      parseSyncHubConfig({ ...base, SYNC_HUB_LEASE_PRIVATE_KEY: rsaPem });
      expect.unreachable('RSA key must be rejected');
    } catch (error) {
      expect(error).toBeInstanceOf(SyncHubConfigError);
      expect((error as Error).message).not.toContain('BEGIN PRIVATE KEY');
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
