export interface ConcurrencyLimits {
  readonly global: number;
  readonly perQuotaPool: number;
  readonly quotaPools?: Readonly<Record<string, number>>;
}

export function validateConcurrency(limits: ConcurrencyLimits): ConcurrencyLimits {
  for (const limit of [
    limits.global,
    limits.perQuotaPool,
    ...Object.values(limits.quotaPools ?? {}),
  ]) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 32) {
      throw new Error('Worker concurrency limits must be integers from 1 to 32');
    }
  }
  return limits;
}

export class QuotaSlots {
  private readonly slots = new Map<string, number>();

  constructor(private readonly limits: ConcurrencyLimits) {}

  available(pool: string): boolean {
    const limit = this.limits.quotaPools?.[pool] ?? this.limits.perQuotaPool;
    return (this.slots.get(pool) ?? 0) < limit;
  }

  reserve(pool: string): (() => void) | undefined {
    if (!this.available(pool)) return undefined;
    this.slots.set(pool, (this.slots.get(pool) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.slots.get(pool) ?? 1) - 1;
      if (remaining === 0) this.slots.delete(pool);
      else this.slots.set(pool, remaining);
    };
  }
}
