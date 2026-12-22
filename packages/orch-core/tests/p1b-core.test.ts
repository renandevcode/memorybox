import { describe, expect, it } from 'vitest';
import type { PlanSpec, WorkerQuestion } from '@memorybox/contracts';
import {
  classifyDecisionLevel,
  evaluateReviewDecision,
  resolveDecisionDeterministically,
  validateExogenousChecker,
} from '../src/index.js';

function makePlan(overrides?: Partial<PlanSpec>): PlanSpec {
  return {
    schema_version: 1,
    plan_id: 'plan-p1b-core',
    version: 1,
    repo_path: '/tmp/repo',
    base_ref: 'main',
    base_sha: 'a'.repeat(40),
    constraints: [
      {
        id: 'c-1',
        authority: 'policy',
        text: 'Always use Vitest for unit tests and never use Jest.',
      },
      {
        id: 'c-2',
        authority: 'convention',
        text: 'Prefer named exports over default exports.',
      },
    ],
    authorized_effects: [],
    tasks: [
      {
        id: 't1',
        title: 'Implement helper',
        objective: 'Implement helper module in packages/orch-core',
        non_goals: ['Do not introduce Redis caching'],
        depends_on: [],
        touches_paths: ['packages/orch-core/src/**', 'docs/notes.md'],
        forbidden_paths: ['packages/sync-hub/**'],
        acceptance: [{ cmd: 'typecheck', required: true }],
        authorized_effects: [],
        max_repair_attempts: 3,
        max_wall_minutes: 10,
        max_idle_minutes: 3,
        max_model_calls: 6,
      },
    ],
    ...overrides,
  };
}

function makeQuestion(overrides?: Partial<WorkerQuestion>): WorkerQuestion {
  return {
    question_id: 'q-1',
    execution_id: 'exec-1',
    category: 'implementation',
    question: 'Which test runner should we configure for the new helper?',
    options: [
      { id: 'vitest', label: 'Vitest', description: 'Use Vitest runner' },
      { id: 'jest', label: 'Jest', description: 'Use Jest runner' },
    ],
    affected_paths: ['packages/orch-core/src/helper.ts'],
    evidence_refs: [],
    ...overrides,
  };
}

describe('P1B Autonomy Classifier (0–3), Deterministic Resolver & Review Policy', () => {
  describe('classifyDecisionLevel', () => {
    it('classifies forbidden_paths, protected tests, gate configs, and security paths as Level 3 even if worker marks category="implementation"', () => {
      const plan = makePlan();
      const task = plan.tasks[0]!;

      const forbidden = classifyDecisionLevel({
        question: makeQuestion({
          category: 'implementation',
          affected_paths: ['packages/sync-hub/src/server.ts'],
        }),
        plan,
        task,
        taskEffectiveRiskLevel: 1,
      });
      expect(forbidden.level).toBe(3);
      expect(forbidden.isSecurityCritical).toBe(true);

      const protectedTest = classifyDecisionLevel({
        question: makeQuestion({
          category: 'implementation',
          affected_paths: ['packages/orch-core/src/foo.test.ts'],
        }),
        plan,
        task,
        taskEffectiveRiskLevel: 1,
      });
      expect(protectedTest.level).toBe(3);
      expect(protectedTest.isSecurityCritical).toBe(true);

      const gateCfg = classifyDecisionLevel({
        question: makeQuestion({
          category: 'implementation',
          affected_paths: ['eslint.config.mjs'],
        }),
        plan,
        task,
        taskEffectiveRiskLevel: 1,
      });
      expect(gateCfg.level).toBe(3);
      expect(gateCfg.isSecurityCritical).toBe(true);

      const authPath = classifyDecisionLevel({
        question: makeQuestion({
          category: 'implementation',
          affected_paths: ['packages/orch-core/src/auth/token.ts'],
        }),
        plan,
        task,
        taskEffectiveRiskLevel: 1,
      });
      expect(authPath.level).toBe(3);
      expect(authPath.isSecurityCritical).toBe(true);
    });

    it('classifies product/permission/risk categories as Level 3 and docs-only as Level 0', () => {
      const plan = makePlan();
      const task = plan.tasks[0]!;

      const productQ = classifyDecisionLevel({
        question: makeQuestion({ category: 'product' }),
        plan,
        task,
        taskEffectiveRiskLevel: 1,
      });
      expect(productQ.level).toBe(3);

      const docsQ = classifyDecisionLevel({
        question: makeQuestion({
          category: 'implementation',
          question: 'Should we format headings in title case?',
          options: [
            { id: 'title', label: 'Title Case' },
            { id: 'sentence', label: 'Sentence case' },
          ],
          affected_paths: ['docs/notes.md'],
        }),
        plan,
        task,
        taskEffectiveRiskLevel: 0,
      });
      expect(docsQ.level).toBe(0);
    });

    it('classifies architecture trade-offs within touches_paths as Level 2', () => {
      const plan = makePlan();
      const task = plan.tasks[0]!;
      const archQ = classifyDecisionLevel({
        question: makeQuestion({
          category: 'architecture',
          question: 'Should helper use class or pure functions?',
          options: [
            { id: 'class', label: 'Class wrapper' },
            { id: 'funcs', label: 'Pure functions' },
          ],
        }),
        plan,
        task,
        taskEffectiveRiskLevel: 1,
      });
      expect(archQ.level).toBe(2);
      expect(archQ.isSecurityCritical).toBe(false);
    });
  });

  describe('resolveDecisionDeterministically (Stage A)', () => {
    it('never auto-resolves Level 3 decisions even if a constraint text mentions an option', () => {
      const plan = makePlan();
      const task = plan.tasks[0]!;
      const question = makeQuestion({
        category: 'product',
        affected_paths: ['packages/orch-core/src/helper.ts'],
      });
      const classification = classifyDecisionLevel({
        question,
        plan,
        task,
        taskEffectiveRiskLevel: 1,
      });
      expect(classification.level).toBe(3);

      const resolved = resolveDecisionDeterministically({
        question,
        classification,
        plan,
        task,
      });
      expect(resolved.resolved).toBe(false);
      if (!resolved.resolved) {
        expect(resolved.reason).toBe('LEVEL_3_REQUIRES_HUMAN_APPROVAL');
      }
    });

    it('resolves Level 1–2 via PlanSpec.constraints[] honoring authority precedence and per-clause negation', () => {
      const plan = makePlan({
        constraints: [
          { id: 'obs-1', authority: 'observation', text: 'Someone once used Jest' },
          { id: 'pol-1', authority: 'policy', text: 'Always use Vitest and never use Jest.' },
        ],
      });
      const task = plan.tasks[0]!;
      const question = makeQuestion();
      const classification = classifyDecisionLevel({
        question,
        plan,
        task,
        taskEffectiveRiskLevel: 1,
      });
      expect(classification.level).toBeLessThanOrEqual(2);

      const resolved = resolveDecisionDeterministically({
        question,
        classification,
        plan,
        task,
      });
      expect(resolved.resolved).toBe(true);
      if (resolved.resolved) {
        expect(resolved.chosen_option_id).toBe('vitest');
        expect(resolved.source).toBe('plan_constraint');
        expect(resolved.evidence_refs).toContain('constraint:pol-1');
      }
    });

    it('resolves via previously approved decision on the same WorkItem/Plan', () => {
      const plan = makePlan({ constraints: [] });
      const task = plan.tasks[0]!;
      const question = makeQuestion({
        question: 'Use sync or async file helper?',
        options: [
          { id: 'async_fs', label: 'Async fs/promises' },
          { id: 'sync_fs', label: 'Sync fs calls' },
        ],
      });
      const classification = classifyDecisionLevel({
        question,
        plan,
        task,
        taskEffectiveRiskLevel: 1,
      });

      const resolved = resolveDecisionDeterministically({
        question,
        classification,
        plan,
        task,
        approvedDecisions: [
          {
            decision_id: 'dec_prev_1',
            question_text: 'Use sync or async file helper?',
            chosen_option_id: 'async_fs',
            chosen_option_label: 'Async fs/promises',
            affected_paths: ['packages/orch-core/src/helper.ts'],
          },
        ],
      });
      expect(resolved.resolved).toBe(true);
      if (resolved.resolved) {
        expect(resolved.chosen_option_id).toBe('async_fs');
        expect(resolved.source).toBe('approved_decision');
        expect(resolved.evidence_refs).toEqual(['decision:dec_prev_1']);
      }
    });

    it('resolves by eliminating options conflicting with task non_goals', () => {
      const plan = makePlan({ constraints: [] });
      const task = plan.tasks[0]!;
      const question = makeQuestion({
        question: 'How should we cache computed summaries?',
        options: [
          { id: 'in_mem', label: 'In-memory Map cache' },
          { id: 'redis', label: 'Redis caching' },
        ],
      });
      const classification = classifyDecisionLevel({
        question,
        plan,
        task,
        taskEffectiveRiskLevel: 1,
      });

      const resolved = resolveDecisionDeterministically({
        question,
        classification,
        plan,
        task,
      });
      expect(resolved.resolved).toBe(true);
      if (resolved.resolved) {
        expect(resolved.chosen_option_id).toBe('in_mem');
        expect(resolved.source).toBe('plan_non_goals');
      }
    });

    it('abstains when no deterministic evidence exists (escalates to human)', () => {
      const plan = makePlan({ constraints: [] });
      const task = plan.tasks[0]!;
      const question = makeQuestion({
        question: 'Should pagination default to 20 or 50 items?',
        options: [
          { id: 'p20', label: '20 items' },
          { id: 'p50', label: '50 items' },
        ],
      });
      const classification = classifyDecisionLevel({
        question,
        plan,
        task,
        taskEffectiveRiskLevel: 1,
      });

      const resolved = resolveDecisionDeterministically({
        question,
        classification,
        plan,
        task,
      });
      expect(resolved.resolved).toBe(false);
      if (!resolved.resolved) {
        expect(resolved.reason).toBe('NO_DETERMINISTIC_EVIDENCE');
      }
    });
  });

  describe('validateExogenousChecker (SEC-006) & evaluateReviewDecision', () => {
    it('requires a verified Checker with a model provider outside the cumulative authors', () => {
      const candidate = {
        adapter: 'codex' as const,
        model_provider: 'openai',
        model_id: 'gpt-test',
        quota_pool_id: 'openai:test',
        identity_verified: true,
      };
      expect(validateExogenousChecker({ candidate, diffAuthors: ['anthropic'] }).eligible).toBe(
        true,
      );
      // An agy author using OpenAI is still an OpenAI author when Codex reviews.
      expect(
        validateExogenousChecker({ candidate, diffAuthors: ['Anthropic', ' OpenAI '] }).eligible,
      ).toBe(false);
      expect(
        validateExogenousChecker({
          candidate: { ...candidate, identity_verified: false },
          diffAuthors: ['anthropic'],
        }).eligible,
      ).toBe(false);
      expect(validateExogenousChecker({ candidate: undefined, diffAuthors: [] }).eligible).toBe(
        false,
      );
      expect(validateExogenousChecker({ candidate, diffAuthors: [null] }).eligible).toBe(false);
    });

    it('explicitly rejects APPROVED when deterministic gates or scope_guard failed', () => {
      const rejected = evaluateReviewDecision({
        gatesPassed: false,
        scopeCompliant: true,
        taskEffectiveRiskLevel: 1,
        checkerResult: {
          verdict: 'APPROVED',
          scope_compliant: true,
          summary: 'Looks good to me!',
          evidence: [],
          concerns: [],
        },
      });
      expect(rejected.action).toBe('REJECT_INVALID_APPROVAL');
      if (rejected.action === 'REJECT_INVALID_APPROVAL') {
        expect(rejected.reason).toBe('APPROVED_WITH_RED_GATE');
      }
    });

    it('integrates CONCERNS on risk 0–2 and holds CONCERNS on critical risk (level 3) without consuming repair_budget', () => {
      const lowRisk = evaluateReviewDecision({
        gatesPassed: true,
        scopeCompliant: true,
        taskEffectiveRiskLevel: 2,
        checkerResult: {
          verdict: 'CONCERNS',
          scope_compliant: true,
          summary: 'Minor naming nitpick',
          evidence: [],
          concerns: ['Consider renaming variable x'],
        },
      });
      expect(lowRisk.action).toBe('INTEGRATE');
      if (lowRisk.action === 'INTEGRATE') {
        expect(lowRisk.recordConcernsForDigest).toBe(true);
      }

      const criticalRisk = evaluateReviewDecision({
        gatesPassed: true,
        scopeCompliant: true,
        taskEffectiveRiskLevel: 3,
        checkerResult: {
          verdict: 'CONCERNS',
          scope_compliant: true,
          summary: 'Potential edge case in auth flow',
          evidence: [],
          concerns: ['Edge case on expired nonce'],
        },
      });
      expect(criticalRisk.action).toBe('HOLD_FOR_HUMAN');
      if (criticalRisk.action === 'HOLD_FOR_HUMAN') {
        expect(criticalRisk.consumeRepairBudget).toBe(false);
        expect(criticalRisk.reason).toBe('CONCERNS_ON_CRITICAL_RISK');
      }
    });

    it('routes REJECTED_WITH_EVIDENCE to RETRY_MAKER and UNAVAILABLE to HOLD_FOR_HUMAN without spending repair_budget', () => {
      const rejected = evaluateReviewDecision({
        gatesPassed: true,
        scopeCompliant: true,
        taskEffectiveRiskLevel: 1,
        checkerResult: {
          verdict: 'REJECTED_WITH_EVIDENCE',
          scope_compliant: true,
          summary: 'Null dereference bug',
          evidence: [{ file: 'src/app.ts', line: 42, violation: 'Unhandled null' }],
          concerns: [],
        },
      });
      expect(rejected.action).toBe('RETRY_MAKER');

      const unavail = evaluateReviewDecision({
        gatesPassed: true,
        scopeCompliant: true,
        taskEffectiveRiskLevel: 1,
        checkerResult: {
          verdict: 'UNAVAILABLE',
          scope_compliant: true,
          summary: 'Codex timed out',
          evidence: [],
          concerns: [],
          unavailable_reason: 'CLI timeout',
        },
      });
      expect(unavail.action).toBe('HOLD_FOR_HUMAN');
      if (unavail.action === 'HOLD_FOR_HUMAN') {
        expect(unavail.consumeRepairBudget).toBe(false);
        expect(unavail.reason).toBe('CHECKER_UNAVAILABLE');
      }
    });
  });
});
