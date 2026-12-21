import type { DaemonErrorPayload } from '@memorybox/core';

export type DaemonErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'SCOPE_VIOLATION'
  | 'IDENTITY_MISMATCH'
  | 'INVALID_REQUEST'
  | 'VALIDATION_ERROR'
  | 'UNSUPPORTED_SCHEMA_VERSION'
  | 'NOT_FOUND'
  | 'INVALID_LIFECYCLE_TRANSITION'
  | 'CONFLICT_RESOLUTION_REQUIRED'
  | 'SECRET_DETECTED'
  | 'SESSION_TAINTED'
  | 'LEASE_BLOCKED'
  | 'SYNC_CONFIG_ERROR'
  | 'SYNC_NETWORK_ERROR'
  | 'SYNC_REVOKED'
  | 'SYNC_PROTOCOL_ERROR'
  | 'SOCKET_PATH_INVALID'
  | 'DAEMON_ALREADY_RUNNING'
  | 'TOKEN_STORE_ERROR'
  | 'STORAGE_ERROR'
  | 'INTERNAL_ERROR';

export interface DaemonErrorOptions {
  readonly cause?: unknown;
  readonly details?: Record<string, unknown>;
}

export class DaemonError extends Error {
  public readonly code: DaemonErrorCode;
  public readonly details?: Record<string, unknown>;

  public constructor(code: DaemonErrorCode, message: string, options?: DaemonErrorOptions) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'DaemonError';
    this.code = code;
    this.details = options?.details;
  }

  public toPayload(): DaemonErrorPayload {
    return this.details !== undefined
      ? {
          code: this.code,
          message: this.message,
          details: this.details,
        }
      : {
          code: this.code,
          message: this.message,
        };
  }
}
