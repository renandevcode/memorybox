export type StorageErrorCode =
  | 'STORAGE_IO_ERROR'
  | 'MARKDOWN_PARSE_ERROR'
  | 'MARKDOWN_VALIDATION_ERROR'
  | 'CONTENT_HASH_MISMATCH'
  | 'SQLITE_ERROR'
  | 'PRAGMA_VERIFICATION_ERROR'
  | 'INVALID_QUERY'
  | 'NOT_FOUND'
  | 'INVALID_LIFECYCLE_TRANSITION'
  | 'CONFLICT_RESOLUTION_REQUIRED'
  | 'SECRET_DETECTED'
  | 'SCOPE_VIOLATION'
  | 'PATH_TRAVERSAL';

export class StorageError extends Error {
  public readonly code: StorageErrorCode;
  public readonly details?: Readonly<Record<string, unknown>>;

  public constructor(
    code: StorageErrorCode,
    message: string,
    options?: {
      readonly details?: Readonly<Record<string, unknown>>;
      readonly cause?: unknown;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.code = code;
    this.details = options?.details;
  }
}
