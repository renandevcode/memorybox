import { describe, expect, it } from 'vitest';
import {
  LEXICAL_CANDIDATE_LIMIT,
  compareLexicalRank,
  lexicalRankMap,
  mergeCandidatesById,
  scopePrecedenceRank,
  selectLexicalHydrationIds,
} from '../src/v2/hybrid-candidates.js';

describe('hybrid candidate helpers (pure, deterministic)', () => {
  it('lexicalRankMap assigns 0-based ranks in storage order and keeps the first rank of duplicates', () => {
    const ranks = lexicalRankMap([
      { id: 'A', score: 9 },
      { id: 'B', score: 7 },
      { id: 'A', score: 3 },
      { id: 'C', score: 1 },
    ]);
    expect([...ranks.entries()]).toEqual([
      ['A', 0],
      ['B', 1],
      ['C', 2],
    ]);
  });

  it('lexicalRankMap ignores non-finite scores', () => {
    const ranks = lexicalRankMap([
      { id: 'X', score: Number.NaN },
      { id: 'Y', score: Number.POSITIVE_INFINITY },
      { id: 'Z', score: 0.5 },
    ]);
    expect([...ranks.keys()]).toEqual(['Z']);
    expect(ranks.get('Z')).toBe(0);
  });

  it('mergeCandidatesById keeps structural order, appends new lexical items and drops duplicates', () => {
    const structural = [{ id: 'S1' }, { id: 'S2' }];
    const lexical = [{ id: 'S2' }, { id: 'L1' }, { id: 'L1' }, { id: 'L2' }];
    expect(mergeCandidatesById(structural, lexical)).toEqual([
      { id: 'S1' },
      { id: 'S2' },
      { id: 'L1' },
      { id: 'L2' },
    ]);
  });

  it('mergeCandidatesById is idempotent for identical sources', () => {
    const items = [{ id: 'A' }, { id: 'B' }];
    expect(mergeCandidatesById(items, items)).toEqual([{ id: 'A' }, { id: 'B' }]);
  });

  it('selectLexicalHydrationIds dedupes, preserves rank order and caps at the limit', () => {
    const hits = Array.from({ length: LEXICAL_CANDIDATE_LIMIT + 5 }, (_, i) => ({
      id: `id_${String(i).padStart(3, '0')}`,
      score: 1,
    }));
    const ids = selectLexicalHydrationIds([...hits, hits[0]!], LEXICAL_CANDIDATE_LIMIT);
    expect(ids).toHaveLength(LEXICAL_CANDIDATE_LIMIT);
    expect(ids[0]).toBe('id_000');
    expect(ids[LEXICAL_CANDIDATE_LIMIT - 1]).toBe(
      `id_${String(LEXICAL_CANDIDATE_LIMIT - 1).padStart(3, '0')}`,
    );
    expect(selectLexicalHydrationIds(hits, 0)).toEqual([]);
  });

  it('compareLexicalRank orders hits before non-hits and lower ranks first', () => {
    expect(compareLexicalRank(0, 1)).toBeLessThan(0);
    expect(compareLexicalRank(3, 0)).toBeGreaterThan(0);
    expect(compareLexicalRank(null, 0)).toBeGreaterThan(0);
    expect(compareLexicalRank(0, null)).toBeLessThan(0);
    expect(compareLexicalRank(null, null)).toBe(0);
    expect(compareLexicalRank(2, 2)).toBe(0);
  });

  it('scopePrecedenceRank encodes org > project > personal', () => {
    expect(scopePrecedenceRank('org')).toBeLessThan(scopePrecedenceRank('project'));
    expect(scopePrecedenceRank('project')).toBeLessThan(scopePrecedenceRank('personal'));
  });
});
