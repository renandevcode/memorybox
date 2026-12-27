import { describe, expect, it } from 'vitest';
import type { PlanSpec, WorkerQuestion } from '@memorybox/contracts';
import { classifyDecisionLevel } from '../src/index.js';

// SEC-005: a card running in parallel must never alter gate config, and a gate-config
// authorization granted to one card must not leak to a sibling card.

function task(id: string, touches: string[], authorized: string[] = []): PlanSpec['tasks'][number] {
  return {
    id,
    title: `Task ${id}`,
    objective: `Implement ${id}`,
    non_goals: [],
    depends_on: [],
    touches_paths: touches,
    forbidden_paths: [],
    acceptance: [{ cmd: 'typecheck', required: true }],
    authorized_effects: authorized,
    max_repair_attempts: 3,
    max_wall_minutes: 10,
    max_idle_minutes: 3,
    max_model_calls: 6,
  } as unknown as PlanSpec['tasks'][number];
}

function plan(tasks: PlanSpec['tasks'], planAuthorized: string[] = []): PlanSpec {
  return {
    schema_version: 1,
    plan_id: 'plan-sec005',
    version: 1,
    repo_path: '/tmp/repo',
    base_ref: 'main',
    base_sha: 'a'.repeat(40),
    constraints: [],
    authorized_effects: planAuthorized,
    tasks,
  } as unknown as PlanSpec;
}

function question(affected: string[]): WorkerQuestion {
  return {
    question_id: 'q-sec005',
    execution_id: 'exec-sec005',
    category: 'implementation',
    question: 'Should this card change the shared config?',
    options: [
      { id: 'yes', label: 'Yes', description: 'Change it' },
      { id: 'no', label: 'No', description: 'Leave it' },
    ],
    affected_paths: affected,
    evidence_refs: [],
  } as unknown as WorkerQuestion;
}

describe('SEC-005: parallel cards and gate config', () => {
  it('elevates a parallel card that touches tsconfig to Level 3 without authorization', () => {
    const cardA = task('A', ['packages/orch-core/src/**']);
    const cardB = task('B', ['packages/orch-core/**', 'tsconfig.json']);
    const p = plan([cardA, cardB]);
    const result = classifyDecisionLevel({
      question: question(['tsconfig.json']),
      plan: p,
      task: cardB,
      taskEffectiveRiskLevel: 1,
    });
    expect(result.level).toBe(3);
    expect(result.isSecurityCritical).toBe(true);
  });

  it('does not leak a gate-config authorization from one card to a parallel sibling card', () => {
    const cardA = task('A', ['tsconfig.json'], ['modify_gate_config']);
    const cardB = task('B', ['tsconfig.json']);
    const p = plan([cardA, cardB]);
    const forA = classifyDecisionLevel({
      question: question(['tsconfig.json']),
      plan: p,
      task: cardA,
      taskEffectiveRiskLevel: 1,
    });
    const forB = classifyDecisionLevel({
      question: question(['tsconfig.json']),
      plan: p,
      task: cardB,
      taskEffectiveRiskLevel: 1,
    });
    expect(forA.level).toBeLessThan(3);
    expect(forB.level).toBe(3);
  });
});
