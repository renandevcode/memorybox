export type ConstitutionErrorCode =
  | 'CONSTITUTION_DIR_NOT_FOUND'
  | 'CONSTITUTION_EMPTY'
  | 'INVALID_CONSTITUTION_MARKER'
  | 'CONSTITUTION_BUDGET_EXCEEDED'
  | 'SECRET_DETECTED'
  | 'CORRUPTED_MARKERS'
  | 'SYMLINK_ESCAPE'
  | 'SYMLINK_LOOP'
  | 'INVALID_TARGET_PATH'
  | 'IO_ERROR';

export interface ConstitutionErrorOptions {
  readonly details?: Record<string, unknown>;
  readonly cause?: unknown;
}

export class ConstitutionError extends Error {
  public readonly code: ConstitutionErrorCode;
  public readonly details?: Record<string, unknown>;

  public constructor(
    code: ConstitutionErrorCode,
    message: string,
    options?: ConstitutionErrorOptions,
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ConstitutionError';
    this.code = code;
    this.details = options?.details;
  }
}
