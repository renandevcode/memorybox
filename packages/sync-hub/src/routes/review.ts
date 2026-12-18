import {
  TeamReviewApproveBodySchema,
  TeamReviewQueueQuerySchema,
  TeamReviewRejectBodySchema,
} from '@memorybox/core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { SyncRequestError } from '../errors.js';
import {
  executeApproveReviewItem,
  executeListReviewQueue,
  executeRejectReviewItem,
} from '../review/service.js';

export interface ReviewRoutesOptions {
  readonly now: () => Date;
}

const ReviewItemIdParamSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .max(200)
      .refine((value) => value.trim() === value && !value.includes('\0') && !/\s/.test(value), {
        message: 'Invalid memory item identifier.',
      }),
  })
  .strict();

export function registerReviewRoutes(server: FastifyInstance, options: ReviewRoutesOptions): void {
  server.get('/v1/review/queue', async (request, reply) => {
    // Authenticate bearer token & check tenant_id mismatch BEFORE validating query params
    server.tenantAuth.authenticate(request);

    const parsed = TeamReviewQueueQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new SyncRequestError('INVALID_REQUEST', 400, 'Invalid review queue query parameters.');
    }

    const response = await server.tenantAuth.run(request, 'READ', ({ client, session }) =>
      executeListReviewQueue(client, session, parsed.data, options.now()),
    );

    return reply.code(200).send(response);
  });

  server.post('/v1/review/items/:id/approve', async (request, reply) => {
    // Authenticate bearer token & check tenant_id mismatch BEFORE validating payload details
    server.tenantAuth.authenticate(request);

    const parsedParams = ReviewItemIdParamSchema.safeParse(request.params);
    if (!parsedParams.success) {
      throw new SyncRequestError('INVALID_REQUEST', 400, 'Invalid memory item id parameter.');
    }

    const parsedBody = TeamReviewApproveBodySchema.safeParse(request.body);
    if (!parsedBody.success) {
      throw new SyncRequestError(
        'INVALID_REQUEST',
        400,
        'Invalid review approve request body (expected_version and explicit resolution_strategy for resolve_conflict are required).',
      );
    }

    const body = parsedBody.data;
    const policyAction = body.resolve_conflict ? 'RESOLVE_CONTESTED' : 'APPROVE_ITEM';

    const result = await server.tenantAuth.run(request, policyAction, ({ client, session }) =>
      executeApproveReviewItem(client, session, parsedParams.data.id, body, options.now()),
    );

    return reply.code(result.statusCode).send(result.body);
  });

  server.post('/v1/review/items/:id/reject', async (request, reply) => {
    // Authenticate bearer token & check tenant_id mismatch BEFORE validating payload details
    server.tenantAuth.authenticate(request);

    const parsedParams = ReviewItemIdParamSchema.safeParse(request.params);
    if (!parsedParams.success) {
      throw new SyncRequestError('INVALID_REQUEST', 400, 'Invalid memory item id parameter.');
    }

    const parsedBody = TeamReviewRejectBodySchema.safeParse(request.body);
    if (!parsedBody.success) {
      throw new SyncRequestError(
        'INVALID_REQUEST',
        400,
        'Invalid review reject request body (expected_version is required).',
      );
    }

    const result = await server.tenantAuth.run(request, 'REJECT_ITEM', ({ client, session }) =>
      executeRejectReviewItem(
        client,
        session,
        parsedParams.data.id,
        parsedBody.data,
        options.now(),
      ),
    );

    return reply.code(result.statusCode).send(result.body);
  });
}
