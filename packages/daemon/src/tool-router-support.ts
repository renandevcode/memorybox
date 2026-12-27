import type { StorageError } from '@memorybox/storage-local';
import { DaemonError } from './errors.js';

/**
 * Blocos extraídos de tool-router.ts (F1, sem mudança de comportamento):
 * mapeamento de erro de storage para DaemonError e mutex assíncrono de escrita.
 */
export function mapStorageErrorToDaemonError(error: StorageError): DaemonError {
  const details = error.details !== undefined ? { ...error.details } : undefined;
  switch (error.code) {
    case 'NOT_FOUND':
      return new DaemonError('NOT_FOUND', error.message, { cause: error, details });
    case 'SCOPE_VIOLATION':
      return new DaemonError('SCOPE_VIOLATION', error.message, { cause: error, details });
    case 'INVALID_LIFECYCLE_TRANSITION':
      return new DaemonError('INVALID_LIFECYCLE_TRANSITION', error.message, {
        cause: error,
        details,
      });
    case 'CONFLICT_RESOLUTION_REQUIRED':
      return new DaemonError('CONFLICT_RESOLUTION_REQUIRED', error.message, {
        cause: error,
        details,
      });
    case 'SECRET_DETECTED':
      return new DaemonError('SECRET_DETECTED', error.message, {
        cause: error,
        details,
      });
    case 'INVALID_QUERY':
      return new DaemonError('INVALID_REQUEST', error.message, { cause: error, details });
    default:
      return new DaemonError('STORAGE_ERROR', error.message, { cause: error, details });
  }
}

export class AsyncMutex {
  private chain: Promise<void> = Promise.resolve();

  public async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.chain;
    this.chain = prev.then(() => next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
