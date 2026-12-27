import { describe, expect, it } from 'vitest';
import { CheckerResultSchema } from '@memorybox/contracts';
import { triageAutoUnlockForCheckerResult } from '../src/auto-unlock-policy.js';

describe('auto-unlock triage of checker results (F3.4)', () => {
  it('holds when the category is absent (fail-closed)', () => {
    expect(
      triageAutoUnlockForCheckerResult({ summary: 'dúvida', concerns: ['ajustar nome'] }),
    ).toEqual({ action: 'HOLD_FOR_HUMAN', reason: 'NOT_TECHNICAL' });
  });

  it('allows one consult only for technical_implementation without SEC-* references', () => {
    expect(
      triageAutoUnlockForCheckerResult({
        ambiguity_category: 'technical_implementation',
        summary: 'dúvida de implementação',
        concerns: ['escolher algoritmo de hash'],
      }),
    ).toEqual({ action: 'CONSULT_TECHNICAL_ONCE', capUsd: 0.25 });
  });

  it('holds immediately when any concern or evidence cites a SEC-* rule', () => {
    expect(
      triageAutoUnlockForCheckerResult({
        ambiguity_category: 'technical_implementation',
        summary: 'ok',
        concerns: ['pode violar SEC-005'],
      }),
    ).toEqual({ action: 'HOLD_FOR_HUMAN', reason: 'SECURITY_RULE_REFERENCED' });
    expect(
      triageAutoUnlockForCheckerResult({
        ambiguity_category: 'technical_implementation',
        summary: 'ok',
        concerns: [],
        evidence: [{ violation: 'toca SEC-010' }],
      }),
    ).toEqual({ action: 'HOLD_FOR_HUMAN', reason: 'SECURITY_RULE_REFERENCED' });
  });

  it.each(['product', 'public_contract', 'security'] as const)(
    'holds for category %s',
    (category) => {
      expect(
        triageAutoUnlockForCheckerResult({
          ambiguity_category: category,
          summary: 'x',
          concerns: [],
        }),
      ).toEqual({ action: 'HOLD_FOR_HUMAN', reason: 'NOT_TECHNICAL' });
    },
  );
});

describe('CheckerResultSchema ambiguity_category (strict enum, backward compatible)', () => {
  const base = { verdict: 'CONCERNS', scope_compliant: true, summary: 'x' };

  it('accepts results without the field (existing producers keep working)', () => {
    expect(CheckerResultSchema.safeParse(base).success).toBe(true);
  });

  it('accepts only the four declared categories', () => {
    expect(
      CheckerResultSchema.safeParse({ ...base, ambiguity_category: 'technical_implementation' })
        .success,
    ).toBe(true);
    expect(
      CheckerResultSchema.safeParse({ ...base, ambiguity_category: 'technical' }).success,
    ).toBe(false);
    expect(CheckerResultSchema.safeParse({ ...base, ambiguity_category: 'other' }).success).toBe(
      false,
    );
  });
});
