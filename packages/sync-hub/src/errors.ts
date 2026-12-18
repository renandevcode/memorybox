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
