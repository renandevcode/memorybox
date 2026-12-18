import type { KeyObject } from 'node:crypto';
import { parseEd25519PrivateKey } from '@memorybox/core';
import Fastify, { type FastifyInstance } from 'fastify';
import type { LogLevel, SyncHubConfig } from './config.js';
import { createPgPool } from './db/pool.js';
import { assertNonPrivilegedRole } from './db/role-guard.js';
import type { PgPoolLike } from './db/types.js';
import { AccessDeniedError, SyncHubConfigError, SyncRequestError } from './errors.js';
import {
  DEFAULT_NOTIFY_RATE_LIMIT_MAX,
  DEFAULT_NOTIFY_RATE_LIMIT_WINDOW_MS,
  SlidingWindowRateLimiter,
  type RateLimitConfig,
} from './http/rate-limit.js';
import { registerTenantAuth } from './http/tenant-auth.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerCaptureRoutes } from './routes/capture.js';
import { registerNotificationRoutes } from './routes/notifications.js';
import { registerReviewRoutes } from './routes/review.js';
import { registerSummaryRoutes } from './routes/summary.js';
import { registerSyncRoutes } from './routes/sync.js';

export interface SyncHubServerDeps {
  readonly pool: PgPoolLike;
  readonly roleName: string;
  /** HMAC secret (>= 32 bytes) used to verify session tokens. */
  readonly sessionSecret: string | Buffer;
  /** Ed25519 private key (PEM, base64 PEM, or KeyObject) used to sign 7-day leases. */
  readonly leasePrivateKey: string | KeyObject;
  readonly logLevel?: LogLevel;
  readonly now?: () => Date;
  readonly captureRateLimit?: Partial<RateLimitConfig>;
  readonly notifyRateLimit?: Partial<RateLimitConfig>;
  readonly corsOrigins?: readonly string[];
}

export interface RunningSyncHub {
  readonly server: FastifyInstance;
  readonly pool: PgPoolLike;
  readonly address: string;
  readonly roleName: string;
  close(): Promise<void>;
}

export function createSyncHubServer(deps: SyncHubServerDeps): FastifyInstance {
  let leasePrivateKey: KeyObject;
  try {
    leasePrivateKey = parseEd25519PrivateKey(deps.leasePrivateKey);
  } catch {
    throw new SyncHubConfigError('Invalid Ed25519 lease signing private key.', [
      'SYNC_HUB_LEASE_PRIVATE_KEY: must be a valid Ed25519 private key',
    ]);
  }

  const now = deps.now ?? (() => new Date());
  const server = Fastify({
    logger: deps.logLevel === 'silent' ? false : { level: deps.logLevel ?? 'info' },
  });

  registerTenantAuth(server, { pool: deps.pool, sessionSecret: deps.sessionSecret, now });

  server.setErrorHandler((error, request, reply) => {
    if (error instanceof AccessDeniedError) {
      return reply.code(error.statusCode).send({ code: error.code, message: error.message });
    }
    if (error instanceof SyncRequestError) {
      if (error.retryAfterSeconds !== undefined) {
        reply.header('Retry-After', String(error.retryAfterSeconds));
      }
      return reply.code(error.statusCode).send({
        code: error.code,
        message: error.message,
        ...(error.findings !== undefined ? { findings: error.findings } : {}),
        ...(error.details !== undefined ? { details: error.details } : {}),
      });
    }
    const statusCode =
      typeof (error as { statusCode?: unknown }).statusCode === 'number'
        ? (error as { statusCode: number }).statusCode
        : 500;
    if (statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({ code: 'BAD_REQUEST', message: 'Invalid request.' });
    }
    // Never forward raw database errors (they may echo keys from other tenants).
    request.log.error({ err: error }, 'Unhandled Sync Hub error');
    return reply.code(500).send({ code: 'INTERNAL_ERROR', message: 'Internal server error.' });
  });

  const notifyRateLimiter = new SlidingWindowRateLimiter({
    maxRequests: deps.notifyRateLimit?.maxRequests ?? DEFAULT_NOTIFY_RATE_LIMIT_MAX,
    windowMs: deps.notifyRateLimit?.windowMs ?? DEFAULT_NOTIFY_RATE_LIMIT_WINDOW_MS,
  });

  registerAuthRoutes(server);
  registerSyncRoutes(server, { leasePrivateKey, notifyRateLimiter, now });
  registerReviewRoutes(server, { now });
  registerSummaryRoutes(server, { now });
  registerNotificationRoutes(server, { leasePrivateKey, notifyRateLimiter, now });
  registerCaptureRoutes(server, {
    now,
    rateLimit: deps.captureRateLimit,
    corsOrigins: deps.corsOrigins,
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
    sessionSecret: config.sessionSecret,
    leasePrivateKey: config.leasePrivateKey,
    logLevel: config.logLevel,
    captureRateLimit: {
      maxRequests: config.captureRateLimitMax,
      windowMs: config.captureRateLimitWindowMs,
    },
    notifyRateLimit: {
      maxRequests: config.notifyRateLimitMax,
      windowMs: config.notifyRateLimitWindowMs,
    },
    corsOrigins: config.corsOrigins,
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
