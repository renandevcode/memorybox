import { describe, expect, it } from 'vitest';
import {
  LIFECYCLE_STATES,
  canTransitionLifecycle,
  getInitialLifecycle,
  isSearchableLifecycle,
  isTerminalLifecycle,
  requiresContestedAlert,
  transitionLifecycle,
  type Lifecycle,
} from '../src/index.js';

describe('Lifecycle state machine', () => {
  describe('getInitialLifecycle', () => {
    it('always starts personal items as active regardless of origin or options', () => {
      expect(getInitialLifecycle('personal', 'human')).toBe('active');
      expect(getInitialLifecycle('personal', 'human', { asProposal: true })).toBe('active');
      expect(getInitialLifecycle('personal', 'agent')).toBe('active');
      expect(getInitialLifecycle('personal', 'agent', { asProposal: false })).toBe('active');
    });

    it('forces agent writes in project/org scope into proposed quarantine (Invariant 4)', () => {
      expect(getInitialLifecycle('project', 'agent')).toBe('proposed');
      expect(getInitialLifecycle('project', 'agent', { asProposal: false })).toBe('proposed');
      expect(getInitialLifecycle('org', 'agent')).toBe('proposed');
      expect(getInitialLifecycle('org', 'agent', { asProposal: false })).toBe('proposed');
    });

    it('allows human writes in project/org to start active by default or proposed on request', () => {
      expect(getInitialLifecycle('project', 'human')).toBe('active');
      expect(getInitialLifecycle('project', 'human', { asProposal: true })).toBe('proposed');
      expect(getInitialLifecycle('org', 'human')).toBe('active');
      expect(getInitialLifecycle('org', 'human', { asProposal: true })).toBe('proposed');
    });
  });

  describe('transitionLifecycle', () => {
    it('allows human approval and rejection of proposed items in project/org scope', () => {
      const approved = transitionLifecycle({
        current: 'proposed',
        next: 'active',
        actor: 'human',
        scope: 'project',
      });
      expect(approved).toEqual({ ok: true, value: 'active' });

      const rejected = transitionLifecycle({
        current: 'proposed',
        next: 'rejected',
        actor: 'human',
        scope: 'org',
      });
      expect(rejected).toEqual({ ok: true, value: 'rejected' });
    });

    it('forbids agents and system from approving or rejecting proposed items (Invariant 4)', () => {
      for (const actor of ['agent', 'system'] as const) {
        const approveResult = transitionLifecycle({
          current: 'proposed',
          next: 'active',
          actor,
          scope: 'project',
        });
        expect(approveResult.ok).toBe(false);
        if (!approveResult.ok) {
          expect(approveResult.error.code).toBe('INVALID_LIFECYCLE_TRANSITION');
        }

        const rejectResult = transitionLifecycle({
          current: 'proposed',
          next: 'rejected',
          actor,
          scope: 'org',
        });
        expect(rejectResult.ok).toBe(false);
      }
    });

    it('handles active -> superseded / expired for human and system across scopes', () => {
      for (const scope of ['personal', 'project', 'org'] as const) {
        for (const actor of ['human', 'system'] as const) {
          expect(
            canTransitionLifecycle({ current: 'active', next: 'superseded', actor, scope }),
          ).toBe(true);
          expect(canTransitionLifecycle({ current: 'active', next: 'expired', actor, scope })).toBe(
            true,
          );
        }
        expect(
          canTransitionLifecycle({ current: 'active', next: 'superseded', actor: 'agent', scope }),
        ).toBe(false);
      }
    });

    it('restricts active -> contested to system in project/org scope and requires human resolution', () => {
      expect(
        canTransitionLifecycle({
          current: 'active',
          next: 'contested',
          actor: 'system',
          scope: 'project',
        }),
      ).toBe(true);
      expect(
        canTransitionLifecycle({
          current: 'active',
          next: 'contested',
          actor: 'system',
          scope: 'org',
        }),
      ).toBe(true);

      const personalContested = transitionLifecycle({
        current: 'active',
        next: 'contested',
        actor: 'system',
        scope: 'personal',
      });
      expect(personalContested.ok).toBe(false);
      if (!personalContested.ok) {
        expect(personalContested.error.code).toBe('SCOPE_VIOLATION');
      }

      // Only human may resolve contested -> active, superseded, or rejected
      expect(
        canTransitionLifecycle({
          current: 'contested',
          next: 'active',
          actor: 'human',
          scope: 'project',
        }),
      ).toBe(true);
      expect(
        canTransitionLifecycle({
          current: 'contested',
          next: 'superseded',
          actor: 'human',
          scope: 'org',
        }),
      ).toBe(true);
      expect(
        canTransitionLifecycle({
          current: 'contested',
          next: 'rejected',
          actor: 'human',
          scope: 'project',
        }),
      ).toBe(true);
      expect(
        canTransitionLifecycle({
          current: 'contested',
          next: 'active',
          actor: 'agent',
          scope: 'project',
        }),
      ).toBe(false);
      expect(
        canTransitionLifecycle({
          current: 'contested',
          next: 'superseded',
          actor: 'system',
          scope: 'project',
        }),
      ).toBe(false);
      expect(
        canTransitionLifecycle({
          current: 'contested',
          next: 'rejected',
          actor: 'agent',
          scope: 'project',
        }),
      ).toBe(false);
      expect(
        canTransitionLifecycle({
          current: 'contested',
          next: 'rejected',
          actor: 'system',
          scope: 'org',
        }),
      ).toBe(false);
    });

    it('restricts proposed -> contested to system in project/org scope (conflict on replaces_id)', () => {
      expect(
        canTransitionLifecycle({
          current: 'proposed',
          next: 'contested',
          actor: 'system',
          scope: 'project',
        }),
      ).toBe(true);
      expect(
        canTransitionLifecycle({
          current: 'proposed',
          next: 'contested',
          actor: 'system',
          scope: 'org',
        }),
      ).toBe(true);
      expect(
        canTransitionLifecycle({
          current: 'proposed',
          next: 'contested',
          actor: 'agent',
          scope: 'project',
        }),
      ).toBe(false);
      expect(
        canTransitionLifecycle({
          current: 'proposed',
          next: 'contested',
          actor: 'human',
          scope: 'project',
        }),
      ).toBe(false);

      const personalResult = transitionLifecycle({
        current: 'proposed',
        next: 'contested',
        actor: 'system',
        scope: 'personal',
      });
      expect(personalResult.ok).toBe(false);
      if (!personalResult.ok) {
        expect(personalResult.error.code).toBe('SCOPE_VIOLATION');
      }
    });

    it('blocks all outgoing transitions from terminal states', () => {
      const terminals: Lifecycle[] = ['rejected', 'superseded', 'expired'];
      for (const current of terminals) {
        expect(isTerminalLifecycle(current)).toBe(true);
        for (const next of LIFECYCLE_STATES) {
          const result = transitionLifecycle({
            current,
            next,
            actor: 'human',
            scope: 'project',
          });
          expect(result.ok).toBe(false);
          if (!result.ok) {
            expect(result.error.code).toBe('INVALID_LIFECYCLE_TRANSITION');
          }
        }
      }
    });
  });

  describe('visibility and alert helpers', () => {
    it('exposes only active items to search/bootstrap (Invariant 6)', () => {
      for (const state of LIFECYCLE_STATES) {
        expect(isSearchableLifecycle(state)).toBe(state === 'active');
      }
    });

    it('triggers contested alerts exclusively for contested items (Invariant 8)', () => {
      for (const state of LIFECYCLE_STATES) {
        expect(requiresContestedAlert(state)).toBe(state === 'contested');
      }
    });
  });
});
