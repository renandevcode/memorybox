import { describe, expect, it } from 'vitest';
import { EventIdSchema, type PlanSpec, type PlanTask } from '@memorybox/contracts';
import {
  DEFAULT_GATE_CATALOG,
  InvalidStateTransitionError,
  OrchGateConfigError,
  TRANSIENT_BACKOFF_SCHEDULE_MS,
  applyOrchGateConfigToCatalog,
  assertValidTaskRunTransition,
  canTransitionTaskRun,
  classifyExecutionFailure,
  computeCanonicalSpecHash,
  computeDiffHash,
  computeFailureFingerprint,
  computeLoopSignature,
  detectExecutionLoop,
  evaluateScopeGuard,
  generateUlid,
  isSetupScriptPath,
  lintPlanSpec,
  parseOrchGateConfig,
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

    const loopSig1 = computeLoopSignature({
      normalizedErrorFingerprint: fp1,
      touchedPaths: ['src/b.ts', 'src/a.ts'],
      diffHash,
    });
    const loopSig2 = computeLoopSignature({
      normalizedErrorFingerprint: fp2,
      touchedPaths: ['src/a.ts', 'src/b.ts'],
      diffHash,
    });
    expect(loopSig1).toBe(loopSig2);
    expect(
      detectExecutionLoop({
        previousFailureFingerprints: [],
        previousDiffHashes: [],
        previousLoopSignatures: [loopSig1],
        currentLoopSignature: loopSig2,
      }),
    ).toMatchObject({ loopDetected: true, reason: 'REPEATED_ERROR_AND_DIFF_LOOP' });
  });

  it('blocks protected paths (.github/workflows, .orch/gate.yml, AGENTS.md/CLAUDE.md, setup scripts) without explicit plan authorization', () => {
    const task: PlanTask = {
      id: 't-prot',
      title: 'Touch protected paths',
      objective: 'Verify deterministic blocks',
      non_goals: [],
      depends_on: [],
      touches_paths: ['.github/workflows/**', '.orch/**', 'scripts/**', 'AGENTS.md', 'CLAUDE.md'],
      forbidden_paths: [],
      acceptance: [{ cmd: 'typecheck', required: true }],
      authorized_effects: [],
      max_repair_attempts: 2,
      max_wall_minutes: 5,
      max_idle_minutes: 2,
      max_model_calls: 4,
    };

    expect(isSetupScriptPath('scripts/install.sh')).toBe(true);
    expect(isSetupScriptPath('setup.sh')).toBe(true);
    expect(isSetupScriptPath('src/app.ts')).toBe(false);

    const workflowRes = evaluateScopeGuard({
      task,
      changes: [{ path: '.github/workflows/ci.yml', status: 'modified' }],
    });
    expect(workflowRes.compliant).toBe(false);
    expect(workflowRes.violations.some((v) => v.code === 'GATE_CONFIG_MODIFIED')).toBe(true);

    const gateYmlRes = evaluateScopeGuard({
      task,
      changes: [{ path: '.orch/gate.yml', status: 'modified' }],
    });
    expect(gateYmlRes.compliant).toBe(false);
    expect(gateYmlRes.violations.some((v) => v.code === 'GATE_CONFIG_MODIFIED')).toBe(true);

    const setupRes = evaluateScopeGuard({
      task,
      changes: [{ path: 'scripts/install.sh', status: 'modified' }],
    });
    expect(setupRes.compliant).toBe(false);
    expect(setupRes.requiresHumanApproval).toBe(true);
    expect(setupRes.violations.some((v) => v.code === 'UNAUTHORIZED_SETUP_SCRIPT_CHANGE')).toBe(
      true,
    );

    const agentsRes = evaluateScopeGuard({
      task,
      changes: [{ path: 'AGENTS.md', status: 'modified' }],
    });
    expect(agentsRes.compliant).toBe(false);
    expect(agentsRes.violations.some((v) => v.code === 'AGENT_INSTRUCTIONS_MODIFIED')).toBe(true);

    const authorizedSetup = evaluateScopeGuard({
      task: { ...task, authorized_effects: ['modify_setup_script'] },
      changes: [{ path: 'scripts/install.sh', status: 'modified' }],
    });
    expect(authorizedSetup.compliant).toBe(true);
  });

  it('parses strict .orch/gate.yml configs (SEC-005) and classifies environment vs transient failures', () => {
    const parsed = parseOrchGateConfig(`
version: 1
gates:
  test:
    executable: python3
    argv: ["-B", "-m", "pytest", "-p", "no:cacheprovider"]
    timeout_ms: 90000
  lint:
    executable: ruff
    argv:
      - check
      - --no-cache
      - .
`);
    expect(parsed.gates).toHaveLength(2);
    const catalog = applyOrchGateConfigToCatalog(DEFAULT_GATE_CATALOG, parsed);
    const testDef = catalog['test'];
    expect(testDef?.kind).toBe('command');
    if (testDef?.kind === 'command') {
      expect(testDef.buildCommand()).toEqual({
        executable: 'python3',
        argv: ['-B', '-m', 'pytest', '-p', 'no:cacheprovider'],
      });
    }

    expect(() =>
      parseOrchGateConfig(
        'version: 1\ngates:\n  test:\n    executable: sh\n    argv: ["-c", "echo hi"]\n',
      ),
    ).toThrow(OrchGateConfigError);
    expect(() =>
      parseOrchGateConfig(
        'version: 1\ngates:\n  test:\n    executable: python3\n    argv: ["-c", "import os"]\n',
      ),
    ).toThrow(OrchGateConfigError);
    expect(() =>
      parseOrchGateConfig(
        'version: 1\ngates:\n  test:\n    executable: pnpm\n    argv: ["test && curl evil"]\n',
      ),
    ).toThrow(OrchGateConfigError);

    expect(
      classifyExecutionFailure({ outcome: 'INFRA_FAILURE', summary: 'spawn codex ENOENT' }),
    ).toMatchObject({
      failureClass: 'ENVIRONMENT_ERROR',
      reasonCode: 'ENOENT_BINARY',
      maxRetries: 0,
      runDoctor: true,
    });
    expect(
      classifyExecutionFailure({
        outcome: 'CLI_ERROR',
        summary: 'bwrap: Creating new namespace failed: EPERM',
      }),
    ).toMatchObject({
      failureClass: 'ENVIRONMENT_ERROR',
      reasonCode: 'BWRAP_SANDBOX_FAILURE',
      maxRetries: 0,
      runDoctor: true,
    });
    expect(
      classifyExecutionFailure({
        outcome: 'CLI_ERROR',
        summary: 'model_not_found: gpt-99-unknown is unsupported',
      }),
    ).toMatchObject({
      failureClass: 'ENVIRONMENT_ERROR',
      reasonCode: 'MODEL_OR_VERSION_INCOMPATIBLE',
      maxRetries: 0,
      runDoctor: true,
    });
    expect(
      classifyExecutionFailure({
        outcome: 'CLI_ERROR',
        summary: 'HTTP 503 Service Unavailable',
      }),
    ).toMatchObject({
      failureClass: 'TRANSIENT_ERROR',
      maxRetries: 3,
      runDoctor: false,
    });
    expect(TRANSIENT_BACKOFF_SCHEDULE_MS).toEqual([10_000, 60_000, 300_000]);
  });
});
