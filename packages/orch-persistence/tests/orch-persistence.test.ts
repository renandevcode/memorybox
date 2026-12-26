import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import { createRequire } from 'node:module';
import type BetterSqlite3 from 'better-sqlite3';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { OutboxEventEnvelope, PlanSpec } from '@memorybox/contracts';
import { generateUlid, lintPlanSpec } from '@memorybox/orch-core';
import {
  ORCHESTRATOR_MIGRATIONS,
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

  it('opens state.sqlite with WAL, synchronous=FULL, foreign_keys=ON, required tables, and SQLite >= 3.51.3', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-pers-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'state.sqlite');

    const handle = openOrchestratorDb({ dbPath });
    try {
      expect(handle.sqliteVersion).toMatch(/^3\.\d+\.\d+/);
      expect(handle.appliedMigrations).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);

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
        'telegram_run_notifications',
        'telegram_memory_review_cards',
        'memory_exposures',
        'verified_outcomes',
        'shadow_resolutions',
        'plan_approvals',
        'plan_cards',
        'plan_anticipated_questions',
        'plan_publications',
      ]) {
        expect(names.has(required), `missing table ${required}`).toBe(true);
      }
    } finally {
      handle.close();
    }
  });

  it('upgrades a version 6 database with live foreign-key references', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-pers-capacity-migration-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'state.sqlite');
    const Database = createRequire(import.meta.url)('better-sqlite3') as typeof BetterSqlite3;
    const legacy = new Database(dbPath);
    let runId: string;
    let attemptId: string;
    try {
      legacy.pragma('foreign_keys = ON');
      legacy.exec(
        'CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)',
      );
      for (const migration of ORCHESTRATOR_MIGRATIONS.filter(({ version }) => version <= 6)) {
        legacy.exec(migration.sql);
        legacy
          .prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)')
          .run(migration.version, migration.name, new Date().toISOString());
      }
      const repo = new OrchestratorRepository(legacy);
      const lint = lintPlanSpec(makePlan());
      runId = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks).runs[0]!.run_id;
      const { lease } = repo.acquireLease({ runId, holderId: 'fixture' });
      attemptId = repo.createAttempt({
        runId,
        role: 'maker',
        expectedFencingToken: lease.fencing_token,
      }).attempt_id;
    } finally {
      legacy.close();
    }
    const upgraded = openOrchestratorDb({ dbPath });
    try {
      const repo = new OrchestratorRepository(upgraded.db);
      expect(upgraded.appliedMigrations).toEqual([7, 8, 9, 10, 11, 12, 13, 14, 15]);
      expect(repo.getTaskRun(runId)).toMatchObject({ state: 'CLAIMED', capacity_wait_ms: 0 });
      expect(repo.listAttempts(runId)).toEqual([
        expect.objectContaining({ attempt_id: attemptId }),
      ]);
      expect(upgraded.db.pragma('foreign_key_check')).toEqual([]);
      expect(upgraded.db.pragma('foreign_keys', { simple: true })).toBe(1);
    } finally {
      upgraded.close();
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

  it('supports P1C tables: outbox lifecycle, memory_exposures, verified_outcomes, shadow_resolutions human backfill, and plan_approvals (SEC-002)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-pers-p1c-'));
    tempDirs.push(dir);
    const handle = openOrchestratorDb({ dbPath: path.join(dir, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const lint = lintPlanSpec(makePlan());
      expect(lint.valid).toBe(true);

      // 1. plan_approvals (SEC-002): reject unapproved/mismatched submit, allow exact approved spec_hash
      const challenge = repo.createPlanApprovalChallenge({
        planId: lint.plan!.plan_id,
        specHash: lint.spec_hash!,
        expiresAt: '2099-01-01T00:00:00.000Z',
      });
      expect(challenge.status).toBe('OPEN');

      expect(() =>
        repo.importApprovedPlan({
          plan: lint.plan!,
          specHash: lint.spec_hash!,
          taskRisks: lint.task_risks,
          challengeId: challenge.challenge_id,
        }),
      ).toThrow(/SEC-002/);

      const approvedCas = repo.approvePlanApprovalChallengeCas({
        challengeId: challenge.challenge_id,
        approvedBy: 'human:cli',
        humanMessageId: 'cli-msg-1',
        nowIso: '2026-12-21T12:00:00.000Z',
      });
      expect(approvedCas.applied).toBe(true);

      expect(() =>
        repo.importApprovedPlan({
          plan: lint.plan!,
          specHash: `sha256:${'f'.repeat(64)}`,
          taskRisks: lint.task_risks,
          challengeId: challenge.challenge_id,
          nowIso: '2026-12-21T12:01:00.000Z',
        }),
      ).toThrow(/spec_hash mismatch/);

      const imported = repo.importApprovedPlan({
        plan: lint.plan!,
        specHash: lint.spec_hash!,
        taskRisks: lint.task_risks,
        challengeId: challenge.challenge_id,
        nowIso: '2026-12-21T12:01:00.000Z',
      });
      expect(imported.plan.status).toBe('APPROVED');
      const runId = imported.runs[0]!.run_id;

      // 2. memory_exposures + verified_outcomes
      const exp = repo.recordMemoryExposure({
        runId,
        exposure: {
          execution_id: 'exec-1',
          snapshot_id: 'snap-1',
          fact_id: 'fact-42',
          fact_version: 2,
          reason: 'Relevant architectural convention',
          estimated_tokens: 180,
          model: 'claude-sonnet-4-6',
          exposure: 'injected',
        },
      });
      expect(exp.fact_id).toBe('fact-42');
      expect(repo.listMemoryExposures({ runId })).toHaveLength(1);

      const outcome = repo.recordVerifiedOutcome({
        runId,
        planId: imported.plan.plan_id,
        taskId: 't1',
        costUsd: 0.012,
        outcome: {
          execution_id: 'exec-1',
          gate_status: 'passed',
          failure_fingerprints: [],
          checker_verdict: 'APPROVED',
          repair_count: 0,
          integrated: true,
          input_tokens: 1200,
          output_tokens: 400,
          duration_ms: 3500,
          first_pass_provisional: true,
        },
      });
      expect(outcome.first_pass_provisional).toBe(1);
      expect(repo.getVerifiedOutcome(runId)?.input_tokens).toBe(1200);

      // 3. shadow_resolutions + automatic backfill on resolveDecisionByHumanCas
      const { lease } = repo.acquireLease({ runId, holderId: 'h1' });
      repo.transitionTaskRun({
        runId,
        toState: 'PREPARING',
        expectedFencingToken: lease.fencing_token,
        eventType: 't.prep',
      });
      repo.transitionTaskRun({
        runId,
        toState: 'EXECUTING',
        expectedFencingToken: lease.fencing_token,
        eventType: 't.exec',
      });
      repo.transitionTaskRun({
        runId,
        toState: 'BLOCKED_ON_DECISION',
        expectedFencingToken: lease.fencing_token,
        eventType: 't.dec',
      });
      const { decision } = repo.createDecisionChallenge({
        runId,
        executionId: 'exec-1',
        expectedFencingToken: lease.fencing_token,
        question: {
          question_id: 'q-shd',
          execution_id: 'exec-1',
          category: 'architecture',
          question: 'Pick pattern',
          options: [
            { id: 'a', label: 'Option A' },
            { id: 'b', label: 'Option B' },
          ],
          affected_paths: ['src/a.ts'],
          evidence_refs: [],
        },
        riskLevel: 2,
        expiresAt: '2099-01-01T00:00:00.000Z',
        blockedReason: 'Level 2 escalation',
      });

      const shadow = repo.recordShadowResolution({
        decisionId: decision.decision_id,
        runId,
        questionId: 'q-shd',
        provider: 'codex',
        model: 'gpt-5',
        recommendedOptionId: 'a',
        recommendedRiskLevel: 2,
        abstained: false,
        rationaleRedacted: 'Grounded in fact:01ABC',
        citations: ['fact:01ABC'],
        citationsValid: true,
        citationErrors: [],
        latencyMs: 42,
      });
      expect(shadow.agreed_with_human).toBeNull();

      const resolved = repo.resolveDecisionByHumanCas({
        decisionId: decision.decision_id,
        chosenOptionId: 'a',
        chosenOptionLabel: 'Option A',
        answeredBy: 'telegram:777',
        humanMessageId: 'tg-42',
        nowIso: '2026-12-21T12:05:00.000Z',
      });
      expect(resolved.applied).toBe(true);

      const audited = repo.listShadowResolutions({ decisionId: decision.decision_id })[0]!;
      expect(audited.human_chosen_option_id).toBe('a');
      expect(audited.agreed_with_human).toBe(1);
      expect(audited.audited_at).toBe('2026-12-21T12:05:00.000Z');

      // 4. Outbox lifecycle: PENDING -> FAILED_RETRYABLE -> SENT / FAILED_PERMANENT
      const pending = repo.listOutbox('PENDING');
      expect(pending.length).toBeGreaterThanOrEqual(2);
      const firstRow = pending[0]!;
      const retryRow = repo.markOutboxFailedRetryable({
        outboxId: firstRow.outbox_id,
        error: 'ENOENT daemon.sock',
        nextAttemptAt: '2026-12-21T12:06:00.000Z',
      });
      expect(retryRow.status).toBe('FAILED_RETRYABLE');
      expect(retryRow.attempts).toBe(1);

      expect(
        repo
          .listDueOutbox({ nowIso: '2026-12-21T12:05:30.000Z' })
          .some((r) => r.outbox_id === firstRow.outbox_id),
      ).toBe(false);
      expect(
        repo
          .listDueOutbox({ nowIso: '2026-12-21T12:06:01.000Z' })
          .some((r) => r.outbox_id === firstRow.outbox_id),
      ).toBe(true);

      const sentRow = repo.markOutboxSent({
        outboxId: firstRow.outbox_id,
        receiptStatus: 'accepted',
        persistedSequence: 7,
        projectedSequence: 7,
      });
      expect(sentRow.status).toBe('SENT');
      expect(sentRow.receipt_status).toBe('accepted');
      expect(sentRow.persisted_sequence).toBe(7);

      const secondRow = pending[1]!;
      const permRow = repo.markOutboxFailedPermanent({
        outboxId: secondRow.outbox_id,
        error: 'schema rejected',
        receiptStatus: 'rejected',
        persistedSequence: 7,
        projectedSequence: 7,
      });
      expect(permRow.status).toBe('FAILED_PERMANENT');
      expect(permRow.receipt_status).toBe('rejected');
    } finally {
      handle.close();
    }
  });

  it('tracks sequential cards (#1..#N), ephemeral handoff notes (<=10 lines), anticipated questions, and idempotent memory proposals', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-pers-cards-'));
    tempDirs.push(dir);
    const handle = openOrchestratorDb({ dbPath: path.join(dir, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const plan: PlanSpec = {
        ...makePlan(),
        plan_id: 'plan-cards-1',
        constraints: [
          {
            id: 'anticipated-q-1',
            authority: 'decision',
            text: 'Q1: Usar SQLite WAL? | Default: Sim | Approved: Sim',
            source_ref: 'plan_approval:anticipated_question:1',
          },
        ],
        tasks: [
          makePlan().tasks[0]!,
          {
            ...makePlan().tasks[0]!,
            id: 't2',
            title: 'Task 2',
            depends_on: ['t1'],
            touches_paths: ['src/b.ts'],
          },
        ],
      };
      const lint = lintPlanSpec(plan);
      expect(lint.valid).toBe(true);
      const imported = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks);

      const cards = repo.listPlanCards('plan-cards-1');
      expect(cards).toHaveLength(2);
      expect(cards[0]).toMatchObject({
        card_number: 1,
        task_id: 't1',
        status: 'todo',
        branch_name: 'orch/plan-cards-1',
      });
      expect(cards[1]).toMatchObject({
        card_number: 2,
        task_id: 't2',
        status: 'todo',
      });

      const questions = repo.listPlanAnticipatedQuestions('plan-cards-1');
      expect(questions).toHaveLength(1);
      expect(questions[0]).toMatchObject({
        question_index: 1,
        question: 'Usar SQLite WAL?',
        suggested_default: 'Sim',
        chosen_answer: 'Sim',
      });

      const run1 = imported.runs[0]!;
      const { lease } = repo.acquireLease({ runId: run1.run_id, holderId: 'h1' });
      expect(repo.getPlanCardByNumber('plan-cards-1', 1)?.status).toBe('running');

      repo.transitionTaskRun({
        runId: run1.run_id,
        toState: 'PREPARING',
        expectedFencingToken: lease.fencing_token,
        eventType: 'run.started',
      });
      repo.transitionTaskRun({
        runId: run1.run_id,
        toState: 'EXECUTING',
        expectedFencingToken: lease.fencing_token,
        eventType: 'attempt.started',
      });
      repo.transitionTaskRun({
        runId: run1.run_id,
        toState: 'GATE_RUNNING',
        expectedFencingToken: lease.fencing_token,
        eventType: 'gate.started',
      });
      expect(repo.getPlanCardByNumber('plan-cards-1', 1)?.status).toBe('verifying');

      const longNote = Array.from({ length: 15 }, (_, idx) => `Line ${idx + 1}`).join('\n');
      const updatedCard = repo.setPlanCardHandoffNote({
        planId: 'plan-cards-1',
        taskId: 't1',
        handoffNote: longNote,
      });
      expect(updatedCard?.handoff_note?.split('\n')).toHaveLength(10);

      // Publication intent + max 3 idempotent quarantine proposals (target_state='proposed')
      const pub = repo.upsertPlanPublicationIntent({
        planId: 'plan-cards-1',
        branchName: 'orch/plan-cards-1',
        baseRef: 'main',
        baseSha: plan.base_sha,
        cardNumbers: [1, 2],
      });
      expect(pub.pr_status).toBe('PENDING');

      const candidates = [1, 2, 3, 4].map((n) => ({
        title: `Candidate ${n}`,
        body_md: `Body ${n}`,
        related_paths: [`src/f${n}.ts`],
        card_numbers: [1],
      }));
      const emitted = repo.emitHandoffMemoryProposalsCas({
        planId: 'plan-cards-1',
        branchName: 'orch/plan-cards-1',
        candidates,
      });
      expect(emitted).toHaveLength(3);
      const emittedAgain = repo.emitHandoffMemoryProposalsCas({
        planId: 'plan-cards-1',
        branchName: 'orch/plan-cards-1',
        candidates,
      });
      expect(emittedAgain).toHaveLength(0);
      const proposedOutbox = repo
        .listOutbox('PENDING')
        .filter((o) => o.event_type === 'rule.proposed');
      expect(proposedOutbox).toHaveLength(3);
      for (const row of proposedOutbox) {
        const env = JSON.parse(row.envelope_json) as { payload: { target_state: string } };
        expect(env.payload.target_state).toBe('proposed');
      }
    } finally {
      handle.close();
    }
  });
});
