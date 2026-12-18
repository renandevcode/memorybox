export type ShimErrorCode =
  'CONFIG_ERROR' | 'CONNECTION_ERROR' | 'TIMEOUT_ERROR' | 'PROTOCOL_ERROR' | 'DAEMON_ERROR';

export interface ShimErrorOptions {
  readonly cause?: unknown;
  readonly daemonCode?: string;
  readonly details?: Record<string, unknown>;
}

export class ShimError extends Error {
  public readonly code: ShimErrorCode;
  public readonly daemonCode?: string;
  public readonly details?: Record<string, unknown>;

  public constructor(code: ShimErrorCode, message: string, options?: ShimErrorOptions) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ShimError';
    this.code = code;
    this.daemonCode = options?.daemonCode;
    this.details = options?.details;
  }
}
