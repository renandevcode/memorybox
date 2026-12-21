import { describe, expect, it } from 'vitest';
import { EventIdSchema, type PlanSpec } from '@memorybox/contracts';
import {
  InvalidStateTransitionError,
  assertValidTaskRunTransition,
  canTransitionTaskRun,
  computeCanonicalSpecHash,
  computeDiffHash,
  computeFailureFingerprint,
  detectExecutionLoop,
  evaluateScopeGuard,
  generateUlid,
  lintPlanSpec,
} from '../src/index.js';

function makeValidPlan(overrides?: Partial<PlanSpec>): PlanSpec {
  return {
    schema_version: 1,
    plan_id: 'plan-demo-1',
    version: 1,
    repo_path: '/tmp/repo',
    base_ref: 'main',
    base_sha: 'a'.repeat(40),
    constraints: [
      {
        id: 'c-1',
        authority: 'policy',
        text: 'No any in production code',
      },
    ],
    authorized_effects: [],
    tasks: [
      {
        id: 'task-a',
        title: 'Add helper',
        objective: 'Implement pure helper function',
        non_goals: ['Do not edit CLI'],
        depends_on: [],
        touches_paths: ['packages/demo/src/**', 'packages/demo/tests/**'],
        forbidden_paths: ['packages/daemon/**'],
        acceptance: [{ cmd: 'typecheck', required: true }],
        authorized_effects: [],
        max_repair_attempts: 3,
        max_wall_minutes: 15,
        max_idle_minutes: 5,
        max_model_calls: 6,
      },
    ],
    ...overrides,
  };
}

describe('@memorybox/orch-core', () => {
  it('generates monotonic ULIDs compatible with @memorybox/contracts EventIdSchema', () => {
    const a = generateUlid();
    const b = generateUlid();
    expect(EventIdSchema.safeParse(a).success).toBe(true);
    expect(EventIdSchema.safeParse(b).success).toBe(true);
    expect(b > a).toBe(true);
  });

  it('enforces strict state machine transitions by default and allows P1A opt-in direct integration', () => {
    expect(canTransitionTaskRun('QUEUED', 'CLAIMED')).toBe(true);
    expect(canTransitionTaskRun('GATE_RUNNING', 'REVIEWING')).toBe(true);
    expect(canTransitionTaskRun('GATE_RUNNING', 'INTEGRATING')).toBe(false);
    expect(
      canTransitionTaskRun('GATE_RUNNING', 'INTEGRATING', { allowDirectIntegration: true }),
    ).toBe(true);
    expect(canTransitionTaskRun('APPROVED', 'QUEUED')).toBe(false);
    expect(() => assertValidTaskRunTransition('GATE_RUNNING', 'INTEGRATING')).toThrow(
      InvalidStateTransitionError,
    );
  });

  it('lints valid PlanSpec, computes canonical spec_hash, and sorts DAG topologically', () => {
    const plan = makeValidPlan({
      tasks: [
        {
          ...makeValidPlan().tasks[0]!,
          id: 'task-b',
          depends_on: ['task-a'],
        },
        {
          ...makeValidPlan().tasks[0]!,
          id: 'task-a',
          depends_on: [],
        },
      ],
    });

    const result = lintPlanSpec(plan);
    expect(result.valid).toBe(true);
    expect(result.topological_order).toEqual(['task-a', 'task-b']);
    expect(result.spec_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(result.spec_hash).toBe(computeCanonicalSpecHash(result.plan!));
  });

  it('rejects dependency cycles, unregistered gate_ids, overlapping paths, and risk downgrades', () => {
    const baseTask = makeValidPlan().tasks[0]!;

    // Cycle
    const cyclic = lintPlanSpec(
      makeValidPlan({
        tasks: [
          { ...baseTask, id: 't1', depends_on: ['t2'] },
          { ...baseTask, id: 't2', depends_on: ['t1'] },
        ],
      }),
    );
    expect(cyclic.valid).toBe(false);
    expect(cyclic.errors.some((e) => e.code === 'DEPENDENCY_CYCLE')).toBe(true);

    // Unknown gate_id (SEC-005)
    const unknownGate = lintPlanSpec(
      makeValidPlan({
        tasks: [{ ...baseTask, acceptance: [{ cmd: 'rm_rf_everything', required: true }] }],
      }),
    );
    expect(unknownGate.valid).toBe(false);
    expect(unknownGate.errors.some((e) => e.code === 'UNKNOWN_GATE_ID')).toBe(true);

    // Overlapping touches_paths & forbidden_paths
    const overlap = lintPlanSpec(
      makeValidPlan({
        tasks: [
          {
            ...baseTask,
            touches_paths: ['packages/demo/src/auth.ts'],
            forbidden_paths: ['packages/demo/src/**'],
          },
        ],
      }),
    );
    expect(overlap.valid).toBe(false);
    expect(overlap.errors.some((e) => e.code === 'TOUCHES_FORBIDDEN_OVERLAP')).toBe(true);

    // risk_override cannot downgrade derived risk (auth path -> derived Level 3)
    const downgrade = lintPlanSpec(
      makeValidPlan({
        tasks: [
          {
            ...baseTask,
            touches_paths: ['packages/demo/src/auth/login.ts'],
            risk_override: 1,
          },
        ],
      }),
    );
    expect(downgrade.valid).toBe(false);
    expect(downgrade.errors.some((e) => e.code === 'RISK_DOWNGRADE_FORBIDDEN')).toBe(true);

    // risk_override CAN elevate risk
    const elevate = lintPlanSpec(
      makeValidPlan({
        tasks: [{ ...baseTask, risk_override: 3 }],
      }),
    );
    expect(elevate.valid).toBe(true);
    expect(elevate.task_risks[0]?.effective_risk_level).toBe(3);
  });

  it('enforces SEC-005 scope_guard: allows new tests, blocks editing protected tests, gate config, or forbidden paths', () => {
    const task = makeValidPlan().tasks[0]!;

    // Adding a NEW test file inside touches_paths is permitted
    const newTestResult = evaluateScopeGuard({
      task,
      changes: [
        { path: 'packages/demo/src/helper.ts', status: 'added' },
        { path: 'packages/demo/tests/helper.test.ts', status: 'added' },
      ],
    });
    expect(newTestResult.compliant).toBe(true);
    expect(newTestResult.requiresHumanApproval).toBe(false);

    // Modifying an EXISTING test file is blocked Level 3 unless authorized
    const modifiedTestResult = evaluateScopeGuard({
      task,
      changes: [{ path: 'packages/demo/tests/existing.test.ts', status: 'modified' }],
    });
    expect(modifiedTestResult.compliant).toBe(false);
    expect(modifiedTestResult.requiresHumanApproval).toBe(true);
    expect(modifiedTestResult.violations.some((v) => v.code === 'PROTECTED_TEST_MODIFIED')).toBe(
      true,
    );

    // Touching forbidden_paths is blocked Level 3
    const forbiddenResult = evaluateScopeGuard({
      task,
      changes: [{ path: 'packages/daemon/src/server.ts', status: 'modified' }],
    });
    expect(forbiddenResult.compliant).toBe(false);
    expect(forbiddenResult.requiresHumanApproval).toBe(true);
    expect(forbiddenResult.violations.some((v) => v.code === 'FORBIDDEN_PATH_TOUCHED')).toBe(true);

    // Editing gate config (even if inside touches_paths) is blocked Level 3 without modify_gate_config
    const gateConfigTask = {
      ...task,
      touches_paths: ['eslint.config.mjs'],
    };
    const gateConfigResult = evaluateScopeGuard({
      task: gateConfigTask,
      changes: [{ path: 'eslint.config.mjs', status: 'modified' }],
    });
    expect(gateConfigResult.compliant).toBe(false);
    expect(gateConfigResult.requiresHumanApproval).toBe(true);
    expect(gateConfigResult.violations.some((v) => v.code === 'GATE_CONFIG_MODIFIED')).toBe(true);
  });

  it('detects repeated failure fingerprints and identical diff loops', () => {
    const fp1 = computeFailureFingerprint(
      'typecheck',
      1,
      '2026-12-21T10:00:00Z /tmp/run-1/file.ts Error TS2322 in 42ms',
    );
    const fp2 = computeFailureFingerprint(
      'typecheck',
      1,
      '2026-12-21T10:05:12Z /tmp/run-99/file.ts Error TS2322 in 99ms',
    );
    expect(fp1).toBe(fp2);

    const diffHash = computeDiffHash('diff --git a/x b/x\n+hello\n');
    expect(
      detectExecutionLoop({
        previousFailureFingerprints: [fp1],
        currentFailureFingerprint: fp2,
        previousDiffHashes: [],
        currentDiffHash: diffHash,
      }),
    ).toMatchObject({ loopDetected: true, reason: 'REPEATED_FAILURE_FINGERPRINT' });

    expect(
      detectExecutionLoop({
        previousFailureFingerprints: [],
        currentFailureFingerprint: fp1,
        previousDiffHashes: [diffHash],
        currentDiffHash: diffHash,
      }),
    ).toMatchObject({ loopDetected: true, reason: 'IDENTICAL_DIFF_LOOP' });
  });
});
