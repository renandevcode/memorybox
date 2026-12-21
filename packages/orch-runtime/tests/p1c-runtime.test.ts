import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { EventReceipt, OutboxEventEnvelope, PlanSpec } from '@memorybox/contracts';
import { generateUlid, lintPlanSpec } from '@memorybox/orch-core';
import { OrchestratorRepository, openOrchestratorDb } from '@memorybox/orch-persistence';
import {
  ForbiddenUdsCapabilityError,
  OutboxDrainer,
  PlanSubmissionService,
  formatMorningDigestCli,
  generateMorningDigest,
  runShadowConsultation,
  type ShadowArchitectPort,
} from '../src/index.js';

interface FakeUdsRequest {
  readonly id: string;
  readonly token: string;
  readonly method: string;
  readonly params: OutboxEventEnvelope;
}

async function startFakeMemoryBoxUdsServer(
  socketPath: string,
  handler: (req: FakeUdsRequest) => EventReceipt,
): Promise<{
  readonly received: FakeUdsRequest[];
  readonly close: () => Promise<void>;
}> {
  const received: FakeUdsRequest[] = [];
  const server = net.createServer((socket) => {
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const idx = buffer.indexOf('\n');
      if (idx === -1) return;
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      const req = JSON.parse(line) as FakeUdsRequest;
      received.push(req);
      const receipt = handler(req);
      socket.end(`${JSON.stringify({ id: req.id, ok: true, result: receipt })}\n`);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });

  return {
    received,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function makeSamplePlan(planId = 'plan-p1c-runtime'): PlanSpec {
  return {
    schema_version: 1,
    plan_id: planId,
    version: 1,
    repo_path: '/tmp/repo-p1c',
    base_ref: 'main',
    base_sha: 'a'.repeat(40),
    constraints: [],
    authorized_effects: [],
    tasks: [
      {
        id: 't1',
        title: 'Task 1',
        objective: 'Implement change',
        non_goals: [],
        depends_on: [],
        touches_paths: ['packages/a/src/index.ts', 'packages/b/src/index.ts'],
        forbidden_paths: [],
        acceptance: [{ cmd: 'typecheck', required: true }],
        authorized_effects: [],
        max_repair_attempts: 2,
        max_wall_minutes: 10,
        max_idle_minutes: 5,
        max_model_calls: 4,
      },
    ],
  };
}

function enqueueTestOutboxEvent(
  repo: OrchestratorRepository,
  runId: string,
  eventId: string = generateUlid(),
): string {
  const stream = `run:${runId}`;
  const seq = repo.peekNextStreamSeq(stream);
  const envelope: OutboxEventEnvelope = {
    schema_version: 1,
    event_id: eventId,
    source_id: 'orch-p1c-test',
    stream,
    seq,
    epoch: null,
    occurred_at: new Date().toISOString(),
    fencing_token: 1,
    provenance: {
      origin: 'system',
      integrity: 'verified',
      taint: 'clean',
      review: 'unreviewed',
      channel: 'uds_orchestrator',
    },
    event_type: 'gate.finished',
    payload: {
      gate_id: 'typecheck',
      execution_id: 'exec-1',
      status: 'passed',
      exit_code: 0,
      duration_ms: 120,
      failure_fingerprints: [],
    },
  };
  repo.recordGateRun({
    runId,
    attemptId: repo.listAttempts(runId)[0]!.attempt_id,
    gateId: 'typecheck',
    status: 'passed',
    exitCode: 0,
    durationMs: 120,
    outputRedacted: 'ok',
    outboxEnvelope: envelope,
  });
  return eventId;
}

describe('P1C orch-runtime: OutboxDrainer (UDS), ShadowResolver, Digest, PlanSubmissionService', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects forbidden capabilities (facts:activate) on OutboxDrainer initialization', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-uds-cap-'));
    tempDirs.push(dir);
    const handle = openOrchestratorDb({ dbPath: path.join(dir, 'state.sqlite') });
    try {
      const repo = new OrchestratorRepository(handle.db);
      expect(
        () =>
          new OutboxDrainer({
            repo,
            socketPath: path.join(dir, 'daemon.sock'),
            token: 'tok_orch_restricted',
            capabilities: ['events:append', 'facts:activate'],
          }),
      ).toThrow(ForbiddenUdsCapabilityError);
    } finally {
      handle.close();
    }
  });

  it('drains outbox over real UDS: offline -> FAILED_RETRYABLE with backoff -> online -> accepted, duplicate, rejected', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-uds-drain-'));
    tempDirs.push(dir);
    const socketPath = path.join(dir, 'daemon.sock');
    const handle = openOrchestratorDb({ dbPath: path.join(dir, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const lint = lintPlanSpec(makeSamplePlan());
      const runId = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks).runs[0]!.run_id;
      const { lease } = repo.acquireLease({ runId, holderId: 'w1' });
      repo.createAttempt({ runId, role: 'maker', expectedFencingToken: lease.fencing_token });

      const evAccept = enqueueTestOutboxEvent(repo, runId);
      const evDup = enqueueTestOutboxEvent(repo, runId);
      const evReject = enqueueTestOutboxEvent(repo, runId);

      const drainer = new OutboxDrainer({
        repo,
        socketPath,
        token: 'tok_orch_scoped',
        capabilities: ['events:append'],
        baseBackoffMs: 1_000,
        maxBackoffMs: 10_000,
      });

      // 1. Daemon OFFLINE (socket missing) -> NEVER throws, marks FAILED_RETRYABLE (ADR-005)
      const t0 = '2026-12-21T12:00:00.000Z';
      const offlineReport = await drainer.drainOnce({ nowIso: t0 });
      expect(offlineReport.offline).toBe(true);
      expect(offlineReport.retryable).toBe(3);
      expect(offlineReport.sent).toBe(0);
      expect(repo.listOutbox('FAILED_RETRYABLE')).toHaveLength(3);

      // Before backoff elapses, nothing is due yet
      const earlyReport = await drainer.drainOnce({ nowIso: '2026-12-21T12:00:00.500Z' });
      expect(earlyReport.attempted).toBe(0);

      // 2. Start fake Memory Box UDS server -> returns accepted, duplicate, rejected
      let seq = 10;
      const server = await startFakeMemoryBoxUdsServer(socketPath, (req) => {
        expect(req.method).toBe('events.append');
        expect(req.token).toBe('tok_orch_scoped');
        if (req.params.event_id === evAccept) {
          seq += 1;
          return {
            schema_version: 1,
            event_id: evAccept,
            status: 'accepted',
            persisted_sequence: seq,
            projected_sequence: seq,
          };
        }
        if (req.params.event_id === evDup) {
          return {
            schema_version: 1,
            event_id: evDup,
            status: 'duplicate',
            persisted_sequence: seq,
            projected_sequence: seq,
          };
        }
        return {
          schema_version: 1,
          event_id: evReject,
          status: 'rejected',
          persisted_sequence: seq,
          projected_sequence: seq,
          reason: 'Rejected by test policy',
        };
      });

      try {
        // After backoff elapses -> drains all 3!
        const onlineReport = await drainer.drainOnce({ nowIso: '2026-12-21T12:00:05.000Z' });
        expect(onlineReport.offline).toBe(false);
        expect(onlineReport.attempted).toBe(3);
        expect(onlineReport.sent).toBe(2);
        expect(onlineReport.accepted).toBe(1);
        expect(onlineReport.duplicate).toBe(1);
        expect(onlineReport.permanent).toBe(1);
        expect(server.received).toHaveLength(3);

        expect(repo.listOutbox('SENT')).toHaveLength(2);
        expect(repo.listOutbox('FAILED_PERMANENT')).toHaveLength(1);
        expect(repo.listOutbox('FAILED_RETRYABLE')).toHaveLength(0);
      } finally {
        await server.close();
      }
    } finally {
      handle.close();
    }
  });

  it('enforces SEC-002 in PlanSubmissionService (validate -> requestApproval -> approve -> submit)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-plan-sub-'));
    tempDirs.push(dir);
    const handle = openOrchestratorDb({ dbPath: path.join(dir, 'state.sqlite') });

    try {
      const repo = new OrchestratorRepository(handle.db);
      const service = new PlanSubmissionService({ repo });
      const plan = makeSamplePlan('plan-sec002');

      const validated = service.validate(plan);
      expect(validated.valid).toBe(true);

      const req = service.requestApproval(plan, {
        requiredChannel: 'interactive_verified',
        nowIso: '2026-12-21T12:00:00.000Z',
      });
      expect(req.challenge.target_type).toBe('plan');
      expect(req.challenge.content_hash).toBe(validated.spec_hash);

      // Submit BEFORE approval -> rejected (SEC-002)
      expect(() =>
        service.submit(plan, {
          challengeId: req.challenge.challenge_id,
          nowIso: '2026-12-21T12:01:00.000Z',
        }),
      ).toThrow(/SEC-002/);

      // Approve challenge out-of-band
      const approved = service.approveChallenge({
        challengeId: req.challenge.challenge_id,
        approvedBy: 'owner:cli',
        humanMessageId: 'msg-approve-1',
        nowIso: '2026-12-21T12:02:00.000Z',
      });
      expect(approved.applied).toBe(true);

      // Tampering with plan after approval changes spec_hash -> rejected!
      const tampered = { ...plan, version: 2 };
      expect(() =>
        service.submit(tampered, {
          challengeId: req.challenge.challenge_id,
          nowIso: '2026-12-21T12:03:00.000Z',
        }),
      ).toThrow(/spec_hash mismatch/);

      // Exact approved plan -> succeeds!
      const submitted = service.submit(plan, {
        challengeId: req.challenge.challenge_id,
        nowIso: '2026-12-21T12:03:00.000Z',
      });
      expect(submitted.plan.status).toBe('APPROVED');
      expect(submitted.runs).toHaveLength(1);
    } finally {
      handle.close();
    }
  });

  it('validates citations & file existence in runShadowConsultation and formats redacted Morning Digest', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-shadow-digest-'));
    tempDirs.push(dir);
    const worktreeDir = path.join(dir, 'wt');
    await fs.mkdir(path.join(worktreeDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(worktreeDir, 'src', 'real.ts'), 'export const x = 1;\n', 'utf8');

    const handle = openOrchestratorDb({ dbPath: path.join(dir, 'state.sqlite') });
    try {
      const repo = new OrchestratorRepository(handle.db);
      const plan = makeSamplePlan('plan-shd-dig');
      const lint = lintPlanSpec(plan);
      const run = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks).runs[0]!;
      const { lease } = repo.acquireLease({ runId: run.run_id, holderId: 'h1' });
      repo.transitionTaskRun({
        runId: run.run_id,
        toState: 'PREPARING',
        expectedFencingToken: lease.fencing_token,
        eventType: 't.p',
      });
      repo.transitionTaskRun({
        runId: run.run_id,
        toState: 'EXECUTING',
        expectedFencingToken: lease.fencing_token,
        eventType: 't.e',
      });
      repo.transitionTaskRun({
        runId: run.run_id,
        toState: 'BLOCKED_ON_DECISION',
        expectedFencingToken: lease.fencing_token,
        eventType: 't.d',
      });
      const question = {
        question_id: 'q-lvl2',
        execution_id: 'exec-1',
        category: 'architecture' as const,
        question: 'Use adapter A or B?',
        options: [
          { id: 'opt_a', label: 'Adapter A' },
          { id: 'opt_b', label: 'Adapter B' },
        ],
        affected_paths: ['src/real.ts'],
        evidence_refs: [],
      };
      const { decision } = repo.createDecisionChallenge({
        runId: run.run_id,
        executionId: 'exec-1',
        expectedFencingToken: lease.fencing_token,
        question,
        riskLevel: 2,
        expiresAt: '2099-01-01T00:00:00.000Z',
        blockedReason: 'ghp_1234567890abcdef1234567890abcdef1234 token leaked in reason',
      });

      // Level 3 must NEVER invoke shadow architect
      const architect: ShadowArchitectPort = {
        name: 'test-shadow',
        provider: 'codex',
        model: 'gpt-5',
        consult: async () => ({
          provider: 'codex',
          model: 'gpt-5',
          recommendedOptionId: 'opt_a',
          recommendedRiskLevel: 2,
          abstained: false,
          rationale: 'Keep secret ghp_1234567890abcdef1234567890abcdef1234 redacted',
          citations: ['fact:01JTEST123', 'src/real.ts:1'],
          latencyMs: 15,
        }),
      };

      const skippedLevel3 = await runShadowConsultation({
        repo,
        architect,
        plan: lint.plan!,
        task: lint.plan!.tasks[0]!,
        runId: run.run_id,
        decisionId: decision.decision_id,
        question,
        riskLevel: 3,
        worktreePath: worktreeDir,
        approvedDecisions: [],
      });
      expect(skippedLevel3).toBeNull();

      // Level 2 invokes shadow architect, validates file:line existence, and redacts secret
      const rec = await runShadowConsultation({
        repo,
        architect,
        plan: lint.plan!,
        task: lint.plan!.tasks[0]!,
        runId: run.run_id,
        decisionId: decision.decision_id,
        question,
        riskLevel: 2,
        worktreePath: worktreeDir,
        approvedDecisions: [],
      });
      expect(rec).not.toBeNull();
      expect(rec!.citations_valid).toBe(1);
      expect(rec!.rationale_redacted).not.toContain('ghp_1234567890');

      const digest = generateMorningDigest(repo, { planId: 'plan-shd-dig' });
      expect(digest.summary.blocked_on_human).toBe(1);
      expect(digest.shadow_audit.total).toBe(1);
      expect(digest.shadow_audit.valid_citations).toBe(1);

      const cliText = formatMorningDigestCli(digest);
      expect(cliText).toContain('Morning Digest (plan=plan-shd-dig)');
      expect(cliText).not.toContain('ghp_1234567890');
    } finally {
      handle.close();
    }
  });
});
