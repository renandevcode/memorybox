import type { RiskLevel } from '@memorybox/contracts';
import type {
  ShadowArchitectInput,
  ShadowArchitectPort,
  ShadowArchitectResponse,
} from '@memorybox/orch-runtime';

export interface FakeShadowPlan {
  readonly recommendedOptionId?: string | null;
  readonly recommendedRiskLevel?: RiskLevel | null;
  readonly abstained?: boolean;
  readonly rationale?: string;
  readonly citations?: readonly string[];
  readonly latencyMs?: number;
  readonly delayMs?: number;
  readonly throwError?: string;
}

export type FakeShadowHandler = (
  ctx: ShadowArchitectInput,
) => FakeShadowPlan | Promise<FakeShadowPlan>;

export interface FakeShadowArchitectOptions {
  readonly provider?: string;
  readonly model?: string;
  readonly handler: FakeShadowHandler;
}

/**
 * Deterministic Shadow Architect adapter for automated tests of Level 2 shadow mode
 * (valid citations, invalid citations, self-citation rejection, abstention, and error isolation).
 */
export class FakeShadowArchitect implements ShadowArchitectPort {
  readonly name = 'fake-shadow-architect';
  readonly provider: string;
  readonly model: string;
  private readonly handler: FakeShadowHandler;
  readonly invocations: ShadowArchitectInput[] = [];

  constructor(options: FakeShadowArchitectOptions) {
    this.provider = options.provider ?? 'codex';
    this.model = options.model ?? 'fake-shadow-architect-v1';
    this.handler = options.handler;
  }

  async consult(input: ShadowArchitectInput): Promise<ShadowArchitectResponse> {
    this.invocations.push(input);
    const plan = await this.handler(input);

    if (plan.delayMs !== undefined && plan.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, plan.delayMs));
    }
    if (plan.throwError !== undefined) {
      throw new Error(plan.throwError);
    }

    const abstained = plan.abstained ?? false;
    return {
      provider: this.provider,
      model: this.model,
      recommendedOptionId: abstained ? null : (plan.recommendedOptionId ?? null),
      recommendedRiskLevel: plan.recommendedRiskLevel ?? null,
      abstained,
      rationale: plan.rationale ?? (abstained ? 'Abstained in shadow mode' : 'Shadow suggestion'),
      citations: plan.citations ?? [],
      latencyMs: plan.latencyMs ?? 12,
    };
  }
}
