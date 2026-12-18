export type DomainErrorCode =
  | 'INVALID_ULID'
  | 'ULID_OVERFLOW'
  | 'INVALID_LIFECYCLE_TRANSITION'
  | 'SCOPE_VIOLATION'
  | 'SECRET_DETECTED'
  | 'VALIDATION_ERROR';

export class DomainError extends Error {
  public readonly code: DomainErrorCode;
  public readonly details?: Readonly<Record<string, unknown>>;

  public constructor(
    code: DomainErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.details = details;
  }
}

export class UlidError extends DomainError {
  public constructor(
    code: 'INVALID_ULID' | 'ULID_OVERFLOW',
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(code, message, details);
  }
}

export class InvalidLifecycleTransitionError extends DomainError {
  public constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super('INVALID_LIFECYCLE_TRANSITION', message, details);
  }
}

export class ScopeViolationError extends DomainError {
  public constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super('SCOPE_VIOLATION', message, details);
  }
}

export interface Ok<T> {
  readonly ok: true;
  readonly value: T;
}

export interface Err<E> {
  readonly ok: false;
  readonly error: E;
}

export type Result<T, E = DomainError> = Ok<T> | Err<E>;

export function ok<T>(value: T): Ok<T> {
  return { ok: true, value };
}

export function err<E>(error: E): Err<E> {
  return { ok: false, error };
}
