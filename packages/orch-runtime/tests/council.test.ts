import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OrchestratorRepository, openOrchestratorDb } from '@memorybox/orch-persistence';
import { CouncilService, type CouncilModel } from '../src/index.js';

const brief = {
  problem: 'Choose a migration strategy',
  expected_results: ['safe migration'],
  constraints: ['no data loss'],
  invariants: ['compatibility'],
  evidence: ['migration test'],
};
const review = (
  recommendation: string,
  risks: readonly { severity: 'low' | 'high'; statement: string; evidence: string | null }[] = [],
) => ({
  recommendation,
  alternatives: ['Alternative'],
  risks,
  cheapest_experiment: 'Run migration tests',
  what_would_change_my_mind: 'Observed loss',
});
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
function model(
  provider: string,
  first: ReturnType<typeof review>,
  second = first,
  calls: number[] = [],
): CouncilModel {
  return {
    provider,
    modelId: `${provider}-model`,
    quotaPoolId: `${provider}-pool`,
    available: async () => true,
    review: async (request) => {
      calls.push(request.round);
      return request.round === 1 ? first : second;
    },
  };
}
function setup(models: readonly CouncilModel[], reserved = false) {
  const root = path.join(os.tmpdir(), `council-${Math.random().toString(16).slice(2)}`);
  roots.push(root);
  const handle = openOrchestratorDb({ dbPath: path.join(root, 'state.sqlite') });
  return {
    repo: new OrchestratorRepository(handle.db),
    close: () => handle.close(),
    service: new CouncilService(new OrchestratorRepository(handle.db), models, () => reserved),
  };
}
const policy = { allowedProviders: [], excludedProviders: [], preferredOrder: [] };

describe('Council orchestration', () => {
  it('runs parallel blind reviews from a frozen pre-discussion snapshot and conditionally cross-reviews', async () => {
    const callsA: number[] = [];
    const callsB: number[] = [];
    const fixture = setup([
      model(
        'openai',
        review('Use strategy A', [
          { severity: 'high', statement: 'Potential loss', evidence: 'AC-01' },
        ]),
        review('Risk confirmed', []),
        callsA,
      ),
      model('google', review('Use strategy B'), review('Independent critique', []), callsB),
    ]);
    try {
      const snapshot = Object.freeze({
        source: 'context.compile-before-discussion',
        facts: ['compatibility evidence'],
      });
      const result = await fixture.service.convene({ brief, contextSnapshot: snapshot, ...policy });
      expect(result.state).toBe('SYNTHESIZED');
      expect(callsA).toEqual([1, 2]);
      expect(callsB).toEqual([1, 2]);
      expect(result.synthesis?.objections).toHaveLength(1);
      const stored = fixture.service.status(result.session_id);
      expect(stored.session?.brief_json).not.toContain('leader_preference');
      expect(stored.session?.context_snapshot_json).toContain('context.compile-before-discussion');
      expect(stored.reviews).toHaveLength(4);
    } finally {
      fixture.close();
    }
  });

  it('skips cross-review on convergence and waits without spending reserved Checker capacity', async () => {
    const calls: number[] = [];
    const converged = setup([
      model('openai', review('Keep the API'), review('Keep the API'), calls),
      model('google', review('Keep the API'), review('Keep the API'), calls),
    ]);
    try {
      const result = await converged.service.convene({ brief, contextSnapshot: {}, ...policy });
      expect(result.state).toBe('SYNTHESIZED');
      expect(calls).toEqual([1, 1]);
    } finally {
      converged.close();
    }
    const reservedCalls: number[] = [];
    const reserved = setup([model('openai', review('A'), review('A'), reservedCalls)], true);
    try {
      const result = await reserved.service.convene({ brief, contextSnapshot: {}, ...policy });
      expect(result.state).toBe('WAITING_CAPACITY');
      expect(reservedCalls).toEqual([]);
      expect(reserved.service.status(result.session_id).session?.warning).toMatch(/reservada/);
    } finally {
      reserved.close();
    }
  });
});
