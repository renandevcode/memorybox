import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AccessDeniedError,
  authorizeTenantAction,
  createSyncHubServer,
  signSessionToken,
  verifySessionToken,
  type PolicyAction,
  type SessionClaims,
} from '../../src/index.js';
import { TEST_LEASE_PRIVATE_KEY_PEM } from '../support/lease-key.js';
import { TEST_SESSION_SECRET } from '../support/session-secret.js';
import {
  RUN_ID,
  dropTenants,
  insertItem,
  openRlsHarness,
  seedTenant,
  type FixtureRole,
  type RlsHarness,
  type TenantFixture,
} from './support.js';

let h: RlsHarness;
let server: FastifyInstance;
let tenantA: TenantFixture;
let tenantB: TenantFixture;
/** acl_version = 2, revoked principal holds role owner. */
let tenantStale: TenantFixture;
/** Used to revoke a member live, mid-session. */
let tenantLive: TenantFixture;

beforeAll(async () => {
  h = await openRlsHarness();
  tenantA = await seedTenant(h.fixturePool, 'pa');
  tenantB = await seedTenant(h.fixturePool, 'pb');
  tenantStale = await seedTenant(h.fixturePool, 'ps', { aclVersion: 2, revokedRole: 'owner' });
  tenantLive = await seedTenant(h.fixturePool, 'pl');
  server = createSyncHubServer({
    pool: h.appPool,
    roleName: 'memorybox_app',
    sessionSecret: TEST_SESSION_SECRET,
    leasePrivateKey: TEST_LEASE_PRIVATE_KEY_PEM,
    logLevel: 'silent',
  });
});

afterAll(async () => {
  await server?.close();
  if (h !== undefined) {
    await dropTenants(
      h.fixturePool,
      [tenantA, tenantB, tenantStale, tenantLive]
        .filter((t): t is TenantFixture => t !== undefined)
        .map((t) => t.tenantId),
    );
    await h.close();
  }
});

interface TokenOptions {
  readonly tenantId?: string;
  readonly aclVersion?: number;
  readonly secret?: string;
  readonly now?: Date;
}

function tokenFor(fixture: TenantFixture, role: FixtureRole, options: TokenOptions = {}): string {
  return signSessionToken(
    {
      sub: fixture.principals[role],
      tid: options.tenantId ?? fixture.tenantId,
      did: `dev_${role}`,
      acl_v: options.aclVersion ?? fixture.aclVersion,
    },
    options.secret ?? TEST_SESSION_SECRET,
    options.now !== undefined ? { now: options.now } : {},
  );
}

function claimsFor(fixture: TenantFixture, role: FixtureRole): SessionClaims {
  const verified = verifySessionToken(tokenFor(fixture, role), TEST_SESSION_SECRET);
  if (!verified.ok) throw new Error('fixture token must verify');
  return verified.claims;
}

const me = (token: string, headers: Record<string, string> = {}) =>
  server.inject({
    method: 'GET',
    url: '/v1/auth/me',
    headers: { authorization: `Bearer ${token}`, ...headers },
  });

const authorize = (token: string, action: PolicyAction) =>
  server.inject({
    method: 'POST',
    url: '/v1/auth/authorize',
    headers: { authorization: `Bearer ${token}` },
    payload: { action },
  });

describe('Policy Engine over HTTP against PostgreSQL 16 (memorybox_app)', () => {
  it('GET /v1/auth/me resolves role and acl_version from the database for every active role', async () => {
    for (const role of ['owner', 'admin', 'member', 'viewer'] as const) {
      const res = await me(tokenFor(tenantA, role));
      expect(res.statusCode, role).toBe(200);
      expect(res.json()).toMatchObject({
        tenant_id: tenantA.tenantId,
        principal_id: tenantA.principals[role],
        device_id: `dev_${role}`,
        role,
        acl_version: 1,
      });
    }
  });

  it('enforces the RBAC matrix end to end', async () => {
    const expected: Record<'owner' | 'admin' | 'member' | 'viewer', Record<string, number>> = {
      owner: {
        READ: 200,
        PULL: 200,
        PROPOSE_ITEM: 200,
        ACK_NOTIFY: 200,
        APPROVE_ITEM: 200,
        REVOKE_MEMBER: 200,
      },
      admin: {
        READ: 200,
        PULL: 200,
        PROPOSE_ITEM: 200,
        ACK_NOTIFY: 200,
        APPROVE_ITEM: 200,
        REVOKE_MEMBER: 200,
      },
      member: {
        READ: 200,
        PULL: 200,
        PROPOSE_ITEM: 200,
        ACK_NOTIFY: 200,
        APPROVE_ITEM: 403,
        REVOKE_MEMBER: 403,
      },
      viewer: {
        READ: 200,
        PULL: 200,
        PROPOSE_ITEM: 403,
        ACK_NOTIFY: 403,
        APPROVE_ITEM: 403,
        REVOKE_MEMBER: 403,
      },
    };
    for (const [role, actions] of Object.entries(expected) as Array<
      [keyof typeof expected, Record<string, number>]
    >) {
      for (const [action, status] of Object.entries(actions)) {
        const res = await authorize(tokenFor(tenantA, role), action as PolicyAction);
        expect(res.statusCode, `${role} ${action}`).toBe(status);
        if (status === 403) {
          expect(res.json(), `${role} ${action}`).toMatchObject({ code: 'FORBIDDEN_ROLE' });
        }
      }
    }
  });

  it('blocks a revoked member: 403 LEASE_REVOKED on reads, 403 UNAUTHORIZED_REVOKED on writes and governance', async () => {
    const token = tokenFor(tenantA, 'revoked');
    const read = await me(token);
    expect(read.statusCode).toBe(403);
    expect(read.json()).toMatchObject({ code: 'LEASE_REVOKED' });

    for (const action of ['PULL'] as const) {
      const res = await authorize(token, action);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'LEASE_REVOKED' });
    }
    for (const action of [
      'PROPOSE_ITEM',
      'SEND_NOTIFY',
      'APPROVE_ITEM',
      'REVOKE_MEMBER',
    ] as const) {
      const res = await authorize(token, action);
      expect(res.statusCode, action).toBe(403);
      expect(res.json(), action).toMatchObject({ code: 'UNAUTHORIZED_REVOKED' });
    }
  });

  it('checks revocation before acl_version: a revoked owner with a stale token still gets the revocation code', async () => {
    const revokedStale = tokenFor(tenantStale, 'revoked', { aclVersion: 1 });
    expect((await me(revokedStale)).json()).toMatchObject({ code: 'LEASE_REVOKED' });
    expect((await authorize(revokedStale, 'PROPOSE_ITEM')).json()).toMatchObject({
      code: 'UNAUTHORIZED_REVOKED',
    });

    const activeStale = await me(tokenFor(tenantStale, 'owner', { aclVersion: 1 }));
    expect(activeStale.statusCode).toBe(401);
    expect(activeStale.json()).toMatchObject({ code: 'POLICY_VERSION_STALE' });

    const activeFresh = await me(tokenFor(tenantStale, 'owner', { aclVersion: 2 }));
    expect(activeFresh.statusCode).toBe(200);
    expect(activeFresh.json()).toMatchObject({ acl_version: 2, role: 'owner' });
  });

  it('revocation takes effect on the very next request, even with a still-valid token', async () => {
    const token = tokenFor(tenantLive, 'member');
    expect((await authorize(token, 'PROPOSE_ITEM')).statusCode).toBe(200);

    await h.fixturePool.query(
      'UPDATE memberships SET revoked_at = now() WHERE tenant_id = $1 AND principal_id = $2',
      [tenantLive.tenantId, tenantLive.principals.member],
    );
    await h.fixturePool.query('UPDATE tenants SET acl_version = acl_version + 1 WHERE id = $1', [
      tenantLive.tenantId,
    ]);

    const write = await authorize(token, 'PROPOSE_ITEM');
    expect(write.statusCode).toBe(403);
    expect(write.json()).toMatchObject({ code: 'UNAUTHORIZED_REVOKED' });
    const read = await me(token);
    expect(read.statusCode).toBe(403);
    expect(read.json()).toMatchObject({ code: 'LEASE_REVOKED' });

    // Other members of the tenant hold tokens with the old acl_version: they must re-auth.
    const peer = await me(tokenFor(tenantLive, 'owner'));
    expect(peer.statusCode).toBe(401);
    expect(peer.json()).toMatchObject({ code: 'POLICY_VERSION_STALE' });
  });

  it('rejects forged, tampered and expired tokens with 401', async () => {
    const forged = await me(
      tokenFor(tenantB, 'owner', { secret: 'attacker-guessed-secret-0123456789abcdef' }),
    );
    expect(forged.statusCode).toBe(401);
    expect(forged.json()).toMatchObject({ code: 'TOKEN_INVALID' });

    const valid = tokenFor(tenantA, 'owner');
    const [header, payload, signature] = valid.split('.') as [string, string, string];
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    const swapped = Buffer.from(JSON.stringify({ ...claims, tid: tenantB.tenantId })).toString(
      'base64url',
    );
    const tampered = await me(`${header}.${swapped}.${signature}`);
    expect(tampered.statusCode).toBe(401);
    expect(tampered.json()).toMatchObject({ code: 'TOKEN_INVALID' });

    const expired = await me(
      tokenFor(tenantA, 'owner', { now: new Date(Date.now() - 16 * 60 * 1000) }),
    );
    expect(expired.statusCode).toBe(401);
    expect(expired.json()).toMatchObject({ code: 'TOKEN_EXPIRED' });
  });

  it('a validly signed token naming another tenant gets 403 NOT_A_MEMBER (RLS hides the membership)', async () => {
    const res = await me(tokenFor(tenantA, 'owner', { tenantId: tenantB.tenantId }));
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'NOT_A_MEMBER' });
  });

  it('a client cannot force another tenant via header, query or body', async () => {
    const token = tokenFor(tenantA, 'owner');
    const header = await me(token, { 'x-tenant-id': tenantB.tenantId });
    const query = await server.inject({
      method: 'GET',
      url: `/v1/auth/me?tenant_id=${tenantB.tenantId}`,
      headers: { authorization: `Bearer ${token}` },
    });
    const body = await server.inject({
      method: 'POST',
      url: '/v1/auth/authorize',
      headers: { authorization: `Bearer ${token}` },
      payload: { action: 'READ', tenant_id: tenantB.tenantId },
    });
    for (const res of [header, query, body]) {
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'TENANT_MISMATCH' });
    }
  });
});

describe('Policy Engine at the database layer (authorizeTenantAction)', () => {
  const countItem = async (fixture: TenantFixture, itemId: string): Promise<number> => {
    const res = await h.fixturePool.query(
      'SELECT 1 FROM memory_items WHERE id = $1 AND tenant_id = $2',
      [itemId, fixture.tenantId],
    );
    return res.rowCount ?? 0;
  };

  it('a viewer cannot write: the handler never runs and nothing is stored', async () => {
    const itemId = `itm_viewer_${RUN_ID}`;
    const handler = vi.fn(async ({ client }: { client: Parameters<typeof insertItem>[0] }) =>
      insertItem(client, {
        id: itemId,
        tenantId: tenantA.tenantId,
        projectId: tenantA.projectId,
        scope: 'project',
        lifecycle: 'proposed',
        title: 'viewer write',
        origin: 'agent',
      }),
    );
    await expect(
      authorizeTenantAction(h.appPool, claimsFor(tenantA, 'viewer'), 'PROPOSE_ITEM', handler),
    ).rejects.toMatchObject({ code: 'FORBIDDEN_ROLE', statusCode: 403 });
    expect(handler).not.toHaveBeenCalled();
    expect(await countItem(tenantA, itemId)).toBe(0);
  });

  it('a revoked member cannot write or revoke others (UNAUTHORIZED_REVOKED)', async () => {
    const handler = vi.fn(async () => undefined);
    for (const action of ['PROPOSE_ITEM', 'REVOKE_MEMBER'] as const) {
      await expect(
        authorizeTenantAction(h.appPool, claimsFor(tenantA, 'revoked'), action, handler),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED_REVOKED' });
    }
    expect(handler).not.toHaveBeenCalled();
  });

  it('a member proposes (allowed) but cannot approve or revoke; an admin can approve', async () => {
    const itemId = `itm_member_${RUN_ID}`;
    await authorizeTenantAction(
      h.appPool,
      claimsFor(tenantA, 'member'),
      'PROPOSE_ITEM',
      ({ client, session }) =>
        insertItem(client, {
          id: itemId,
          tenantId: session.tenantId,
          projectId: tenantA.projectId,
          scope: 'project',
          lifecycle: 'proposed',
          title: 'member proposal',
          origin: 'agent',
        }),
    );
    expect(await countItem(tenantA, itemId)).toBe(1);

    const approve = (role: FixtureRole, action: PolicyAction) =>
      authorizeTenantAction(
        h.appPool,
        claimsFor(tenantA, role),
        action,
        async ({ client, session }) => {
          const res = await client.query(
            `UPDATE memory_items SET lifecycle = 'active', approved_by = $2, approved_at = now()
           WHERE id = $1 AND lifecycle = 'proposed'`,
            [itemId, session.principalId],
          );
          return res.rowCount;
        },
      );

    await expect(approve('member', 'APPROVE_ITEM')).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(approve('member', 'REVOKE_MEMBER')).rejects.toMatchObject({
      code: 'FORBIDDEN_ROLE',
    });
    await expect(approve('viewer', 'RESOLVE_CONTESTED')).rejects.toMatchObject({
      code: 'FORBIDDEN_ROLE',
    });
    const still = await h.fixturePool.query<{ lifecycle: string }>(
      'SELECT lifecycle FROM memory_items WHERE id = $1',
      [itemId],
    );
    expect(still.rows[0]?.lifecycle).toBe('proposed');

    expect(await approve('admin', 'APPROVE_ITEM')).toBe(1);

    // Tenant B's owner cannot see the approved item at all.
    const seenByB = await authorizeTenantAction(
      h.appPool,
      claimsFor(tenantB, 'owner'),
      'READ',
      async ({ client }) =>
        (await client.query('SELECT 1 FROM memory_items WHERE id = $1', [itemId])).rowCount,
    );
    expect(seenByB).toBe(0);
  });

  it('read actions run in a READ ONLY transaction (writes fail with 25006)', async () => {
    await expect(
      authorizeTenantAction(h.appPool, claimsFor(tenantA, 'owner'), 'PULL', ({ client }) =>
        insertItem(client, {
          id: `itm_ro_${RUN_ID}`,
          tenantId: tenantA.tenantId,
          projectId: null,
          scope: 'org',
          lifecycle: 'proposed',
          title: 'read-only',
        }),
      ),
    ).rejects.toMatchObject({ code: '25006' });
  });
});
