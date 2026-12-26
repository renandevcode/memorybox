import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PlanSpec } from '@memorybox/contracts';
import { lintPlanSpec } from '@memorybox/orch-core';
import { OrchestratorRepository, openOrchestratorDb } from '@memorybox/orch-persistence';
import {
  HUMAN_CARD_STATUSES,
  buildWatchSnapshot,
  cardStatusToHumanPtBr,
  formatProgressBar,
} from '../src/index.js';

function makeFiveCardPlan(planId = 'plan-watch-demo'): PlanSpec {
  return {
    schema_version: 1,
    plan_id: planId,
    version: 1,
    repo_path: '/tmp/meu-app',
    base_ref: 'main',
    base_sha: 'a'.repeat(40),
    constraints: [],
    authorized_effects: [],
    tasks: [1, 2, 3, 4, 5].map((n) => ({
      id: `c${n}`,
      title: `Card número ${n}`,
      objective: `Implementar parte ${n}`,
      non_goals: [],
      depends_on: n === 1 ? [] : [`c${n - 1}`],
      touches_paths: [`src/f${n}.ts`],
      forbidden_paths: [],
      acceptance: [{ cmd: 'file_exists', args: { path: `src/f${n}.ts` }, required: true }],
      authorized_effects: [],
      max_repair_attempts: 2,
      max_wall_minutes: 10,
      max_idle_minutes: 5,
      max_model_calls: 6,
    })),
  };
}

describe('Phase 2.2-C — deterministic watch snapshot & PT-BR templates', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('maps all 6 human card statuses and renders exact progress bar [██░░░] 2/5 cards (40%)', () => {
    expect(HUMAN_CARD_STATUSES).toEqual([
      'a fazer',
      'fazendo',
      'verificando',
      'pronto',
      'esperando',
      'precisa de você',
    ]);
    expect(cardStatusToHumanPtBr('todo')).toBe('a fazer');
    expect(cardStatusToHumanPtBr('running')).toBe('fazendo');
    expect(cardStatusToHumanPtBr('verifying')).toBe('verificando');
    expect(cardStatusToHumanPtBr('done')).toBe('pronto');
    expect(cardStatusToHumanPtBr('waiting')).toBe('esperando');
    expect(cardStatusToHumanPtBr('blocked')).toBe('precisa de você');
    expect(formatProgressBar(2, 5)).toEqual({
      percent: 40,
      bar: '[██░░░] 2/5 cards (40%)',
    });
  });

  it('renders live progress, active Maker/model, last signal, loop alert, quota wait, and clear action lines deterministically', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-watch-'));
    tempDirs.push(dir);
    const handle = openOrchestratorDb({ dbPath: path.join(dir, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const lint = lintPlanSpec(makeFiveCardPlan());
      const imported = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks);
      const [r1, r2, r3] = imported.runs;

      // Mark #1 and #2 done (2/5 = 40%)
      for (const r of [r1!, r2!]) {
        const { lease } = repo.acquireLease({ runId: r.run_id, holderId: 'h1' });
        repo.transitionTaskRun({
          runId: r.run_id,
          toState: 'PREPARING',
          expectedFencingToken: lease.fencing_token,
          eventType: 'run.started',
        });
        repo.transitionTaskRun({
          runId: r.run_id,
          toState: 'EXECUTING',
          expectedFencingToken: lease.fencing_token,
          eventType: 'attempt.started',
        });
        repo.transitionTaskRun({
          runId: r.run_id,
          toState: 'GATE_RUNNING',
          expectedFencingToken: lease.fencing_token,
          eventType: 'gate.started',
        });
        repo.transitionTaskRun({
          runId: r.run_id,
          toState: 'INTEGRATING',
          expectedFencingToken: lease.fencing_token,
          transitionOptions: { allowDirectIntegration: true },
          eventType: 'integration.started',
        });
        repo.transitionTaskRun({
          runId: r.run_id,
          toState: 'APPROVED',
          expectedFencingToken: lease.fencing_token,
          eventType: 'integration.finished',
          updates: { integrated_commit: 'b'.repeat(40) },
        });
      }

      // Mark #3 actively EXECUTING with Maker Codex
      const { lease: lease3 } = repo.acquireLease({ runId: r3!.run_id, holderId: 'h1' });
      const att3 = repo.createAttempt({
        runId: r3!.run_id,
        role: 'maker',
        expectedFencingToken: lease3.fencing_token,
      });
      repo.transitionTaskRun({
        runId: r3!.run_id,
        toState: 'PREPARING',
        expectedFencingToken: lease3.fencing_token,
        eventType: 'run.started',
      });
      repo.transitionTaskRun({
        runId: r3!.run_id,
        toState: 'EXECUTING',
        expectedFencingToken: lease3.fencing_token,
        eventType: 'attempt.started',
      });
      repo.recordExecutionSpawned({
        attemptId: att3.attempt_id,
        runId: r3!.run_id,
        provider: 'openai',
        model: 'gpt-5.3-codex',
        modelIdentity: {
          adapter: 'codex',
          model_provider: 'openai',
          model_id: 'gpt-5.3-codex',
          quota_pool_id: 'openai:codex',
          identity_verified: true,
        },
        billingMode: 'subscription',
        pid: null,
        pgid: null,
        procStartTime: null,
      });

      const nowMs = Date.now() + 12_000;
      const runningSnap = buildWatchSnapshot(repo, { planId: 'plan-watch-demo', nowMs });
      expect(runningSnap.progress.bar).toBe('[██░░░] 2/5 cards (40%)');
      expect(runningSnap.active_card).toMatchObject({
        card_number: 3,
        human_status: 'fazendo',
        role: 'maker',
      });
      expect(runningSnap.text).toContain('[██░░░] 2/5 cards (40%)');
      expect(runningSnap.text).toContain('▶ #3 Card número 3 (fazendo)');
      expect(runningSnap.text).toContain('Maker: Codex (gpt-5.3-codex)');
      expect(runningSnap.text).toContain('último sinal há');
      expect(runningSnap.text).toContain('Cards: ✓ #1  ✓ #2  ▶ #3  · #4  · #5');
      expect(runningSnap.action_line).toBe('Você não precisa fazer nada.');
      expect(runningSnap.short_line).toContain('[██░░░] 2/5 cards (40%)');
      expect(runningSnap.short_line).toContain('Você não precisa fazer nada.');

      // Transition #3 to BLOCKED_ON_HUMAN with loop detection -> shows loop alert + "Preciso de você"
      repo.transitionTaskRun({
        runId: r3!.run_id,
        toState: 'GATE_RUNNING',
        expectedFencingToken: lease3.fencing_token,
        eventType: 'gate.started',
      });
      repo.transitionTaskRun({
        runId: r3!.run_id,
        toState: 'BLOCKED_ON_HUMAN',
        expectedFencingToken: lease3.fencing_token,
        eventType: 'loop.detected',
        updates: {
          blocked_reason: 'REPEATED_ERROR_AND_DIFF_LOOP: identical failure twice',
        },
      });
      const blockedSnap = buildWatchSnapshot(repo, { planId: 'plan-watch-demo', nowMs });
      expect(blockedSnap.loop_alert).toContain('Card #3');
      expect(blockedSnap.text).toContain('⚠ Alerta de loop:');
      expect(blockedSnap.action_line).toMatch(/^Preciso de você: card #3/);
      expect(blockedSnap.text).not.toContain('BLOCKED_ON_HUMAN');

      // Now test WAITING_CAPACITY with known quota resume timestamp -> "Esperando cota até HH:MM."
      const lintWait = lintPlanSpec({
        ...makeFiveCardPlan('plan-wait-quota'),
        tasks: [makeFiveCardPlan().tasks[0]!],
      });
      const waitRun = repo.importPlan(lintWait.plan!, lintWait.spec_hash!, lintWait.task_risks)
        .runs[0]!;
      repo.transitionTaskRun({
        runId: waitRun.run_id,
        toState: 'WAITING_CAPACITY',
        eventType: 'workers.waiting_capacity',
        updates: { capacity_resume_state: 'QUEUED' },
      });
      const resumeIso = '2026-12-24T06:30:00.000Z';
      handle.db
        .prepare(
          `INSERT INTO provider_health (provider, status, consecutive_failures, last_error_kind, last_error_at, resume_at, updated_at)
           VALUES ('quota-pool:openai', 'COOLDOWN', 1, 'QUOTA_EXHAUSTED', ?, ?, ?)`,
        )
        .run('2026-12-24T05:00:00.000Z', resumeIso, '2026-12-24T05:00:00.000Z');

      const waitingSnap = buildWatchSnapshot(repo, {
        planId: 'plan-wait-quota',
        nowMs: Date.parse('2026-12-24T05:30:00.000Z'),
        timeZone: 'UTC',
      });
      expect(waitingSnap.action_line).toBe('Esperando cota até 06:30.');
    } finally {
      handle.close();
    }
  });

  it('detects DAG deadlock when #1 is skipped (CANCELLED) and all remaining todo cards depend on it directly or transitively', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-watch-deadlock-'));
    tempDirs.push(dir);
    const handle = openOrchestratorDb({ dbPath: path.join(dir, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const deadlockPlan: PlanSpec = {
        schema_version: 1,
        plan_id: 'plan-dag-deadlock',
        version: 1,
        repo_path: '/tmp/meu-app',
        base_ref: 'main',
        base_sha: 'a'.repeat(40),
        constraints: [],
        authorized_effects: [],
        tasks: [
          {
            id: '#1',
            title: 'Base JSON',
            objective: 'Base',
            non_goals: [],
            depends_on: [],
            touches_paths: ['foco.py'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'test', required: true }],
            authorized_effects: [],
            max_repair_attempts: 2,
            max_wall_minutes: 10,
            max_idle_minutes: 5,
            max_model_calls: 6,
          },
          {
            id: '#2',
            title: 'Resumo',
            objective: 'Depende de #1',
            non_goals: [],
            depends_on: ['#1'],
            touches_paths: ['foco.py'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'test', required: true }],
            authorized_effects: [],
            max_repair_attempts: 2,
            max_wall_minutes: 10,
            max_idle_minutes: 5,
            max_model_calls: 6,
          },
          {
            id: '#3',
            title: 'Exportar CSV',
            objective: 'Depende transitivamente via #2',
            non_goals: [],
            depends_on: ['#2'],
            touches_paths: ['foco.py'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'test', required: true }],
            authorized_effects: [],
            max_repair_attempts: 2,
            max_wall_minutes: 10,
            max_idle_minutes: 5,
            max_model_calls: 6,
          },
        ],
      };

      const lint = lintPlanSpec(deadlockPlan);
      const imported = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks);
      const r1 = imported.runs[0]!;
      repo.transitionTaskRun({
        runId: r1.run_id,
        toState: 'BLOCKED_ON_HUMAN',
        eventType: 'workers.ineligible',
        updates: { blocked_reason: 'No permitted Maker with an eligible exogenous Checker' },
      });
      repo.skipBlockedCardCas({
        runId: r1.run_id,
        requestedBy: 'telegram:1001',
        humanMessageId: '36',
      });

      const snap = buildWatchSnapshot(repo, { planId: 'plan-dag-deadlock' });
      expect(snap.cards_strip).toBe('⊘ #1  · #2  · #3');
      expect(snap.active_card).toBeNull();
      expect(snap.action_line).toMatch(/^Preciso de você:.*travado por dependência/);
      expect(snap.action_line).toContain('#2, #3');
      expect(snap.action_line).toContain('#1');
      expect(snap.action_line).not.toContain('Você não precisa fazer nada.');
      expect(snap.text).not.toContain('Você não precisa fazer nada.');
      expect(snap.text).not.toContain('Atual: ▶ #2');

      // When an independent runnable card #4 exists, watch selects #4 instead of deadlocked #2
      const partialPlan: PlanSpec = {
        ...deadlockPlan,
        plan_id: 'plan-dag-partial',
        tasks: [
          ...deadlockPlan.tasks,
          {
            id: '#4',
            title: 'Card independente',
            objective: 'Sem dependência de #1',
            non_goals: [],
            depends_on: [],
            touches_paths: ['README.md'],
            forbidden_paths: [],
            acceptance: [{ cmd: 'test', required: true }],
            authorized_effects: [],
            max_repair_attempts: 2,
            max_wall_minutes: 10,
            max_idle_minutes: 5,
            max_model_calls: 6,
          },
        ],
      };
      const lintPartial = lintPlanSpec(partialPlan);
      const importedPartial = repo.importPlan(
        lintPartial.plan!,
        lintPartial.spec_hash!,
        lintPartial.task_risks,
      );
      repo.transitionTaskRun({
        runId: importedPartial.runs[0]!.run_id,
        toState: 'BLOCKED_ON_HUMAN',
        eventType: 'workers.ineligible',
        updates: { blocked_reason: 'No permitted Maker' },
      });
      repo.skipBlockedCardCas({
        runId: importedPartial.runs[0]!.run_id,
        requestedBy: 'telegram:1001',
        humanMessageId: '37',
      });

      const partialSnap = buildWatchSnapshot(repo, { planId: 'plan-dag-partial' });
      expect(partialSnap.active_card?.card_number).toBe(4);
      expect(partialSnap.action_line).toBe('Você não precisa fazer nada.');
    } finally {
      handle.close();
    }
  });

  it('surfaces attempt counter (tentativa N/M) and explicit retry warning on Atual: and action_line after recent CLI_ERROR failures', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-watch-retries-'));
    tempDirs.push(dir);
    const handle = openOrchestratorDb({ dbPath: path.join(dir, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const lint = lintPlanSpec({
        ...makeFiveCardPlan('plan-retry-visibility'),
        tasks: [makeFiveCardPlan().tasks[0]!],
      });
      const run = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks).runs[0]!;
      const { lease } = repo.acquireLease({ runId: run.run_id, holderId: 'h-retry' });
      repo.transitionTaskRun({
        runId: run.run_id,
        toState: 'PREPARING',
        expectedFencingToken: lease.fencing_token,
        eventType: 'run.started',
      });

      for (let i = 1; i <= 2; i += 1) {
        const att = repo.createAttempt({
          runId: run.run_id,
          role: 'maker',
          expectedFencingToken: lease.fencing_token,
        });
        const exec = repo.recordExecutionSpawned({
          attemptId: att.attempt_id,
          runId: run.run_id,
          provider: 'agy',
          model: 'gemini-4-neon-medium',
          modelIdentity: {
            adapter: 'agy',
            model_provider: 'google',
            model_id: 'gemini-4-neon-medium',
            quota_pool_id: 'google:agy:gemini',
            identity_verified: true,
          },
          billingMode: 'subscription',
          pid: null,
          pgid: null,
          procStartTime: null,
        });
        repo.recordExecutionFinished({
          executionId: exec.execution_id,
          status: 'INFRA_FAILURE',
          exitCode: 1,
          signal: null,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          durationMs: 1000,
          stdoutPath: null,
          stderrPath: null,
          summary: 'CLI_ERROR failure',
          outcome: 'CLI_ERROR',
          repairCount: 0,
          capacityWaitMs: 0,
        });
        repo.finishAttempt({
          attemptId: att.attempt_id,
          status: 'FAILED',
          countedAgainstRepair: false,
        });
      }

      const att3 = repo.createAttempt({
        runId: run.run_id,
        role: 'maker',
        expectedFencingToken: lease.fencing_token,
      });
      repo.transitionTaskRun({
        runId: run.run_id,
        toState: 'EXECUTING',
        expectedFencingToken: lease.fencing_token,
        eventType: 'attempt.started',
        updates: { model_calls_used: 3 },
      });
      repo.recordExecutionSpawned({
        attemptId: att3.attempt_id,
        runId: run.run_id,
        provider: 'agy',
        model: 'gemini-4-neon-medium',
        modelIdentity: {
          adapter: 'agy',
          model_provider: 'google',
          model_id: 'gemini-4-neon-medium',
          quota_pool_id: 'google:agy:gemini',
          identity_verified: true,
        },
        billingMode: 'subscription',
        pid: null,
        pgid: null,
        procStartTime: null,
      });

      const snap = buildWatchSnapshot(repo, { planId: 'plan-retry-visibility' });
      expect(snap.active_card).toMatchObject({
        card_number: 1,
        attempt_number: 3,
        max_attempts: 6,
        failed_attempts: 2,
        last_error_kind: 'CLI_ERROR',
        retrying_after_failure: true,
      });
      expect(snap.text).toContain('tentativa 3/6');
      expect(snap.text).toContain('⚠ retry em andamento (2 falha(s): CLI_ERROR)');
      expect(snap.action_line).toContain('em retry (CLI_ERROR)');
      expect(snap.action_line).not.toContain('Você não precisa fazer nada.');
      expect(snap.short_line).not.toContain('Você não precisa fazer nada.');

      // Once the current attempt advances to GATE_RUNNING, REVIEWING, or INTEGRATING,
      // retrying_after_failure must clear so normal verification is not labeled as a retry.
      for (const nextState of ['GATE_RUNNING', 'REVIEWING', 'INTEGRATING'] as const) {
        repo.transitionTaskRun({
          runId: run.run_id,
          toState: nextState,
          expectedFencingToken: lease.fencing_token,
          eventType: `test.enter_${nextState.toLowerCase()}`,
        });
        const verifyingSnap = buildWatchSnapshot(repo, { planId: 'plan-retry-visibility' });
        expect(verifyingSnap.active_card?.retrying_after_failure).toBe(false);
        expect(verifyingSnap.text).not.toContain('⚠ retry em andamento');
        expect(verifyingSnap.action_line).toBe('Você não precisa fazer nada.');
      }
    } finally {
      handle.close();
    }
  });

  it('distinguishes INFRA_FAILURE cooldown from quota exhaustion in WAITING_CAPACITY (never shows "Esperando cota")', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-watch-infra-cooldown-'));
    tempDirs.push(dir);
    const handle = openOrchestratorDb({ dbPath: path.join(dir, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const lint = lintPlanSpec({
        ...makeFiveCardPlan('plan-infra-cooldown'),
        tasks: [makeFiveCardPlan().tasks[0]!],
      });
      const run = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks).runs[0]!;
      const { lease } = repo.acquireLease({ runId: run.run_id, holderId: 'h1' });
      const att = repo.createAttempt({
        runId: run.run_id,
        role: 'maker',
        expectedFencingToken: lease.fencing_token,
      });
      const exec = repo.recordExecutionSpawned({
        attemptId: att.attempt_id,
        runId: run.run_id,
        provider: 'agy',
        model: 'gemini-4-neon-medium',
        modelIdentity: {
          adapter: 'agy',
          model_provider: 'google',
          model_id: 'gemini-4-neon-medium',
          quota_pool_id: 'google:agy:gemini',
          identity_verified: true,
        },
        billingMode: 'subscription',
        pid: null,
        pgid: null,
        procStartTime: null,
      });
      repo.recordExecutionFinished({
        executionId: exec.execution_id,
        status: 'INFRA_FAILURE',
        exitCode: 0,
        signal: null,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        durationMs: 6800,
        stdoutPath: null,
        stderrPath: null,
        summary: 'agy JSON response field was empty',
        outcome: 'INFRA_FAILURE',
        repairCount: 0,
        capacityWaitMs: 0,
      });
      repo.finishAttempt({
        attemptId: att.attempt_id,
        status: 'FAILED',
        countedAgainstRepair: false,
      });
      repo.releaseLease(run.run_id, lease.fencing_token);
      repo.markRunRecovering(run.run_id, 'maker_infra_failure');
      repo.transitionTaskRun({
        runId: run.run_id,
        toState: 'RETRY_QUEUED',
        eventType: 'attempt.maker_cli_error_failover',
      });
      repo.transitionTaskRun({
        runId: run.run_id,
        toState: 'WAITING_CAPACITY',
        eventType: 'workers.waiting_capacity',
        updates: { capacity_resume_state: 'RETRY_QUEUED' },
      });

      const resumeIso = '2026-12-24T07:35:00.000Z';
      handle.db
        .prepare(
          `INSERT INTO provider_health (provider, status, consecutive_failures, last_error_kind, last_error_at, resume_at, updated_at)
           VALUES ('quota-pool:google:agy:gemini', 'COOLDOWN', 4, 'INFRA_FAILURE', ?, ?, ?)`,
        )
        .run('2026-12-24T07:30:00.000Z', resumeIso, '2026-12-24T07:30:00.000Z');

      const snap = buildWatchSnapshot(repo, {
        planId: 'plan-infra-cooldown',
        nowMs: Date.parse('2026-12-24T07:31:00.000Z'),
        timeZone: 'UTC',
      });
      expect(snap.quota_resume_at).toBeNull();
      expect(snap.action_line).toBe(
        'Atenção: aguardando cooldown após falha (INFRA_FAILURE) até 07:35 — 1 falha(s) recente(s).',
      );
      expect(snap.action_line).not.toContain('Esperando cota');
    } finally {
      handle.close();
    }
  });
});
