import { describe, expect, it } from 'vitest';
import {
  anonymizeAndShuffleReviews,
  councilSuggestion,
  freezeDecisionBrief,
  needsCouncilCrossReview,
  synthesizeCouncil,
  type CouncilReview,
} from '../src/index.js';

const review = (
  recommendation: string,
  severity: 'low' | 'medium' | 'high' | 'critical' = 'low',
): CouncilReview => ({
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

  it('always produces structured recommendation, strongest objection, and proposed card diff without auto-mutating plans', () => {
    const withDiff: CouncilReview = {
      ...review('Usar SQLite isolado por produto', 'critical'),
      proposed_card_diff: [
        {
          action: 'modify',
          card_ref: '#2',
          summary: 'Adicionar índice em plan_cards(plan_id, status)',
        },
      ],
    };
    const second: CouncilReview = {
      ...review('Usar SQLite isolado por produto', 'low'),
      risks: [{ severity: 'medium', statement: 'Risco de contenção leve', evidence: null }],
    };

    const synthesis = synthesizeCouncil([withDiff, second]);
    expect(synthesis.recommendation).toBe('Usar SQLite isolado por produto');
    expect(synthesis.strongest_objection).toMatchObject({
      reviewer: 'A',
      severity: 'critical',
      statement: 'Risk supported by evidence',
      evidence: 'AC-01',
    });
    expect(synthesis.proposed_card_diff).toEqual([
      {
        action: 'modify',
        card_ref: '#2',
        summary: 'Adicionar índice em plan_cards(plan_id, status)',
      },
    ]);
    expect(synthesis.requires_explicit_confirmation).toBe(true);
    expect(synthesis.applies_to_approved_plan_automatically).toBe(false);
    expect(synthesis.human_decision_required).toBe(true);
  });
});
