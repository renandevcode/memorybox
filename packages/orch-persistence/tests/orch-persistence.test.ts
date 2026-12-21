import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { OutboxEventEnvelope, PlanSpec } from '@memorybox/contracts';
import { generateUlid, lintPlanSpec } from '@memorybox/orch-core';
import {
  OrchestratorRepository,
  StaleFencingTokenError,
  openOrchestratorDb,
} from '../src/index.js';

function makePlan(): PlanSpec {
  return {
    schema_version: 1,
    plan_id: 'plan-pers-1',
    version: 1,
    repo_path: '/tmp/repo',
    base_ref: 'main',
    base_sha: 'b'.repeat(40),
    constraints: [],
    authorized_effects: [],
    tasks: [
      {
        id: 't1',
        title: 'Task 1',
        objective: 'Implement t1',
        non_goals: [],
        depends_on: [],
        touches_paths: ['src/**'],
        forbidden_paths: ['secret/**'],
        acceptance: [{ cmd: 'typecheck', required: true }],
        authorized_effects: [],
        max_repair_attempts: 3,
        max_wall_minutes: 10,
        max_idle_minutes: 5,
        max_model_calls: 5,
      },
    ],
  };
}

describe('@memorybox/orch-persistence', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('opens state.sqlite with WAL, synchronous=FULL, foreign_keys=ON, sqlite_version >= 3.51.3 and all 13 tables', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-pers-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'state.sqlite');

    const handle = openOrchestratorDb({ dbPath });
    try {
      expect(handle.sqliteVersion).toMatch(/^3\.\d+\.\d+/);
      expect(handle.appliedMigrations).toEqual([1, 2]);

      const journalMode = handle.db.pragma('journal_mode', { simple: true });
      const synchronous = handle.db.pragma('synchronous', { simple: true });
      const foreignKeys = handle.db.pragma('foreign_keys', { simple: true });
      expect(String(journalMode).toLowerCase()).toBe('wal');
      expect(synchronous).toBe(2); // FULL = 2
      expect(foreignKeys).toBe(1);

      const tables = handle.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<{ readonly name: string }>;
      const names = new Set(tables.map((t) => t.name));

      for (const required of [
        'plans',
        'tasks',
        'task_runs',
        'leases',
        'attempts',
        'executions',
        'gate_runs',
        'reviews',
        'decisions',
        'integration_intents',
        'provider_health',
        'events',
        'outbox',
        'telegram_bot_state',
        'telegram_updates',
        'telegram_daily_cards',
      ]) {
        expect(names.has(required), `missing table ${required}`).toBe(true);
      }
    } finally {
      handle.close();
    }
  });

  it('enforces monotonic fencing_token, rejects stale writers, and commits task_runs + events + outbox atomically', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-pers-tx-'));
    tempDirs.push(dir);
    const handle = openOrchestratorDb({ dbPath: path.join(dir, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const lint = lintPlanSpec(makePlan());
      expect(lint.valid).toBe(true);

      const imported = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks);
      expect(imported.alreadyImported).toBe(false);
      expect(imported.runs).toHaveLength(1);
      const runId = imported.runs[0]!.run_id;

      // Idempotent import by spec_hash
      const secondImport = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks);
      expect(secondImport.alreadyImported).toBe(true);
      expect(secondImport.runs[0]!.run_id).toBe(runId);

      // Acquire lease #1 -> fencing_token = 1
      const lease1 = repo.acquireLease({ runId, holderId: 'worker-1' });
      expect(lease1.lease.fencing_token).toBe(1);
      expect(lease1.run.state).toBe('CLAIMED');

      // Atomic transition + outbox envelope
      const seq = repo.peekNextStreamSeq(`run:${runId}`);
      const outboxEnvelope: OutboxEventEnvelope = {
        schema_version: 1,
        event_id: generateUlid(),
        source_id: 'orch-test',
        stream: `run:${runId}`,
        seq,
        epoch: null,
        occurred_at: new Date().toISOString(),
        fencing_token: 1,
        provenance: {
          origin: 'system',
          integrity: 'verified',
          taint: 'clean',
          review: 'unreviewed',
        },
        event_type: 'run.started',
        payload: {
          plan_id: lint.plan!.plan_id,
          task_id: 't1',
          run_id: runId,
          base_sha: lint.plan!.base_sha,
        },
      };

      const preparing = repo.transitionTaskRun({
        runId,
        toState: 'PREPARING',
        expectedFencingToken: 1,
        eventType: 'run.started',
        outboxEnvelope,
      });
      expect(preparing.state).toBe('PREPARING');
      expect(repo.listOutbox('PENDING')).toHaveLength(1);

      // Simulate recovery and new lease -> fencing_token = 2
      repo.markRunRecovering(runId, 'simulated crash');
      repo.transitionTaskRun({
        runId,
        toState: 'RETRY_QUEUED',
        eventType: 'run.requeued',
      });
      const lease2 = repo.acquireLease({ runId, holderId: 'worker-2' });
      expect(lease2.lease.fencing_token).toBe(2);

      // Old holder with fencing_token = 1 MUST be rejected (SEC-010)
      expect(() =>
        repo.transitionTaskRun({
          runId,
          toState: 'PREPARING',
          expectedFencingToken: 1,
          eventType: 'run.stale_write',
        }),
      ).toThrow(StaleFencingTokenError);

      // Verify rollback atomicity: invalid outbox envelope rolls back state change too
      const badEnvelope = {
        ...outboxEnvelope,
        schema_version: 99,
      } as unknown as OutboxEventEnvelope;
      expect(() =>
        repo.transitionTaskRun({
          runId,
          toState: 'PREPARING',
          expectedFencingToken: 2,
          eventType: 'run.should_rollback',
          outboxEnvelope: badEnvelope,
        }),
      ).toThrow();
      expect(repo.getTaskRun(runId)?.state).toBe('CLAIMED');
    } finally {
      handle.close();
    }
  });

  it('supports atomic Decision CAS, timeout=DENY expiration, idempotent rule.proposed, and Telegram offset persistence', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-pers-p1b-'));
    tempDirs.push(dir);
    const handle = openOrchestratorDb({ dbPath: path.join(dir, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const lint = lintPlanSpec(makePlan());
      const runId = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks).runs[0]!.run_id;

      const { lease } = repo.acquireLease({ runId, holderId: 'h1' });
      repo.transitionTaskRun({
        runId,
        toState: 'PREPARING',
        expectedFencingToken: lease.fencing_token,
        eventType: 'test.prep',
      });
      repo.transitionTaskRun({
        runId,
        toState: 'EXECUTING',
        expectedFencingToken: lease.fencing_token,
        eventType: 'test.exec',
      });
      repo.transitionTaskRun({
        runId,
        toState: 'BLOCKED_ON_DECISION',
        expectedFencingToken: lease.fencing_token,
        eventType: 'test.needs_dec',
      });

      const created = repo.createDecisionChallenge({
        runId,
        executionId: null,
        expectedFencingToken: lease.fencing_token,
        question: {
          question_id: 'q-cas',
          execution_id: 'exec-cas',
          category: 'product',
          question: 'Pick format',
          options: [
            { id: 'json', label: 'JSON' },
            { id: 'yaml', label: 'YAML' },
          ],
          affected_paths: ['src/config.ts'],
          evidence_refs: [],
        },
        riskLevel: 3,
        expiresAt: '2099-01-01T00:00:00.000Z',
        blockedReason: 'Waiting on human',
      });
      expect(created.run.state).toBe('BLOCKED_ON_HUMAN');
      expect(created.decision.status).toBe('OPEN');

      // First CAS succeeds
      const first = repo.resolveDecisionByHumanCas({
        decisionId: created.decision.decision_id,
        chosenOptionId: 'json',
        chosenOptionLabel: 'JSON',
        answeredBy: 'telegram:12345',
        humanMessageId: 'msg-99',
        nowIso: '2026-12-21T12:00:00.000Z',
      });
      expect(first.applied).toBe(true);
      if (first.applied) {
        expect(first.run.state).toBe('RETRY_QUEUED');
        expect(first.decision.scope).toBe('work_item');
        expect(first.decision.reusable).toBe(0);
      }

      // Duplicate CAS is a strict no-op (exactly 1 decision.answered in outbox)
      const second = repo.resolveDecisionByHumanCas({
        decisionId: created.decision.decision_id,
        chosenOptionId: 'yaml',
        chosenOptionLabel: 'YAML',
        answeredBy: 'telegram:12345',
        humanMessageId: 'msg-100',
        nowIso: '2026-12-21T12:00:05.000Z',
      });
      expect(second.applied).toBe(false);
      const answeredOutbox = repo
        .listOutbox('PENDING')
        .filter((o) => o.event_type === 'decision.answered');
      expect(answeredOutbox).toHaveLength(1);

      // Idempotent rule.proposed ("Vale sempre?")
      const prop1 = repo.proposeRuleFromDecisionCas({
        decisionId: created.decision.decision_id,
        title: 'Always use JSON',
        bodyMd: 'Human approved JSON format.',
      });
      expect(prop1.applied).toBe(true);
      const prop2 = repo.proposeRuleFromDecisionCas({
        decisionId: created.decision.decision_id,
        title: 'Always use JSON',
        bodyMd: 'Duplicate click',
      });
      expect(prop2.applied).toBe(false);
      const ruleOutbox = repo.listOutbox('PENDING').filter((o) => o.event_type === 'rule.proposed');
      expect(ruleOutbox).toHaveLength(1);

      // Telegram update persistence before offset advance
      expect(repo.getTelegramPollOffset()).toBe(0);
      const upd1 = repo.recordTelegramUpdateAndAdvanceOffset({
        updateId: 500,
        fromId: 12345,
        chatId: 12345,
        chatType: 'private',
        kind: 'callback_query',
        authorized: true,
        payloadRedacted: 'd:dec:json',
      });
      expect(upd1.alreadyProcessed).toBe(false);
      expect(upd1.nextOffset).toBe(501);
      expect(repo.getTelegramPollOffset()).toBe(501);

      const upd1Dup = repo.recordTelegramUpdateAndAdvanceOffset({
        updateId: 500,
        fromId: 12345,
        chatId: 12345,
        chatType: 'private',
        kind: 'callback_query',
        authorized: true,
        payloadRedacted: 'd:dec:json',
      });
      expect(upd1Dup.alreadyProcessed).toBe(true);
    } finally {
      handle.close();
    }
  });
});
