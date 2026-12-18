import type { SecretFinding } from '@memorybox/core';

export type SyncHubErrorCode =
  | 'INVALID_CONFIG'
  | 'PRIVILEGED_DB_ROLE'
  | 'INVALID_TENANT_CONTEXT'
  | 'INVALID_MIGRATION_FILE'
  | 'MIGRATION_CHECKSUM_MISMATCH'
  | 'MIGRATION_FAILED';

export class SyncHubError extends Error {
  public readonly code: SyncHubErrorCode;

  public constructor(code: SyncHubErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

export class SyncHubConfigError extends SyncHubError {
  public readonly issues: readonly string[];

  public constructor(message: string, issues: readonly string[] = []) {
    super('INVALID_CONFIG', message);
    this.issues = issues;
  }
}

export interface PrivilegedRoleDetails {
  readonly roleName: string;
  readonly isSuperuser: boolean;
  readonly bypassesRls: boolean;
  readonly hasPrivilegedMembership: boolean;
}

export class PrivilegedRoleError extends SyncHubError {
  public readonly details: PrivilegedRoleDetails;

  public constructor(message: string, details: PrivilegedRoleDetails) {
    super('PRIVILEGED_DB_ROLE', message);
    this.details = details;
  }
}

export class TenantContextError extends SyncHubError {
  public constructor(message: string) {
    super('INVALID_TENANT_CONTEXT', message);
  }
}

/**
 * Codes returned to HTTP clients when authentication or authorization fails.
 * These are stable wire-level codes (DATA_AND_SYNC_SPEC.md §4).
 */
export type AccessDeniedCode =
  | 'TOKEN_MISSING'
  | 'TOKEN_INVALID'
  | 'TOKEN_EXPIRED'
  | 'TENANT_MISMATCH'
  | 'NOT_A_MEMBER'
  | 'LEASE_REVOKED'
  | 'UNAUTHORIZED_REVOKED'
  | 'POLICY_VERSION_STALE'
  | 'FORBIDDEN_ROLE';

export const ACCESS_DENIED_STATUS: Readonly<Record<AccessDeniedCode, 401 | 403>> = {
  TOKEN_MISSING: 401,
  TOKEN_INVALID: 401,
  TOKEN_EXPIRED: 401,
  POLICY_VERSION_STALE: 401,
  TENANT_MISMATCH: 403,
  NOT_A_MEMBER: 403,
  LEASE_REVOKED: 403,
  UNAUTHORIZED_REVOKED: 403,
  FORBIDDEN_ROLE: 403,
};

/**
 * Raised by session verification and the Policy Engine. Thrown inside
 * `withTenantTx`, it forces a ROLLBACK before any business logic runs.
 */
export class AccessDeniedError extends Error {
  public readonly code: AccessDeniedCode;
  public readonly statusCode: 401 | 403;

  public constructor(code: AccessDeniedCode, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.statusCode = ACCESS_DENIED_STATUS[code];
  }
}

export class MigrationError extends SyncHubError {
  public readonly version?: string;

  public constructor(
    code: 'INVALID_MIGRATION_FILE' | 'MIGRATION_CHECKSUM_MISMATCH' | 'MIGRATION_FAILED',
    message: string,
    options?: { version?: string; cause?: unknown },
  ) {
    super(code, message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.version = options?.version;
  }
}

export type SyncRequestErrorCode =
  | 'INVALID_REQUEST'
  | 'DEVICE_MISMATCH'
  | 'SECRET_DETECTED'
  | 'ENTITY_NOT_FOUND'
  | 'INVALID_REFERENCE'
  | 'VERSION_CONFLICT'
  | 'CONFLICT_RESOLUTION_REQUIRED'
  | 'INVALID_LIFECYCLE_TRANSITION'
  | 'RATE_LIMITED'
  | 'CORS_ORIGIN_FORBIDDEN';

export class SyncRequestError extends Error {
  public readonly code: SyncRequestErrorCode;
  public readonly statusCode: 400 | 403 | 404 | 409 | 422 | 429;
  public readonly findings?: readonly SecretFinding[];
  public readonly details?: Readonly<Record<string, unknown>>;
  public readonly retryAfterSeconds?: number;

  public constructor(
    code: SyncRequestErrorCode,
    statusCode: 400 | 403 | 404 | 409 | 422 | 429,
    message: string,
    options?: {
      readonly findings?: readonly SecretFinding[];
      readonly details?: Readonly<Record<string, unknown>>;
      readonly retryAfterSeconds?: number;
    },
  ) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.statusCode = statusCode;
    this.findings = options?.findings;
    this.details = options?.details;
    this.retryAfterSeconds = options?.retryAfterSeconds;
  }
}
