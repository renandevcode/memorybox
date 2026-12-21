import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  computeMemoryContentHash,
  generateUlid,
  type MemoryItem,
} from '../../packages/core/src/index.js';
import { MemoryBoxDaemon } from '../../packages/daemon/src/index.js';
import {
  OrchestratorRepository,
  openOrchestratorDb,
  type OrchestratorDbHandle,
} from '../../packages/orch-persistence/src/index.js';
import { OutboxDrainer, runShadowLearning } from '../../packages/orch-runtime/src/index.js';
import { afterEach, describe, expect, it } from 'vitest';
import { FP_A, FP_B, PLAIN_OUT, seedRun } from '../../packages/orch-runtime/tests/p4-seed.js';

const tempDirs: string[] = [];
const daemons: MemoryBoxDaemon[] = [];
const dbs: OrchestratorDbHandle[] = [];

afterEach(async () => {
  while (dbs.length > 0) dbs.pop()?.close();
  while (daemons.length > 0) await daemons.pop()?.stop();
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined) await fs.rm(d, { recursive: true, force: true });
  }
});

function seededOrch(rootDir: string, name: string, fp: string): OrchestratorRepository {
  const handle = openOrchestratorDb({
    dbPath: path.join(rootDir, name, 'state.sqlite'),
    skipDiskSpaceCheck: true,
  });
  dbs.push(handle);
  for (let i = 1; i <= 2; i += 1) {
    seedRun(handle.db, {
      runId: `${name}-run-${i}`,
      workItemId: `wi-${i}`,
      createdAt: `2026-12-0${i}T10:00:00.000Z`,
      failures: [{ fingerprint: fp, gateId: 'custom-gate', output: PLAIN_OUT }],
    });
  }
  return new OrchestratorRepository(handle.db);
}

describe('P4 E2E: shadow learning -> outbox -> real UDS daemon (quarantine + idempotent dedup)', () => {
  it('projects Tier 2 as proposed, and deduplicates equivalent proposed/active rules without retry loops', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-p4-e2e-'));
    tempDirs.push(rootDir);
    const runDir = path.join(rootDir, 'mb', 'run');
    await fs.mkdir(runDir, { recursive: true });
    const socketPath = path.join(runDir, 'daemon.sock');
    const daemon = new MemoryBoxDaemon({
      vaultDir: path.join(rootDir, 'mb', 'personal'),
      dbPath: path.join(rootDir, 'mb', 'index.sqlite'),
      socketPath,
      tokenStorePath: path.join(runDir, 'tokens.json'),
    });
    daemons.push(daemon);
    expect((await daemon.start()).ok).toBe(true);
    const tok = await daemon.tokenStore.issueToken({
      client_kind: 'orchestrator',
      user_id: 'orch-service',
      allowed_scopes: ['personal', 'project'],
      capabilities: ['events:append', 'context:compile', 'work:link', 'notes:capture'],
    });
    expect(tok.ok).toBe(true);
    if (!tok.ok) return;
    const storage = daemon.getStorage();
    expect(storage).not.toBeNull();
    if (storage === null) return;

    // 1) First recurrence: Tier 2 proposal lands in quarantine, never active.
    const repo1 = seededOrch(rootDir, 'o1', FP_A);
    const report1 = runShadowLearning({ repo: repo1, emitProposals: true });
    expect(report1.emittedProposalIds).toHaveLength(1);
    const drainer1 = new OutboxDrainer({ repo: repo1, socketPath, token: tok.value.rawToken });
    const d1 = await drainer1.drainOnce();
    expect(d1).toMatchObject({ attempted: 1, accepted: 1, retryable: 0, permanent: 0 });
    const proposalId = report1.emittedProposalIds[0]!;
    const stored = storage.getById(proposalId, {
      scopes: ['project'],
      tenantId: null,
      includeInactive: true,
    });
    expect(stored.ok && stored.value?.lifecycle).toBe('proposed');
    expect(stored.ok && stored.value?.origin).toBe('agent');

    // 2) Equivalent proposal (new proposal_id, same content) from another orchestrator state:
    //    acknowledged as success (SENT), event persisted for audit, projection skipped.
    const repo2 = seededOrch(rootDir, 'o2', FP_A);
    const report2 = runShadowLearning({ repo: repo2, emitProposals: true });
    const dupId = report2.emittedProposalIds[0]!;
    expect(dupId).not.toBe(proposalId);
    const drainer2 = new OutboxDrainer({ repo: repo2, socketPath, token: tok.value.rawToken });
    const d2 = await drainer2.drainOnce();
    expect(d2).toMatchObject({ attempted: 1, sent: 1, retryable: 0, permanent: 0 });
    expect(repo2.listOutbox('SENT')).toHaveLength(1);
    expect(repo2.listOutbox('PENDING')).toHaveLength(0);
    const skipped = storage.getById(dupId, {
      scopes: ['project'],
      tenantId: null,
      includeInactive: true,
    });
    expect(skipped.ok && skipped.value).toBeNull();
    const audit = storage.getIngestedEventByKey(
      'orchestrator',
      JSON.parse(repo2.listOutbox('SENT')[0]!.envelope_json).event_id as string,
    );
    expect(audit.ok && audit.value?.projected_seq).toBeNull();
    // Re-draining is a no-op (no retry loop).
    expect((await drainer2.drainOnce()).attempted).toBe(0);

    // 3) Equivalent to an ACTIVE human rule: also deduplicated, and the human rule is untouched.
    const repo3 = seededOrch(rootDir, 'o3', FP_B);
    const shadow = runShadowLearning({ repo: repo3 });
    const title = shadow.findings.find((f) => f.kind === 'anchored_fact')!.proposalTitle!;
    const activeId = generateUlid();
    const body = 'Human decision: keep token expiry in the service layer.';
    const active: MemoryItem = {
      id: activeId,
      tenant_id: null,
      project_id: null,
      scope: 'project',
      epistemic_type: 'decision',
      lifecycle: 'active',
      origin: 'human',
      title,
      summary: body,
      body_md: body,
      valid_from: '2026-12-01T00:00:00.000Z',
      valid_to: null,
      replaces_id: null,
      authority: 'decision',
      related_paths: ['src/auth/token.ts'],
      commit_sha: null,
      provenance: { author_id: 'usr_renan', source_ref: 'test:human', session_id: 'sess' },
      version: 1,
      content_hash: computeMemoryContentHash({ title, summary: body, body_md: body }),
      updated_at: '2026-12-01T00:00:00.000Z',
    };
    expect(storage.upsertIndexedItem(active, null).ok).toBe(true);
    const report3 = runShadowLearning({ repo: repo3, emitProposals: true });
    const d3 = await new OutboxDrainer({
      repo: repo3,
      socketPath,
      token: tok.value.rawToken,
    }).drainOnce();
    expect(d3).toMatchObject({ sent: 1, retryable: 0, permanent: 0 });
    const humanRule = storage.getById(activeId, {
      scopes: ['project'],
      tenantId: null,
      includeInactive: true,
    });
    expect(humanRule.ok && humanRule.value?.lifecycle).toBe('active');
    expect(humanRule.ok && humanRule.value?.authority).toBe('decision');
    const none = storage.getById(report3.emittedProposalIds[0]!, {
      scopes: ['project'],
      tenantId: null,
      includeInactive: true,
    });
    expect(none.ok && none.value).toBeNull();
  }, 60_000);
});
