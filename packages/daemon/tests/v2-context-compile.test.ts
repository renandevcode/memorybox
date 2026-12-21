import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { PrepareContextRequest } from '@memorybox/contracts';
import {
  computeMemoryContentHash,
  createLeasePayload,
  generateUlid,
  signLease,
  type MemoryItem,
} from '@memorybox/core';
import { CodeIndexDatabase, LeaseGuard, LocalStorage } from '@memorybox/storage-local';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionRecord } from '../src/auth/token-store.js';
import { ToolRouter } from '../src/tool-router.js';
import { ContextCompileEngine } from '../src/v2/context-compile.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createItem(overrides: Partial<MemoryItem>): MemoryItem {
  const now = '2026-12-21T12:00:00.000Z';
  const title = overrides.title ?? 'Default decision';
  const summary = overrides.summary ?? 'Default summary';
  const bodyMd = overrides.body_md ?? 'Default body';
  return {
    id: generateUlid(),
    tenant_id: null,
    project_id: 'repo_p3a',
    scope: 'project',
    epistemic_type: 'decision',
    lifecycle: 'active',
    origin: 'human',
    title,
    summary,
    body_md: bodyMd,
    valid_from: '2026-01-01T00:00:00.000Z',
    valid_to: null,
    replaces_id: null,
    authority: 'decision',
    related_paths: ['packages/billing/src/invoice.ts'],
    commit_sha: null,
    provenance: { author_id: 'renan', source_ref: 'test' },
    version: 1,
    content_hash: computeMemoryContentHash({ title, summary, body_md: bodyMd }),
    updated_at: now,
    ...overrides,
  };
}

const TEST_WORK_ITEM_ID = generateUlid();

function makeRequest(overrides?: Partial<PrepareContextRequest>): PrepareContextRequest {
  return {
    schema_version: 1,
    principal: {
      principal_type: 'orchestrator',
      principal_id: 'orch-1',
      workspace_id: 'local',
    },
    execution: {
      orchestrator_id: 'orch-1',
      plan_id: 'plan_1',
      task_id: 'task_1',
      run_id: 'run_1',
      attempt_id: 'att_1',
      execution_id: 'exec_1',
      role: 'maker',
      provider: 'claude-code',
      model: 'claude-sonnet-4-5',
    },
    work_item: {
      work_item_id: TEST_WORK_ITEM_ID,
      workspace_id: 'local',
      repo_id: 'repo_p3a',
      epoch: 0,
      title: 'Add tax rounding',
      touches_paths: ['packages/billing/src/invoice.ts'],
    },
    objective: 'Implement deterministic BRL tax rounding in InvoiceCalculator',
    acceptance_criteria: ['All unit tests pass', 'Typecheck succeeds'],
    repository: {
      base_sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      touches_paths: ['packages/billing/src/invoice.ts'],
    },
    token_budget: 4000,
    deadline_ms: 300,
    processing_policy: {
      allowed_providers: ['claude-code', 'codex'],
      local_only: false,
      external_transmission_allowed: true,
    },
    ...overrides,
  };
}

function makeSession(overrides?: Partial<SessionRecord>): SessionRecord {
  return {
    token_id: generateUlid(),
    client_kind: 'orchestrator',
    user_id: 'renan',
    allowed_scopes: ['personal', 'project', 'org'],
    capabilities: [
      'events:append',
      'context:compile',
      'work:link',
      'work:checkpoint',
      'notes:capture',
    ],
    tenant_id: null,
    allowed_project_ids: null,
    created_at: '2026-12-21T10:00:00.000Z',
    revoked_at: null,
    ...overrides,
  };
}

function setupFixtureEnv() {
  const baseDir = createTempDir('mb-p3a-daemon-');
  const repoDir = path.join(baseDir, 'repo');
  fs.mkdirSync(path.join(repoDir, 'packages/billing/src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'packages/billing/tests'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.memorybox'), { recursive: true });

  fs.writeFileSync(
    path.join(repoDir, '.memorybox/modules.yaml'),
    `version: 1
modules:
  - id: billing
    paths:
      - packages/billing/**
    anchors:
      - domain:billing
`,
    'utf8',
  );

  fs.writeFileSync(
    path.join(repoDir, 'packages/billing/src/invoice.ts'),
    `export function computeTax(amount: number): number {
  return Math.round(amount * 0.1 * 100) / 100;
}
`,
    'utf8',
  );

  fs.writeFileSync(
    path.join(repoDir, 'packages/billing/tests/invoice.test.ts'),
    `import { describe, expect, it } from 'vitest';
import { computeTax } from '../src/invoice.js';
describe('computeTax', () => {
  it('rounds to 2 decimal places', () => {
    expect(computeTax(100)).toBe(10);
  });
});
`,
    'utf8',
  );

  const storageRes = LocalStorage.open({
    vaultDir: path.join(baseDir, 'personal'),
    dbPath: path.join(baseDir, 'index.sqlite'),
  });
  if (!storageRes.ok) throw storageRes.error;

  const codeDbRes = CodeIndexDatabase.open(path.join(baseDir, 'code.db'));
  if (!codeDbRes.ok) throw codeDbRes.error;

  const baseSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const idxRes = codeDbRes.value.indexRepository({
    repoId: 'repo_p3a',
    repoPath: repoDir,
    baseCommit: baseSha,
  });
  if (!idxRes.ok) throw idxRes.error;

  return {
    baseDir,
    repoDir,
    baseSha,
    storage: storageRes.value,
    codeIndex: codeDbRes.value,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('context.compile() engine & security invariants (P3A)', () => {
  it('excludes personal and restricted facts in orchestrated roles (SEC-009), includes personal in interactive, and isolates checker from Maker prose (SEC-006)', () => {
    const env = setupFixtureEnv();
    try {
      const personalFact = createItem({
        scope: 'personal',
        project_id: 'repo_p3a',
        title: 'PERSONAL_SECRET_NOTE',
        summary: 'My personal diary note must never leak to orchestrator',
        body_md: 'PERSONAL_CANARY_VALUE',
        anchor: 'domain:billing',
      });
      const restrictedFact = createItem({
        scope: 'project',
        title: 'RESTRICTED_INTERNAL_RULE',
        summary: 'Human-only restricted rule',
        body_md: 'RESTRICTED_CANARY_VALUE',
        audience: ['restricted'],
        anchor: 'domain:billing',
      });
      const projectDecision = createItem({
        scope: 'project',
        authority: 'policy',
        epistemic_type: 'constraint',
        title: 'Rounding Policy',
        summary: 'Always use half-even rounding in billing',
        body_md: 'Use deterministic rounding for all BRL currency operations.',
        anchor: 'domain:billing',
        related_paths: [],
      });

      expect(env.storage.upsertIndexedItem(personalFact).ok).toBe(true);
      expect(env.storage.upsertIndexedItem(restrictedFact).ok).toBe(true);
      expect(env.storage.upsertIndexedItem(projectDecision).ok).toBe(true);

      // Seed active WorkCheckpoint containing Maker prose
      expect(
        env.storage.upsertWorkItem({
          work_item_id: TEST_WORK_ITEM_ID,
          workspace_id: 'local',
          repo_id: 'repo_p3a',
          title: 'Add tax rounding',
          touches_paths: ['packages/billing/src/invoice.ts'],
        }).ok,
      ).toBe(true);
      expect(
        env.storage.appendWorkCheckpoint({
          work_item_id: TEST_WORK_ITEM_ID,
          source: 'interactive_hook',
          provider: 'claude-code',
          base_commit: env.baseSha,
          objective: 'MAKER_NARRATIVE_SHOULD_NOT_REACH_CHECKER',
          next_action: 'Finish implementing computeTax',
        }).ok,
      ).toBe(true);

      const engine = new ContextCompileEngine({
        storage: env.storage,
        codeIndex: env.codeIndex,
        now: () => new Date('2026-12-21T15:00:00.000Z'),
      });
      const session = makeSession();

      // 1. Maker role: gets projectDecision + WorkCheckpoint + real code.db snippet + steering; NO personal/restricted
      const makerRes = engine.compile(session, makeRequest());
      expect(makerRes.ok).toBe(true);
      if (!makerRes.ok) return;

      expect(makerRes.value.degradation_reasons).toEqual([]);
      expect(makerRes.value.fact_ids).toContain(projectDecision.id);
      expect(makerRes.value.fact_ids).not.toContain(personalFact.id);
      expect(makerRes.value.fact_ids).not.toContain(restrictedFact.id);
      expect(makerRes.value.briefing).toContain('Rounding Policy');
      expect(makerRes.value.briefing).toContain('MAKER_NARRATIVE_SHOULD_NOT_REACH_CHECKER');
      expect(makerRes.value.briefing).toContain('function computeTax');
      expect(makerRes.value.briefing).toContain('## Steering');
      expect(makerRes.value.briefing).not.toContain('PERSONAL_CANARY_VALUE');
      expect(makerRes.value.briefing).not.toContain('RESTRICTED_CANARY_VALUE');
      expect(makerRes.value.symbols.length).toBeGreaterThan(0);

      // 2. Checker role: gets ONLY objective, criteria, binding policies; ZERO Maker prose/WorkCheckpoint/personal
      const checkerReq = makeRequest({
        execution: {
          orchestrator_id: 'orch-1',
          plan_id: 'plan_1',
          task_id: 'task_1',
          run_id: 'run_1',
          attempt_id: 'att_2',
          execution_id: 'exec_2',
          role: 'checker',
          provider: 'codex',
        },
      });
      const checkerRes = engine.compile(session, checkerReq);
      expect(checkerRes.ok).toBe(true);
      if (!checkerRes.ok) return;

      expect(checkerRes.value.fact_ids).toContain(projectDecision.id);
      expect(checkerRes.value.fact_ids).not.toContain(personalFact.id);
      expect(checkerRes.value.fact_ids).not.toContain(restrictedFact.id);
      expect(checkerRes.value.briefing).toContain('Rounding Policy');
      expect(checkerRes.value.briefing).toContain('Isolation Notice');
      expect(checkerRes.value.briefing).not.toContain('MAKER_NARRATIVE_SHOULD_NOT_REACH_CHECKER');
      expect(checkerRes.value.briefing).not.toContain('## Active WorkCheckpoint');
      expect(checkerRes.value.briefing).not.toContain('## Steering');
      expect(checkerRes.value.symbols).toEqual([]);

      // 3. Interactive role: personal scope IS allowed
      const interactiveReq = makeRequest({
        execution: {
          run_id: 'run_i',
          attempt_id: 'att_i',
          execution_id: 'exec_i',
          role: 'interactive',
          provider: 'claude-code',
        },
        token_budget: 1500,
      });
      const interactiveRes = engine.compile(
        makeSession({ client_kind: 'claude-code' }),
        interactiveReq,
      );
      expect(interactiveRes.ok).toBe(true);
      if (!interactiveRes.ok) return;
      expect(interactiveRes.value.fact_ids).toContain(personalFact.id);
      expect(interactiveRes.value.fact_ids).toContain(projectDecision.id);
    } finally {
      env.codeIndex.close();
      env.storage.close();
    }
  });

  it('enforces ProcessingPolicy, LeaseGuard (AUTHORIZATION_UNAVAILABLE), and contested mandatory policies (MANDATORY_POLICY_MISSING)', () => {
    const env = setupFixtureEnv();
    try {
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
      const hubPubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
      const leaseGuard = new LeaseGuard({
        repository: env.storage,
        hubPublicKey: hubPubPem,
        now: () => new Date('2026-12-21T15:00:00.000Z'),
      });

      const engine = new ContextCompileEngine({
        storage: env.storage,
        codeIndex: env.codeIndex,
        leaseGuard,
        now: () => new Date('2026-12-21T15:00:00.000Z'),
      });

      // 1. Disallowed provider in processing_policy
      const wrongProvider = engine.compile(
        makeSession(),
        makeRequest({
          processing_policy: {
            allowed_providers: ['codex'],
            local_only: false,
            external_transmission_allowed: true,
          },
        }),
      );
      expect(wrongProvider.ok).toBe(true);
      if (wrongProvider.ok) {
        expect(wrongProvider.value.degradation_reasons).toContain('AUTHORIZATION_UNAVAILABLE');
      }

      // 2. local_only=true with cloud provider
      const localOnly = engine.compile(
        makeSession(),
        makeRequest({
          processing_policy: {
            allowed_providers: ['claude-code'],
            local_only: true,
            external_transmission_allowed: false,
          },
        }),
      );
      expect(localOnly.ok).toBe(true);
      if (localOnly.ok) {
        expect(localOnly.value.degradation_reasons).toContain('AUTHORIZATION_UNAVAILABLE');
      }

      // 3. Expired corporate lease on tenant-scoped request -> AUTHORIZATION_UNAVAILABLE + MANDATORY_POLICY_MISSING
      const expiredPayload = createLeasePayload({
        tenant_id: 'ten_acme',
        user_id: 'renan',
        device_id: 'dev_1',
        acl_version: 1,
        issued_at: new Date('2026-12-01T00:00:00.000Z'),
      });
      const signed = signLease(expiredPayload, privateKey);
      env.storage.upsertLeaseState({
        tenant_id: 'ten_acme',
        user_id: 'renan',
        device_id: 'dev_1',
        acl_version: 1,
        sync_cursor: 0,
        lease_issued_at: signed.issued_at,
        lease_expires_at: signed.expires_at,
        last_seen_utc: '2026-12-21T15:00:00.000Z',
        lease_signature: signed.signature,
        revoked: 0,
      });

      const blockedLease = engine.compile(
        makeSession({ tenant_id: 'ten_acme' }),
        makeRequest({
          principal: {
            principal_type: 'orchestrator',
            principal_id: 'orch-1',
            tenant_id: 'ten_acme',
            workspace_id: 'acme',
          },
        }),
      );
      expect(blockedLease.ok).toBe(true);
      if (blockedLease.ok) {
        expect(blockedLease.value.degradation_reasons).toContain('AUTHORIZATION_UNAVAILABLE');
        expect(blockedLease.value.degradation_reasons).toContain('MANDATORY_POLICY_MISSING');
      }

      // 4. Contested mandatory policy in local project scope -> MANDATORY_POLICY_MISSING
      const contestedPolicy = createItem({
        scope: 'project',
        lifecycle: 'contested',
        authority: 'policy',
        epistemic_type: 'constraint',
        title: 'Contested Security Constraint',
        anchor: 'domain:billing',
      });
      expect(env.storage.upsertIndexedItem(contestedPolicy).ok).toBe(true);

      const contestedRes = engine.compile(makeSession(), makeRequest());
      expect(contestedRes.ok).toBe(true);
      if (contestedRes.ok) {
        expect(contestedRes.value.degradation_reasons).toContain('MANDATORY_POLICY_MISSING');
      }
    } finally {
      env.codeIndex.close();
      env.storage.close();
    }
  });

  it('signals PROJECTION_LAG, INDEX_STALE, DEADLINE_EXCEEDED (preserving auth), TOKEN_BUDGET_EXCEEDED, and redacts secrets before persisting compiled_snapshots (SEC-008)', () => {
    const env = setupFixtureEnv();
    try {
      const secretToken = 'ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD';
      const secretPolicy = createItem({
        authority: 'policy',
        epistemic_type: 'constraint',
        title: 'Billing Auth Note',
        summary: `Never log bearer ${secretToken} in production`,
        body_md: `Redaction check with ${secretToken}`,
        anchor: 'domain:billing',
      });
      expect(env.storage.upsertIndexedItem(secretPolicy).ok).toBe(true);

      // PROJECTION_LAG + INDEX_STALE + SEC-008 Redaction
      const engine = new ContextCompileEngine({
        storage: env.storage,
        codeIndex: env.codeIndex,
        now: () => new Date('2026-12-21T15:00:00.000Z'),
      });

      const lagged = engine.compile(
        makeSession(),
        makeRequest({
          repository: {
            base_sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            touches_paths: ['packages/billing/src/invoice.ts'],
          },
          min_observed_sequence: { 'run:run_1': 5 },
        }),
      );
      expect(lagged.ok).toBe(true);
      if (!lagged.ok) return;

      expect(lagged.value.degradation_reasons).toContain('PROJECTION_LAG');
      expect(lagged.value.degradation_reasons).toContain('INDEX_STALE');
      expect(lagged.value.briefing).not.toContain(secretToken);
      expect(lagged.value.briefing).toContain('[REDACTED:');

      // Verify persisted compiled_snapshots row is ALSO redacted (SEC-008)
      const savedSnap = env.storage.getCompiledSnapshotById(lagged.value.snapshot_id);
      expect(savedSnap.ok).toBe(true);
      if (savedSnap.ok) {
        expect(savedSnap.value).not.toBeNull();
        expect(savedSnap.value?.briefing_redacted).not.toContain(secretToken);
        expect(savedSnap.value?.briefing_hash).toBe(lagged.value.briefing_hash);
      }

      // DEADLINE_EXCEEDED degrades optional code.db enrichment while STILL enforcing auth fail-closed
      let clockTick = 0;
      const slowClockEngine = new ContextCompileEngine({
        storage: env.storage,
        codeIndex: env.codeIndex,
        now: () => new Date('2026-12-21T15:00:00.000Z'),
        clockMs: () => {
          clockTick += 1;
          return clockTick === 1 ? 0 : 350;
        },
      });

      const timedOut = slowClockEngine.compile(
        makeSession(),
        makeRequest({
          deadline_ms: 300,
          processing_policy: {
            allowed_providers: ['codex'],
            local_only: false,
            external_transmission_allowed: true,
          },
        }),
      );
      expect(timedOut.ok).toBe(true);
      if (timedOut.ok) {
        expect(timedOut.value.degradation_reasons).toContain('DEADLINE_EXCEEDED');
        // Auth check was NOT bypassed despite deadline expiration!
        expect(timedOut.value.degradation_reasons).toContain('AUTHORIZATION_UNAVAILABLE');
        // Optional code snippets skipped, mandatory policy kept
        expect(timedOut.value.symbols).toEqual([]);
        expect(timedOut.value.fact_ids).toContain(secretPolicy.id);
      }

      // TOKEN_BUDGET_EXCEEDED trims gracefully
      const tinyBudget = engine.compile(makeSession(), makeRequest({ token_budget: 80 }));
      expect(tinyBudget.ok).toBe(true);
      if (tinyBudget.ok) {
        expect(tinyBudget.value.degradation_reasons).toContain('TOKEN_BUDGET_EXCEEDED');
      }
    } finally {
      env.codeIndex.close();
      env.storage.close();
    }
  });

  it('enforces context:compile capability in ToolRouter and achieves < 200ms P95 latency', async () => {
    const env = setupFixtureEnv();
    try {
      const router = new ToolRouter({
        storage: env.storage,
        codeIndex: env.codeIndex,
        socketPath: path.join(env.baseDir, 'daemon.sock'),
        startedAtMs: Date.now(),
      });

      // Orchestrator token WITHOUT context:compile is denied
      const deniedSession = makeSession({ capabilities: ['events:append'] });
      const denied = await router.dispatch(deniedSession, 'context.compile', makeRequest());
      expect(denied.ok).toBe(false);
      if (!denied.ok) {
        expect(denied.error.code).toBe('FORBIDDEN');
      }

      // Orchestrator token CANNOT call CLI-only code_index
      const forbiddenIndex = await router.dispatch(makeSession(), 'code_index', {
        repo_path: env.repoDir,
      });
      expect(forbiddenIndex.ok).toBe(false);
      if (!forbiddenIndex.ok) {
        expect(forbiddenIndex.error.code).toBe('FORBIDDEN');
      }

      // Latency P95 < 200ms across 10 consecutive compiles
      const okSession = makeSession();
      const latencies: number[] = [];
      for (let i = 0; i < 10; i += 1) {
        const t0 = performance.now();
        const res = await router.dispatch(okSession, 'context.compile', makeRequest());
        const dt = performance.now() - t0;
        expect(res.ok).toBe(true);
        latencies.push(dt);
      }
      latencies.sort((a, b) => a - b);
      const p95 = latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))]!;
      expect(p95).toBeLessThan(200);
    } finally {
      env.codeIndex.close();
      env.storage.close();
    }
  });
});
