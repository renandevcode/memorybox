import { describe, expect, it } from 'vitest';
import {
  POLICY_ACTIONS,
  POLICY_ACTION_KIND,
  decide,
  type MembershipRole,
  type PolicyAction,
} from '../src/index.js';

const ACTIVE = (role: string, tenantAclVersion = 1) => ({
  role,
  revokedAt: null,
  tenantAclVersion,
});

const EXPECTED_ALLOWED: Record<MembershipRole, ReadonlySet<'read' | 'write' | 'governance'>> = {
  owner: new Set(['read', 'write', 'governance']),
  admin: new Set(['read', 'write', 'governance']),
  member: new Set(['read', 'write']),
  viewer: new Set(['read']),
};

describe('Policy Engine (RBAC matrix)', () => {
  for (const role of Object.keys(EXPECTED_ALLOWED) as MembershipRole[]) {
    for (const action of POLICY_ACTIONS) {
      const kind = POLICY_ACTION_KIND[action];
      const allowed = EXPECTED_ALLOWED[role].has(kind);
      it(`${role} ${allowed ? 'may' : 'may NOT'} ${action}`, () => {
        const decision = decide({ membership: ACTIVE(role), tokenAclVersion: 1, action });
        if (allowed) {
          expect(decision).toEqual({ allowed: true, role, kind });
        } else {
          expect(decision).toMatchObject({ allowed: false, code: 'FORBIDDEN_ROLE' });
        }
      });
    }
  }

  it('classifies push operations as writes and approvals/revocation as governance', () => {
    const writes: PolicyAction[] = ['PROPOSE_ITEM', 'SUPERSEDE_ITEM', 'SEND_NOTIFY', 'ACK_NOTIFY'];
    const governance: PolicyAction[] = [
      'APPROVE_ITEM',
      'REJECT_ITEM',
      'RESOLVE_CONTESTED',
      'REVOKE_MEMBER',
    ];
    expect(writes.map((a) => POLICY_ACTION_KIND[a])).toEqual(writes.map(() => 'write'));
    expect(governance.map((a) => POLICY_ACTION_KIND[a])).toEqual(
      governance.map(() => 'governance'),
    );
  });

  it('denies a missing membership with NOT_A_MEMBER', () => {
    expect(decide({ membership: null, tokenAclVersion: 1, action: 'READ' })).toMatchObject({
      allowed: false,
      code: 'NOT_A_MEMBER',
    });
  });

  it('denies a revoked owner: LEASE_REVOKED on reads, UNAUTHORIZED_REVOKED on writes/governance', () => {
    const revoked = { role: 'owner', revokedAt: new Date(), tenantAclVersion: 1 };
    for (const action of POLICY_ACTIONS) {
      const expected =
        POLICY_ACTION_KIND[action] === 'read' ? 'LEASE_REVOKED' : 'UNAUTHORIZED_REVOKED';
      expect(decide({ membership: revoked, tokenAclVersion: 1, action })).toMatchObject({
        allowed: false,
        code: expected,
      });
    }
  });

  it('checks revocation BEFORE acl_version (revocation that bumped acl_version still reports revocation)', () => {
    const revoked = { role: 'member', revokedAt: new Date(), tenantAclVersion: 5 };
    expect(decide({ membership: revoked, tokenAclVersion: 4, action: 'PULL' })).toMatchObject({
      code: 'LEASE_REVOKED',
    });
    expect(
      decide({ membership: revoked, tokenAclVersion: 4, action: 'PROPOSE_ITEM' }),
    ).toMatchObject({ code: 'UNAUTHORIZED_REVOKED' });
  });

  it('returns POLICY_VERSION_STALE when token acl_v < tenant acl_version, before the role check', () => {
    expect(
      decide({ membership: ACTIVE('owner', 2), tokenAclVersion: 1, action: 'READ' }),
    ).toMatchObject({ allowed: false, code: 'POLICY_VERSION_STALE' });
    expect(
      decide({ membership: ACTIVE('viewer', 2), tokenAclVersion: 1, action: 'APPROVE_ITEM' }),
    ).toMatchObject({ code: 'POLICY_VERSION_STALE' });
    expect(
      decide({ membership: ACTIVE('owner', 2), tokenAclVersion: 2, action: 'READ' }),
    ).toMatchObject({ allowed: true });
  });

  it('denies unknown roles stored in the database (fail-closed)', () => {
    expect(
      decide({ membership: ACTIVE('superadmin'), tokenAclVersion: 1, action: 'READ' }),
    ).toMatchObject({ allowed: false, code: 'FORBIDDEN_ROLE' });
  });
});
