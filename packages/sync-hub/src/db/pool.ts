import pg from 'pg';
import type { PgPoolClientLike, PgPoolLike, PgQueryResult } from './types.js';

export interface CreatePgPoolOptions {
  readonly max?: number;
  readonly statementTimeoutMs?: number;
  readonly connectTimeoutMs?: number;
  readonly applicationName?: string;
}

export function createPgPool(databaseUrl: string, options: CreatePgPoolOptions = {}): PgPoolLike {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: options.max ?? 10,
    statement_timeout: options.statementTimeoutMs ?? 10000,
    connectionTimeoutMillis: options.connectTimeoutMs ?? 5000,
    application_name: options.applicationName ?? 'memorybox-sync-hub',
  });

  // Prevent unhandled error events on idle clients from crashing without cleanup
  pool.on('error', () => {
    // Pool errors are surfaced on the next query/connect or health check.
  });

  return {
    async query<Row extends object = Record<string, unknown>>(
      text: string,
      values?: readonly unknown[],
    ): Promise<PgQueryResult<Row>> {
      const result =
        values !== undefined
          ? await pool.query<Row>(text, [...values])
          : await pool.query<Row>(text);
      return {
        rows: result.rows,
        rowCount: result.rowCount,
      };
    },
    async connect(): Promise<PgPoolClientLike> {
      const client = await pool.connect();
      return {
        async query<Row extends object = Record<string, unknown>>(
          text: string,
          values?: readonly unknown[],
        ): Promise<PgQueryResult<Row>> {
          const result =
            values !== undefined
              ? await client.query<Row>(text, [...values])
              : await client.query<Row>(text);
          return {
            rows: result.rows,
            rowCount: result.rowCount,
          };
        },
        release(err?: Error | boolean): void {
          client.release(err);
        },
      };
    },
    async end(): Promise<void> {
      await pool.end();
    },
  };
}
