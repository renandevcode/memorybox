import type { FastifyInstance, FastifyRequest } from 'fastify';
import { authorizeTenantAction, type AuthorizedTxContext } from '../auth/session.js';
import {
  MAX_SESSION_TOKEN_LENGTH,
  toSessionSecretKey,
  verifySessionToken,
  type SessionClaims,
} from '../auth/session-token.js';
import type { PgPoolLike } from '../db/types.js';
import { AccessDeniedError } from '../errors.js';
import type { PolicyAction } from '../policy/engine.js';

export const TENANT_HEADER = 'x-tenant-id';

export interface TenantAuthOptions {
  readonly pool: PgPoolLike;
  readonly sessionSecret: string | Buffer;
  readonly now?: () => Date;
}

/**
 * Reusable guard for tenant-scoped routes (Tarefas 3.3 / 3.5):
 *   bearer token → signature/expiry → tenant hint check → withTenantTx → Policy Engine → handler.
 */
export interface TenantAuth {
  /** Verifies the bearer token and rejects any tenant hint that differs from it. No DB access. */
  authenticate(request: FastifyRequest): SessionClaims;
  /** Authenticates, opens the tenant transaction, enforces `action` and runs `fn`. */
  run<T>(
    request: FastifyRequest,
    action: PolicyAction,
    fn: (ctx: AuthorizedTxContext) => Promise<T>,
  ): Promise<T>;
}

declare module 'fastify' {
  interface FastifyInstance {
    tenantAuth: TenantAuth;
  }
}

const BEARER_PATTERN = /^Bearer ([^\s]+)$/i;

function extractBearerToken(request: FastifyRequest): string {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || header.length === 0) {
    throw new AccessDeniedError('TOKEN_MISSING', 'Missing bearer token.');
  }
  if (header.length > MAX_SESSION_TOKEN_LENGTH + 'Bearer '.length) {
    throw new AccessDeniedError('TOKEN_INVALID', 'Invalid bearer token.');
  }
  const match = BEARER_PATTERN.exec(header);
  const token = match?.[1];
  if (token === undefined) {
    throw new AccessDeniedError('TOKEN_INVALID', 'Invalid bearer token.');
  }
  return token;
}

function readTenantHint(source: unknown): unknown {
  if (source !== null && typeof source === 'object' && 'tenant_id' in source) {
    return (source as { tenant_id: unknown }).tenant_id;
  }
  return undefined;
}

/**
 * The tenant comes only from the verified token. A client may restate it (header,
 * query or body) but never change it: any different or malformed hint is rejected.
 */
function assertNoTenantOverride(request: FastifyRequest, tokenTenantId: string): void {
  const hints: unknown[] = [
    request.headers[TENANT_HEADER],
    readTenantHint(request.query),
    readTenantHint(request.body),
  ];
  for (const hint of hints) {
    if (hint !== undefined && hint !== tokenTenantId) {
      throw new AccessDeniedError(
        'TENANT_MISMATCH',
        'Request tenant does not match the authenticated session.',
      );
    }
  }
}

export function createTenantAuth(options: TenantAuthOptions): TenantAuth {
  const key = toSessionSecretKey(options.sessionSecret);
  const now = options.now ?? (() => new Date());

  const authenticate = (request: FastifyRequest): SessionClaims => {
    const verified = verifySessionToken(extractBearerToken(request), key, now());
    if (!verified.ok) {
      throw new AccessDeniedError(
        verified.code,
        verified.code === 'TOKEN_EXPIRED' ? 'Session token expired.' : 'Invalid bearer token.',
      );
    }
    assertNoTenantOverride(request, verified.claims.tid);
    return verified.claims;
  };

  return {
    authenticate,
    async run(request, action, fn) {
      const claims = authenticate(request);
      return authorizeTenantAction(options.pool, claims, action, fn);
    },
  };
}

export function registerTenantAuth(server: FastifyInstance, options: TenantAuthOptions): void {
  server.decorate('tenantAuth', createTenantAuth(options));
}
