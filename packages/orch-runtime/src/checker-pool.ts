import type { CheckerMode } from '@memorybox/contracts';
import { validateExogenousChecker } from '@memorybox/orch-core';
import type { OrchestratorRepository } from '@memorybox/orch-persistence';
import type { CheckerExecutor, CheckerOutcomeKind } from './runner.js';

export type QuotaAvailability =
  | { readonly status: 'available' | 'unknown' }
  | { readonly status: 'exhausted'; readonly resetAt?: number };

export interface CheckerPoolPolicy {
  readonly version: 1;
  readonly checkers: readonly CheckerExecutor[];
}

export function canFailOverChecker(outcome: CheckerOutcomeKind): boolean {
  return [
    'QUOTA_EXHAUSTED',
    'RATE_LIMIT',
    'PROVIDER_UNAVAILABLE',
    'INFRA_TIMEOUT',
    'TIMEOUT_WALL',
    'TIMEOUT_IDLE',
  ].includes(outcome);
}

export class CheckerPool {
  constructor(
    private readonly repo: OrchestratorRepository,
    private readonly policy: CheckerPoolPolicy,
  ) {
    if (policy.version !== 1 || policy.checkers.length === 0) {
      throw new Error('Expected a nonempty checker pool policy at version 1');
    }
  }

  withProviderPolicy(input: {
    readonly allowedProviders: readonly string[];
    readonly excludedProviders: readonly string[];
    readonly preferredOrder: readonly string[];
  }): CheckerPool {
    const allowed = new Set(input.allowedProviders);
    const excluded = new Set(input.excludedProviders);
    const order = new Map(input.preferredOrder.map((provider, index) => [provider, index]));
    const checkers = [...this.policy.checkers]
      .filter(
        (checker) =>
          (allowed.size === 0 || allowed.has(checker.modelIdentity.model_provider)) &&
          !excluded.has(checker.modelIdentity.model_provider),
      )
      .sort(
        (a, b) =>
          (order.get(a.modelIdentity.model_provider) ?? Number.MAX_SAFE_INTEGER) -
          (order.get(b.modelIdentity.model_provider) ?? Number.MAX_SAFE_INTEGER),
      );
    if (checkers.length === 0) {
      throw new Error(
        'Provider policy leaves no Checker candidates; the exogenous review invariant cannot be relaxed.',
      );
    }
    return new CheckerPool(this.repo, { version: 1, checkers });
  }

  eligible(
    diffAuthors: readonly (string | null)[],
    checkerMode: CheckerMode = 'exogenous',
  ): readonly CheckerExecutor[] {
    return this.policy.checkers.filter(
      (candidate) =>
        validateExogenousChecker({
          candidate: candidate.modelIdentity,
          diffAuthors,
          checkerMode,
        }).eligible,
    );
  }

  async available(candidate: CheckerExecutor): Promise<boolean> {
    const key = this.poolKey(candidate);
    const now = Date.now();
    const health = this.repo.getProviderHealth(key);
    if (health?.resume_at && Date.parse(health.resume_at) > now) return false;
    const quota = await candidate.inspectQuota?.();
    if (quota?.status !== 'exhausted') return true;
    this.recordCooldown(candidate, 'QUOTA_EXHAUSTED', (quota.resetAt ?? now + 60_000) - now);
    return false;
  }

  recordCooldown(candidate: CheckerExecutor, outcome: CheckerOutcomeKind, delayMs = 60_000): void {
    this.repo.recordProviderFailure({
      provider: this.poolKey(candidate),
      errorKind: outcome,
      cooldownMs: Math.max(1_000, delayMs),
    });
  }

  private poolKey(candidate: CheckerExecutor): string {
    return `quota-pool:${candidate.modelIdentity.quota_pool_id}`;
  }
}
