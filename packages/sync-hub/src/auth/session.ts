import { withTenantTx } from '../db/tenant-tx.js';
import type { PgPoolClientLike, PgPoolLike, PgQueryable } from '../db/types.js';
import { AccessDeniedError } from '../errors.js';
import {
  POLICY_ACTION_KIND,
  decide,
  type MembershipRole,
  type MembershipState,
  type PolicyAction,
} from '../policy/engine.js';
import type { SessionClaims } from './session-token.js';

/** Identity and authorization derived exclusively from a verified token + the database. */
export interface AuthorizedSession {
  readonly tenantId: string;
  readonly principalId: string;
  readonly deviceId: string;
  readonly role: MembershipRole;
  readonly aclVersion: number;
  readonly tokenAclVersion: number;
  readonly tokenExpiresAt: Date;
  readonly action: PolicyAction;
}

export interface AuthorizedTxContext {
  readonly client: PgPoolClientLike;
  readonly session: AuthorizedSession;
}

interface MembershipRow {
  role: string;
  revoked_at: Date | null;
  acl_version: string | number;
}

// The explicit `tenant_id = current_setting(...)` filter is redundant with RLS
// on purpose: defense in depth if a policy is ever dropped by mistake.
const LOAD_MEMBERSHIP_SQL = `
SELECT m.role, m.revoked_at, t.acl_version
FROM memberships m
JOIN tenants t ON t.id = m.tenant_id
WHERE m.principal_id = $1
  AND m.tenant_id = nullif(current_setting('app.tenant_id', true), '')
`;

function parseAclVersion(raw: string | number): number {
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error('tenants.acl_version is not a positive safe integer.');
  }
  return value;
}

/** Loads the membership of `principalId` in the tenant bound to the current transaction. */
export async function loadMembership(
  client: PgQueryable,
  principalId: string,
): Promise<MembershipState | null> {
  const result = await client.query<MembershipRow>(LOAD_MEMBERSHIP_SQL, [principalId]);
  const row = result.rows[0];
  if (row === undefined) {
    return null;
  }
  return {
    role: row.role,
    revokedAt: row.revoked_at,
    tenantAclVersion: parseAclVersion(row.acl_version),
  };
}

/**
 * Runs `fn` inside a tenant transaction (`SET LOCAL app.tenant_id`) only after the
 * Policy Engine allowed `action` for the token's principal. Any denial throws an
 * `AccessDeniedError` inside the transaction, which is rolled back before `fn` runs.
 * Read actions run in a READ ONLY transaction.
 */
export async function authorizeTenantAction<T>(
  pool: PgPoolLike,
  claims: SessionClaims,
  action: PolicyAction,
  fn: (ctx: AuthorizedTxContext) => Promise<T>,
): Promise<T> {
  const readOnly = POLICY_ACTION_KIND[action] === 'read';

  return withTenantTx(
    pool,
    { tenantId: claims.tid, principalId: claims.sub },
    async (client) => {
      const membership = await loadMembership(client, claims.sub);
      const decision = decide({ membership, tokenAclVersion: claims.acl_v, action });
      if (!decision.allowed) {
        throw new AccessDeniedError(decision.code, decision.reason);
      }
      if (membership === null) {
        // Unreachable: decide() denies a missing membership. Kept for type narrowing.
        throw new AccessDeniedError('NOT_A_MEMBER', 'Principal is not a member of the tenant.');
      }

      return fn({
        client,
        session: {
          tenantId: claims.tid,
          principalId: claims.sub,
          deviceId: claims.did,
          role: decision.role,
          aclVersion: membership.tenantAclVersion,
          tokenAclVersion: claims.acl_v,
          tokenExpiresAt: new Date(claims.exp * 1000),
          action,
        },
      });
    },
    { readOnly },
  );
}
