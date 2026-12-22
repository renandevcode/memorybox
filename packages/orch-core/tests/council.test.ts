import { describe, expect, it } from 'vitest';
import {
  anonymizeAndShuffleReviews,
  councilSuggestion,
  freezeDecisionBrief,
  needsCouncilCrossReview,
  synthesizeCouncil,
  type CouncilReview,
} from '../src/index.js';

const review = (recommendation: string, severity: 'low' | 'high' = 'low'): CouncilReview => ({
  recommendation,
  alternatives: [],
  risks: [{ severity, statement: 'Risk supported by evidence', evidence: 'AC-01' }],
  cheapest_experiment: 'Run a focused test',
  what_would_change_my_mind: 'A reproduced result',
});

describe('Council deterministic controls', () => {
  it('freezes a strict brief without accepting leader preference or chat history', () => {
    const input = {
      problem: 'Choose storage',
      expected_results: [],
      constraints: [],
      invariants: [],
      evidence: [],
      leader_preference: 'Codex',
      conversation_history: ['choose A'],
    };
    expect(() => freezeDecisionBrief(input)).toThrow();
    expect(
      freezeDecisionBrief({
        problem: 'Choose storage',
        expected_results: [],
        constraints: [],
        invariants: [],
        evidence: [],
      }).digest,
    ).toHaveLength(64);
  });

  it('suggests only deterministic high impact triggers', () => {
    expect(councilSuggestion({ paths: ['packages/contracts/schema.ts'] }).suggest).toBe(true);
    expect(councilSuggestion({ paths: ['src/button.ts'] }).suggest).toBe(false);
  });

  it('runs cross-review only for divergence or high risk, anonymizes labels deterministically, and retains critical objections', () => {
    expect(needsCouncilCrossReview([review('ship'), review('ship')])).toBe(false);
    expect(needsCouncilCrossReview([review('ship'), review('wait')])).toBe(true);
    const input = [
      { provider: 'openai', review: review('ship', 'high') },
      { provider: 'google', review: review('wait') },
    ] as const;
    const first = anonymizeAndShuffleReviews('council_fixed', input);
    expect(anonymizeAndShuffleReviews('council_fixed', input)).toEqual(first);
    expect(first.map((entry) => entry.label)).toEqual(['A', 'B']);
    expect(JSON.stringify(first)).not.toContain('openai');
    expect(synthesizeCouncil(input.map((entry) => entry.review)).objections).toHaveLength(1);
  });
});
