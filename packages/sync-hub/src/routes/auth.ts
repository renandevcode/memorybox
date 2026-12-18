import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AuthorizedSession } from '../auth/session.js';
import { POLICY_ACTIONS } from '../policy/engine.js';

const AuthorizeBodySchema = z
  .object({
    action: z.enum(POLICY_ACTIONS),
    tenant_id: z.string().optional(),
  })
  .strict();

function serializeSession(session: AuthorizedSession): Record<string, unknown> {
  return {
    tenant_id: session.tenantId,
    principal_id: session.principalId,
    device_id: session.deviceId,
    role: session.role,
    acl_version: session.aclVersion,
    token_expires_at: session.tokenExpiresAt.toISOString(),
  };
}

export function registerAuthRoutes(server: FastifyInstance): void {
  /** Session check: who am I, in which tenant, with which role. */
  server.get('/v1/auth/me', async (request, reply) => {
    const session = await server.tenantAuth.run(request, 'READ', async (ctx) => ctx.session);
    return reply.code(200).send(serializeSession(session));
  });

  /** Dry-run authorization of one action for the current session (no side effects). */
  server.post('/v1/auth/authorize', async (request, reply) => {
    const parsed = AuthorizeBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ code: 'INVALID_REQUEST', message: 'Body must be { "action": <PolicyAction> }.' });
    }
    const session = await server.tenantAuth.run(
      request,
      parsed.data.action,
      async (ctx) => ctx.session,
    );
    return reply
      .code(200)
      .send({ allowed: true, action: session.action, ...serializeSession(session) });
  });
}
