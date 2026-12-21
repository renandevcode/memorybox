import { describe, expect, it } from 'vitest';
import { parseShadowCitation, validatePlan, validateShadowResolutionOutput } from '../src/index.js';

const BASE_SHA = '1111111111111111111111111111111111111111';

describe('P1C orch-core: shadow-validator & validatePlan', () => {
  it('accepts valid fact_id and repo-relative file:line citations', () => {
    const factRes = parseShadowCitation('fact:01JABCDEF0123456789ABCDEFG');
    expect(factRes.ok).toBe(true);
    if (factRes.ok) {
      expect(factRes.parsed.kind).toBe('fact_id');
      expect(factRes.parsed.factId).toBe('01JABCDEF0123456789ABCDEFG');
    }

    const fileRes = parseShadowCitation('packages/orch-core/src/shadow-validator.ts:42');
    expect(fileRes.ok).toBe(true);
    if (fileRes.ok) {
      expect(fileRes.parsed.kind).toBe('file_line');
      expect(fileRes.parsed.filePath).toBe('packages/orch-core/src/shadow-validator.ts');
      expect(fileRes.parsed.line).toBe(42);
    }
  });

  it('rejects self-citations, traversal paths, and invalid formats', () => {
    expect(parseShadowCitation('shadow:prev-01').ok).toBe(false);
    expect(parseShadowCitation('resolver:stage-b').ok).toBe(false);
    expect(parseShadowCitation('architect:self-1').ok).toBe(false);
    expect(parseShadowCitation('fact:shadow:123').ok).toBe(false);
    expect(parseShadowCitation('../etc/passwd:1').ok).toBe(false);
    expect(parseShadowCitation('.git/config:3').ok).toBe(false);
    expect(parseShadowCitation('src/index.ts:0').ok).toBe(false);
    expect(parseShadowCitation('ungrounded prose citation').ok).toBe(false);
  });

  it('validates non-abstained shadow output requiring valid option and >= 1 citation', () => {
    const valid = validateShadowResolutionOutput({
      currentRiskLevel: 2,
      abstained: false,
      recommendedOptionId: 'opt_a',
      recommendedRiskLevel: 2,
      validOptionIds: ['opt_a', 'opt_b'],
      citations: ['fact:dec_123', 'src/app.ts:10'],
    });
    expect(valid.valid).toBe(true);
    expect(valid.citationsValid).toBe(true);
    expect(valid.errors).toEqual([]);

    const missingCitation = validateShadowResolutionOutput({
      currentRiskLevel: 2,
      abstained: false,
      recommendedOptionId: 'opt_a',
      validOptionIds: ['opt_a', 'opt_b'],
      citations: [],
    });
    expect(missingCitation.valid).toBe(false);
    expect(missingCitation.citationsValid).toBe(false);

    const invalidOption = validateShadowResolutionOutput({
      currentRiskLevel: 2,
      abstained: false,
      recommendedOptionId: 'opt_unknown',
      validOptionIds: ['opt_a', 'opt_b'],
      citations: ['fact:dec_123'],
    });
    expect(invalidOption.valid).toBe(false);
  });

  it('rejects shadow risk_level downgrade and allows clean abstention', () => {
    const downgrade = validateShadowResolutionOutput({
      currentRiskLevel: 2,
      abstained: false,
      recommendedOptionId: 'opt_a',
      recommendedRiskLevel: 1,
      validOptionIds: ['opt_a', 'opt_b'],
      citations: ['fact:dec_123'],
    });
    expect(downgrade.valid).toBe(false);
    expect(downgrade.errors.some((e) => /downgrade/i.test(e))).toBe(true);

    const abstain = validateShadowResolutionOutput({
      currentRiskLevel: 2,
      abstained: true,
      recommendedOptionId: null,
      validOptionIds: ['opt_a', 'opt_b'],
      citations: [],
    });
    expect(abstain.valid).toBe(true);
    expect(abstain.citationsValid).toBe(true);
  });

  it('validatePlan returns canonical spec_hash, topological order and task risks', () => {
    const res = validatePlan({
      schema_version: 1,
      plan_id: 'plan-validate-test',
      version: 1,
      repo_path: '/tmp/repo',
      base_ref: 'main',
      base_sha: BASE_SHA,
      constraints: [],
      authorized_effects: [],
      tasks: [
        {
          id: 't1',
          title: 'Task 1',
          objective: 'Implement feature',
          non_goals: [],
          depends_on: [],
          touches_paths: ['src/a.ts'],
          forbidden_paths: ['package.json'],
          acceptance: [{ cmd: 'typecheck', required: true }],
          authorized_effects: [],
          max_repair_attempts: 2,
          max_wall_minutes: 10,
          max_idle_minutes: 5,
          max_model_calls: 4,
        },
      ],
    });
    expect(res.valid).toBe(true);
    expect(res.spec_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(res.topological_order).toEqual(['t1']);
    expect(res.task_risks).toHaveLength(1);
  });
});
