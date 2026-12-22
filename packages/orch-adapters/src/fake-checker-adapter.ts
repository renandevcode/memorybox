import type { ModelIdentity } from '@memorybox/orch-core';
import { CheckerResultSchema, type CheckerResult, type Provider } from '@memorybox/contracts';
import type {
  BillingMode,
  CheckerAdapter,
  CheckerInvocationContext,
  CheckerInvocationResult,
  CheckerOutcomeKind,
} from './types.js';

export interface FakeCheckerPlan {
  readonly outcome?: CheckerOutcomeKind;
  readonly result?: CheckerResult;
  readonly summary?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly costUsd?: number;
  readonly retryAfterMs?: number;
}

export type FakeCheckerHandler = (
  ctx: CheckerInvocationContext,
  callIndex: number,
) => FakeCheckerPlan | Promise<FakeCheckerPlan>;

export interface FakeCheckerAdapterOptions {
  readonly provider?: Provider;
  readonly model?: string;
  readonly billingMode?: BillingMode;
  readonly modelIdentity?: ModelIdentity;
  readonly handler: FakeCheckerHandler;
}

/**
 * Deterministic exogenous CheckerAdapter for testing all 4 verdicts (`APPROVED`,
 * `REJECTED_WITH_EVIDENCE`, `CONCERNS`, `UNAVAILABLE`), `QUOTA_EXHAUSTED`,
 * `SEC-006` violations, and prompt isolation without calling a real LLM.
 */
export class FakeCheckerAdapter implements CheckerAdapter {
  readonly name = 'fake-checker';
  readonly provider: Provider;
  readonly billingMode: BillingMode;
  readonly modelIdentity: ModelIdentity;
  readonly model?: string;
  readonly recordedContexts: CheckerInvocationContext[] = [];
  private readonly handler: FakeCheckerHandler;

  constructor(options: FakeCheckerAdapterOptions) {
    this.provider = options.provider ?? 'codex';
    this.model = options.model;
    this.billingMode = options.billingMode ?? 'local';
    this.modelIdentity = options.modelIdentity ?? {
      adapter: this.provider === 'claude-code' ? 'claude' : 'codex',
      model_provider: this.provider,
      model_id: 'test-fixture',
      quota_pool_id: `test:${this.provider}`,
      identity_verified: true,
    };
    this.handler = options.handler;
  }

  async review(ctx: CheckerInvocationContext): Promise<CheckerInvocationResult> {
    const startMs = Date.now();
    this.recordedContexts.push(ctx);
    const callIndex = this.recordedContexts.length;
    const plan = await this.handler(ctx, callIndex);

    const outcome: CheckerOutcomeKind = plan.outcome ?? 'COMPLETED';
    const validatedResult =
      plan.result !== undefined ? CheckerResultSchema.parse(plan.result) : undefined;

    return {
      outcome,
      provider: this.provider,
      model: this.model,
      billingMode: this.billingMode,
      exitCode: outcome === 'COMPLETED' ? 0 : 1,
      signal: null,
      inputTokens: plan.inputTokens ?? 80,
      outputTokens: plan.outputTokens ?? 40,
      costUsd: plan.costUsd ?? 0,
      durationMs: Math.max(1, Date.now() - startMs),
      stdoutPath: null,
      stderrPath: null,
      result: validatedResult,
      summary:
        plan.summary ??
        validatedResult?.summary ??
        `FakeCheckerAdapter call #${callIndex} (${outcome})`,
      retryAfterMs: plan.retryAfterMs,
    };
  }
}
