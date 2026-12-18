export type HandoffErrorCode =
  'GIT_ERROR' | 'EXCLUDE_IO_ERROR' | 'HANDOFF_FILE_IO_ERROR' | 'INVALID_REPO_PATH';

export interface HandoffErrorOptions {
  readonly cause?: unknown;
  readonly details?: Record<string, unknown>;
}

export class HandoffError extends Error {
  public readonly code: HandoffErrorCode;
  public readonly details?: Record<string, unknown>;

  public constructor(code: HandoffErrorCode, message: string, options?: HandoffErrorOptions) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'HandoffError';
    this.code = code;
    this.details = options?.details;
  }
}
