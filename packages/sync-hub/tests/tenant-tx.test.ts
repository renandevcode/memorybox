import { describe, expect, it } from 'vitest';
import {
  TenantContextError,
  withTenantTx,
  type PgPoolClientLike,
  type PgPoolLike,
  type PgQueryResult,
} from '../src/index.js';

interface RecordedQuery {
  readonly text: string;
  readonly values?: readonly unknown[];
}

function createFakePool(options?: { failOnQuery?: (sql: string) => Error | undefined }): {
  pool: PgPoolLike;
  queries: RecordedQuery[];
  releaseCalls: Array<Error | boolean | undefined>;
} {
  const queries: RecordedQuery[] = [];
  const releaseCalls: Array<Error | boolean | undefined> = [];

  const client: PgPoolClientLike = {
    async query<Row extends object = Record<string, unknown>>(
      text: string,
      values?: readonly unknown[],
    ): Promise<PgQueryResult<Row>> {
      const normalized = text.trim();
      queries.push(values !== undefined ? { text: normalized, values } : { text: normalized });
      const err = options?.failOnQuery?.(normalized);
      if (err) {
        throw err;
      }
      return { rows: [], rowCount: 0 };
    },
    release(err?: Error | boolean): void {
      releaseCalls.push(err);
    },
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

  return { pool, queries, releaseCalls };
}

describe('withTenantTx', () => {
  it('wraps callback in BEGIN, SET LOCAL tenant/principal context, COMMIT, and clean release', async () => {
    const { pool, queries, releaseCalls } = createFakePool();

    const value = await withTenantTx(
      pool,
      { tenantId: 'ten_alpha', principalId: 'usr_alice' },
      async (client) => {
        await client.query('SELECT id FROM memory_items');
        return 'ok-result';
      },
    );

    expect(value).toBe('ok-result');
    expect(queries.map((q) => q.text)).toEqual([
      'BEGIN',
      expect.stringContaining("set_config('app.tenant_id', $1, true)"),
      'SELECT id FROM memory_items',
      'COMMIT',
    ]);
    expect(queries[1]?.values).toEqual(['ten_alpha', 'usr_alice']);
    expect(releaseCalls).toEqual([undefined]);
  });

  it('uses BEGIN READ ONLY when readOnly option is true', async () => {
    const { pool, queries } = createFakePool();

    await withTenantTx(
      pool,
      { tenantId: 'ten_alpha', principalId: 'usr_alice' },
      async () => undefined,
      { readOnly: true },
    );

    expect(queries[0]?.text).toBe('BEGIN READ ONLY');
  });

  it('rolls back and rethrows when callback fails', async () => {
    const { pool, queries, releaseCalls } = createFakePool();

    await expect(
      withTenantTx(pool, { tenantId: 'ten_alpha', principalId: 'usr_alice' }, async () => {
        throw new Error('domain failure');
      }),
    ).rejects.toThrow('domain failure');

    expect(queries.map((q) => q.text)).toEqual([
      'BEGIN',
      expect.stringContaining("set_config('app.tenant_id', $1, true)"),
      'ROLLBACK',
    ]);
    expect(releaseCalls).toEqual([undefined]);
  });

  it('destroys connection via client.release(err) when ROLLBACK itself fails', async () => {
    const rollbackFailure = new Error('connection lost during rollback');
    const { pool, releaseCalls } = createFakePool({
      failOnQuery: (sql) => (sql === 'ROLLBACK' ? rollbackFailure : undefined),
    });

    await expect(
      withTenantTx(pool, { tenantId: 'ten_alpha', principalId: 'usr_alice' }, async () => {
        throw new Error('original failure');
      }),
    ).rejects.toThrow('original failure');

    expect(releaseCalls).toEqual([rollbackFailure]);
  });

  it('rejects empty or NUL-containing tenantId / principalId before touching the pool', async () => {
    const { pool, queries } = createFakePool();

    await expect(
      withTenantTx(pool, { tenantId: '   ', principalId: 'usr_1' }, async () => 'nope'),
    ).rejects.toThrow(TenantContextError);
    await expect(
      withTenantTx(pool, { tenantId: 'ten_1', principalId: 'usr\0bad' }, async () => 'nope'),
    ).rejects.toThrow(TenantContextError);
    expect(queries).toHaveLength(0);
  });
});
