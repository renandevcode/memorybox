import type { AccessDeniedCode } from '../errors.js';

export const MEMBERSHIP_ROLES = ['owner', 'admin', 'member', 'viewer'] as const;
export type MembershipRole = (typeof MEMBERSHIP_ROLES)[number];

export const POLICY_ACTIONS = [
  // Read / Pull
  'READ',
  'PULL',
  // Write / Push (DATA_AND_SYNC_SPEC.md §4.1 operation_type)
  'PROPOSE_ITEM',
  'SUPERSEDE_ITEM',
  'SEND_NOTIFY',
  'ACK_NOTIFY',
  // Governance
  'APPROVE_ITEM',
  'REJECT_ITEM',
  'RESOLVE_CONTESTED',
  'REVOKE_MEMBER',
] as const;
export type PolicyAction = (typeof POLICY_ACTIONS)[number];

export type PolicyActionKind = 'read' | 'write' | 'governance';

export const POLICY_ACTION_KIND: Readonly<Record<PolicyAction, PolicyActionKind>> = {
  READ: 'read',
  PULL: 'read',
  PROPOSE_ITEM: 'write',
  SUPERSEDE_ITEM: 'write',
  SEND_NOTIFY: 'write',
  ACK_NOTIFY: 'write',
  APPROVE_ITEM: 'governance',
  REJECT_ITEM: 'governance',
  RESOLVE_CONTESTED: 'governance',
  REVOKE_MEMBER: 'governance',
};

const ALLOWED_ROLES: Readonly<Record<PolicyActionKind, ReadonlySet<MembershipRole>>> = {
  read: new Set<MembershipRole>(['owner', 'admin', 'member', 'viewer']),
  write: new Set<MembershipRole>(['owner', 'admin', 'member']),
  governance: new Set<MembershipRole>(['owner', 'admin']),
};

/** Membership state as stored in Postgres (`memberships` JOIN `tenants`). */
export interface MembershipState {
  /** Raw role from the database; unknown values are denied. */
  readonly role: string;
  readonly revokedAt: Date | null;
  readonly tenantAclVersion: number;
}

export interface PolicyInput {
  /** `null` when the principal has no membership row in the session tenant. */
  readonly membership: MembershipState | null;
  /** `acl_v` claim of the verified session token. */
  readonly tokenAclVersion: number;
  readonly action: PolicyAction;
}

export type PolicyDecision =
  | { readonly allowed: true; readonly role: MembershipRole; readonly kind: PolicyActionKind }
  | {
      readonly allowed: false;
      readonly code: Extract<
        AccessDeniedCode,
        | 'NOT_A_MEMBER'
        | 'LEASE_REVOKED'
        | 'UNAUTHORIZED_REVOKED'
        | 'POLICY_VERSION_STALE'
        | 'FORBIDDEN_ROLE'
      >;
      readonly reason: string;
    };

export function isMembershipRole(value: string): value is MembershipRole {
  return (MEMBERSHIP_ROLES as readonly string[]).includes(value);
}

export function isPolicyAction(value: string): value is PolicyAction {
  return (POLICY_ACTIONS as readonly string[]).includes(value);
}

/**
 * Deterministic RBAC decision. Precedence (first match wins):
 *   1. no membership            → NOT_A_MEMBER
 *   2. revoked membership       → LEASE_REVOKED (read) / UNAUTHORIZED_REVOKED (write, governance)
 *   3. token acl_v < acl_version → POLICY_VERSION_STALE
 *   4. role not allowed         → FORBIDDEN_ROLE
 * Revocation is checked before acl_version so a revoked member always gets the
 * revocation code, even when the revocation itself bumped `acl_version`.
 */
export function decide(input: PolicyInput): PolicyDecision {
  const kind = POLICY_ACTION_KIND[input.action];
  const { membership } = input;

  if (membership === null) {
    return {
      allowed: false,
      code: 'NOT_A_MEMBER',
      reason: 'Principal is not a member of the session tenant.',
    };
  }

  if (membership.revokedAt !== null) {
    return {
      allowed: false,
      code: kind === 'read' ? 'LEASE_REVOKED' : 'UNAUTHORIZED_REVOKED',
      reason: 'Membership has been revoked.',
    };
  }

  if (input.tokenAclVersion < membership.tenantAclVersion) {
    return {
      allowed: false,
      code: 'POLICY_VERSION_STALE',
      reason: 'Session was issued under an older ACL version; re-authenticate.',
    };
  }

  if (!isMembershipRole(membership.role) || !ALLOWED_ROLES[kind].has(membership.role)) {
    return {
      allowed: false,
      code: 'FORBIDDEN_ROLE',
      reason: `Role is not allowed to perform ${input.action}.`,
    };
  }

  return { allowed: true, role: membership.role, kind };
}
