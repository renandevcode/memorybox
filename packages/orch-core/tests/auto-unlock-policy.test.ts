import { describe, expect, it } from 'vitest';
import { AUTO_UNLOCK_COST_CAP_USD, decideAutoUnlock } from '../src/auto-unlock-policy.js';

describe('auto-unlock policy (F3.4)', () => {
  it('allows exactly one technical exogenous consult within the USD 0.25 cap', () => {
    expect(
      decideAutoUnlock({
        category: 'technical_implementation',
        exogenousConsultsUsed: 0,
        estimatedConsultCostUsd: 0.1,
      }),
    ).toEqual({ action: 'CONSULT_TECHNICAL_ONCE', capUsd: AUTO_UNLOCK_COST_CAP_USD });
    expect(AUTO_UNLOCK_COST_CAP_USD).toBe(0.25);
  });

  it('escalates to HOLD after the single consult is spent', () => {
    expect(
      decideAutoUnlock({
        category: 'technical_implementation',
        exogenousConsultsUsed: 1,
        estimatedConsultCostUsd: 0.1,
      }),
    ).toEqual({ action: 'HOLD_FOR_HUMAN', reason: 'CONSULT_BUDGET_EXHAUSTED' });
  });

  it('holds when the estimated cost is above the cap, unknown, or non-finite', () => {
    expect(
      decideAutoUnlock({
        category: 'technical_implementation',
        exogenousConsultsUsed: 0,
        estimatedConsultCostUsd: 0.26,
      }),
    ).toEqual({ action: 'HOLD_FOR_HUMAN', reason: 'CONSULT_COST_ABOVE_CAP' });
    expect(
      decideAutoUnlock({
        category: 'technical_implementation',
        exogenousConsultsUsed: 0,
        estimatedConsultCostUsd: Number.NaN,
      }),
    ).toEqual({ action: 'HOLD_FOR_HUMAN', reason: 'CONSULT_COST_ABOVE_CAP' });
  });

  it('sends product, public-contract and unknown-category doubts straight to HOLD', () => {
    for (const category of ['product', 'public_contract', undefined, null] as const) {
      expect(
        decideAutoUnlock({ category, exogenousConsultsUsed: 0, estimatedConsultCostUsd: 0 }),
      ).toEqual({ action: 'HOLD_FOR_HUMAN', reason: 'NOT_TECHNICAL' });
    }
  });

  it('never consults when any SEC-* rule is referenced, even for a technical doubt', () => {
    expect(
      decideAutoUnlock({
        category: 'technical_implementation',
        referencedRuleIds: ['SEC-005'],
        exogenousConsultsUsed: 0,
        estimatedConsultCostUsd: 0,
      }),
    ).toEqual({ action: 'HOLD_FOR_HUMAN', reason: 'SECURITY_RULE_REFERENCED' });
  });
});
