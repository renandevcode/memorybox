import { TeamSummaryQuerySchema, resolveSummaryWindow } from '@memorybox/core';
import type { FastifyInstance } from 'fastify';
import { SyncRequestError } from '../errors.js';
import { executeTeamSummary } from '../summary/service.js';

export interface SummaryRoutesOptions {
  readonly now: () => Date;
}

export function registerSummaryRoutes(
  server: FastifyInstance,
  options: SummaryRoutesOptions,
): void {
  server.get('/v1/summary', async (request, reply) => {
    // Authenticate bearer token & check tenant_id mismatch BEFORE validating query params
    server.tenantAuth.authenticate(request);

    const parsed = TeamSummaryQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new SyncRequestError(
        'INVALID_REQUEST',
        400,
        'Invalid summary query parameters (since is required; expected YYYY-MM-DD, ISO-8601 UTC, or relative window like 7d/14d).',
      );
    }

    const now = options.now();
    const windowCheck = resolveSummaryWindow({
      since: parsed.data.since,
      until: parsed.data.until,
      now,
    });
    if (!windowCheck.ok) {
      throw new SyncRequestError('INVALID_REQUEST', 400, windowCheck.error.message);
    }

    const response = await server.tenantAuth.run(request, 'READ', ({ client, session }) =>
      executeTeamSummary(client, session, parsed.data, now),
    );

    return reply.code(200).send(response);
  });
}
