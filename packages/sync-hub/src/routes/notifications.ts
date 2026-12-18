import type { KeyObject } from 'node:crypto';
import {
  AckNotificationBodySchema,
  ListNotificationsQuerySchema,
  SendNotificationBodySchema,
  UlidSchema,
} from '@memorybox/core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { SyncRequestError } from '../errors.js';
import type { SlidingWindowRateLimiter } from '../http/rate-limit.js';
import {
  executeAckNotification,
  executeListNotifications,
  executeSendNotification,
} from '../notifications/service.js';

export interface NotificationRoutesOptions {
  readonly leasePrivateKey: KeyObject;
  readonly notifyRateLimiter: SlidingWindowRateLimiter;
  readonly now: () => Date;
}

const NotificationIdParamSchema = z
  .object({
    id: UlidSchema,
  })
  .strict();

export function registerNotificationRoutes(
  server: FastifyInstance,
  options: NotificationRoutesOptions,
): void {
  server.get('/v1/notifications', async (request, reply) => {
    // Authenticate bearer token & check tenant_id mismatch BEFORE validating query params
    server.tenantAuth.authenticate(request);

    const parsed = ListNotificationsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new SyncRequestError(
        'INVALID_REQUEST',
        400,
        'Invalid notifications list query parameters.',
      );
    }

    const response = await server.tenantAuth.run(request, 'READ', ({ client, session }) =>
      executeListNotifications(client, session, parsed.data, options.now()),
    );

    return reply.code(200).send(response);
  });

  server.post('/v1/notifications', async (request, reply) => {
    // 1. Authenticate bearer token & check tenant_id mismatch BEFORE consuming rate limit or parsing payload.
    const claims = server.tenantAuth.authenticate(request);

    // 2. Enforce shared per-(tenant, principal) SEND_NOTIFY rate limit (no device_id rotation bypass).
    const now = options.now();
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

    // 3. Strictly validate body (rejects spoofed from_principal_id, NUL/bidi, > 280 chars).
    const parsed = SendNotificationBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new SyncRequestError(
        'INVALID_REQUEST',
        400,
        'Invalid notification payload (summary must be sanitized <= 280 chars and from_principal_id cannot be supplied).',
      );
    }

    // 4. Delegate to Policy Engine (`SEND_NOTIFY`) + RLS + executeSyncPush (secret scan + Ed25519 sign).
    const result = await server.tenantAuth.run(request, 'SEND_NOTIFY', ({ client, session }) =>
      executeSendNotification(client, session, parsed.data, options.leasePrivateKey, now),
    );

    return reply.code(result.statusCode).send(result.body);
  });

  server.post('/v1/notifications/:id/ack', async (request, reply) => {
    server.tenantAuth.authenticate(request);

    const parsedParams = NotificationIdParamSchema.safeParse(request.params);
    if (!parsedParams.success) {
      throw new SyncRequestError('INVALID_REQUEST', 400, 'Invalid notification id parameter.');
    }

    const parsedBody = AckNotificationBodySchema.safeParse(request.body ?? {});
    if (!parsedBody.success) {
      throw new SyncRequestError('INVALID_REQUEST', 400, 'Invalid notification ack body.');
    }

    const result = await server.tenantAuth.run(request, 'ACK_NOTIFY', ({ client, session }) =>
      executeAckNotification(client, session, parsedParams.data.id, parsedBody.data, options.now()),
    );

    return reply.code(result.statusCode).send(result.body);
  });
}
