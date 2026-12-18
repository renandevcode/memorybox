import Fastify, { type FastifyInstance } from 'fastify';
import type { LogLevel, SyncHubConfig } from './config.js';
import { createPgPool } from './db/pool.js';
import { assertNonPrivilegedRole } from './db/role-guard.js';
import type { PgPoolLike } from './db/types.js';

export interface SyncHubServerDeps {
  readonly pool: PgPoolLike;
  readonly roleName: string;
  readonly logLevel?: LogLevel;
  readonly now?: () => Date;
}

export interface RunningSyncHub {
  readonly server: FastifyInstance;
  readonly pool: PgPoolLike;
  readonly address: string;
  readonly roleName: string;
  close(): Promise<void>;
}

export function createSyncHubServer(deps: SyncHubServerDeps): FastifyInstance {
  const now = deps.now ?? (() => new Date());
  const server = Fastify({
    logger: deps.logLevel === 'silent' ? false : { level: deps.logLevel ?? 'info' },
  });

  server.get('/healthz', async (_request, reply) => {
    return reply.code(200).send({
      status: 'ok',
      service: 'memorybox-sync-hub',
      timestamp: now().toISOString(),
    });
  });

  server.get('/readyz', async (_request, reply) => {
    try {
      const result = await deps.pool.query<{ ok: number }>('SELECT 1 AS ok');
      if (result.rows[0]?.ok !== 1) {
        return reply.code(503).send({
          status: 'not_ready',
          database: 'error',
          timestamp: now().toISOString(),
        });
      }

      return reply.code(200).send({
        status: 'ready',
        database: 'ok',
        role: deps.roleName,
        timestamp: now().toISOString(),
      });
    } catch {
      return reply.code(503).send({
        status: 'not_ready',
        database: 'error',
        timestamp: now().toISOString(),
      });
    }
  });

  return server;
}

export async function startSyncHubServer(config: SyncHubConfig): Promise<RunningSyncHub> {
  const pool = createPgPool(config.appDatabaseUrl, {
    max: config.pgPoolMax,
    statementTimeoutMs: config.pgStatementTimeoutMs,
    connectTimeoutMs: config.pgConnectTimeoutMs,
    applicationName: 'memorybox-sync-hub',
  });

  let roleName: string;
  try {
    // Fail-fast security guard: never start with SUPERUSER or BYPASSRLS role
    const roleDetails = await assertNonPrivilegedRole(pool);
    roleName = roleDetails.roleName;
  } catch (error) {
    await pool.end();
    throw error;
  }

  const server = createSyncHubServer({
    pool,
    roleName,
    logLevel: config.logLevel,
  });

  try {
    const address = await server.listen({
      host: config.host,
      port: config.port,
    });

    let closed = false;
    return {
      server,
      pool,
      address,
      roleName,
      async close(): Promise<void> {
        if (closed) {
          return;
        }
        closed = true;
        try {
          await server.close();
        } finally {
          await pool.end();
        }
      },
    };
  } catch (error) {
    await server.close().catch(() => undefined);
    await pool.end();
    throw error;
  }
}
