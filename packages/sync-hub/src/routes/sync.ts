import type { KeyObject } from 'node:crypto';
import { SyncPullQuerySchema, SyncPushEnvelopeSchema } from '@memorybox/core';
import type { FastifyInstance } from 'fastify';
import { SyncRequestError } from '../errors.js';
import type { SlidingWindowRateLimiter } from '../http/rate-limit.js';
import { executeSyncPull } from '../sync/pull.js';
import { executeSyncPush } from '../sync/push.js';

export interface SyncRoutesOptions {
  readonly leasePrivateKey: KeyObject;
  readonly notifyRateLimiter: SlidingWindowRateLimiter;
  readonly now: () => Date;
}

export function registerSyncRoutes(server: FastifyInstance, options: SyncRoutesOptions): void {
  server.post('/v1/sync/push', async (request, reply) => {
    // Authenticate bearer token & check tenant_id mismatch BEFORE validating payload details
    const claims = server.tenantAuth.authenticate(request);

    const parsed = SyncPushEnvelopeSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new SyncRequestError('INVALID_REQUEST', 400, 'Invalid sync push envelope.');
    }

    const envelope = parsed.data;
    if (envelope.device_id !== claims.did) {
      throw new SyncRequestError(
        'DEVICE_MISMATCH',
        403,
        'Envelope device_id does not match the authenticated session.',
      );
    }

    const now = options.now();
    if (envelope.operation_type === 'SEND_NOTIFY') {
      const rateKey = `${claims.tid}:${claims.sub}`;
      const rateDecision = options.notifyRateLimiter.consume(rateKey, now.getTime());
      if (!rateDecision.allowed) {
        throw new SyncRequestError(
          'RATE_LIMITED',
          429,
          'Notification rate limit exceeded; retry later.',
          {
            retryAfterSeconds: rateDecision.retryAfterSeconds,
            details: { retry_after_seconds: rateDecision.retryAfterSeconds },
          },
        );
      }
    }

    const result = await server.tenantAuth.run(
      request,
      envelope.operation_type,
      ({ client, session }) =>
        executeSyncPush(client, session, envelope, now, {
          leasePrivateKey: options.leasePrivateKey,
        }),
    );

    return reply.code(result.statusCode).send(result.body);
  });

  server.get('/v1/sync/pull', async (request, reply) => {
    // Authenticate bearer token & check tenant_id mismatch BEFORE validating query params
    server.tenantAuth.authenticate(request);

    const parsed = SyncPullQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new SyncRequestError('INVALID_REQUEST', 400, 'Invalid sync pull query parameters.');
    }

    const response = await server.tenantAuth.run(request, 'PULL', ({ client, session }) =>
      executeSyncPull(client, session, parsed.data, options.leasePrivateKey, options.now()),
    );

    return reply.code(200).send(response);
  });
}
