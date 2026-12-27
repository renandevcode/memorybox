import { describe, expect, it } from 'vitest';
import { reciprocalRankFusion, RRF_K } from '../src/v2/hybrid-candidates.js';

describe('reciprocalRankFusion (pure)', () => {
  it('scores each id as the sum of 1/(k+rank) over the lists it appears in', () => {
    const fused = reciprocalRankFusion([
      ['a', 'b'],
      ['b', 'c'],
    ]);
    const byId = Object.fromEntries(fused.map((f) => [f.id, f.score]));
    expect(byId['a']).toBeCloseTo(1 / (RRF_K + 1), 12);
    expect(byId['b']).toBeCloseTo(1 / (RRF_K + 2) + 1 / (RRF_K + 1), 12);
    expect(byId['c']).toBeCloseTo(1 / (RRF_K + 2), 12);
    expect(fused.map((f) => f.id)).toEqual(['b', 'a', 'c']);
  });

  it('with a single list the output order equals that list order', () => {
    expect(reciprocalRankFusion([['x', 'y', 'z']]).map((f) => f.id)).toEqual(['x', 'y', 'z']);
  });

  it('is deterministic: ties break by best single-list rank, then by id', () => {
    const fused = reciprocalRankFusion([
      ['p', 'q'],
      ['q', 'p'],
    ]);
    // p and q have identical fused scores; both have best rank 1 in one list -> id order.
    expect(fused.map((f) => f.id)).toEqual(['p', 'q']);
    expect(reciprocalRankFusion([['m'], ['k']]).map((f) => f.id)).toEqual(['k', 'm']);
  });

  it('counts a duplicate id at most once per list (first occurrence wins)', () => {
    const fused = reciprocalRankFusion([['a', 'a', 'b']]);
    expect(fused.find((f) => f.id === 'a')?.score).toBeCloseTo(1 / (RRF_K + 1), 12);
    expect(fused.map((f) => f.id)).toEqual(['a', 'b']);
  });

  it('is pure: same input yields the same output and does not mutate its input', () => {
    const input = [['a', 'b'], ['c']] as const;
    const snapshot = JSON.stringify(input);
    expect(reciprocalRankFusion(input)).toEqual(reciprocalRankFusion(input));
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  it('returns an empty list for no input', () => {
    expect(reciprocalRankFusion([])).toEqual([]);
  });
});
