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
import {
  COMPACT_CARD_MAX_TOKENS,
  formatAutonomousBriefingCard,
  formatCompactBriefingCard,
  renderCompactBootstrapBriefing,
} from '../src/context-compiler.js';
import { estimateMarkdownTokens } from '../src/token-budget.js';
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
      expect(makerRes.value.briefing).not.toContain('## Steering');
      expect(makerRes.value.briefing).not.toContain('(anchors:');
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

      // 1. Disallowed provider in processing_policy -> fail-closed zeroed payload inside daemon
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
        expect(wrongProvider.value.briefing).toBe('');
        expect(wrongProvider.value.fact_ids).toEqual([]);
        expect(wrongProvider.value.symbols).toEqual([]);
        const savedSnap = env.storage.getCompiledSnapshotById(wrongProvider.value.snapshot_id);
        expect(savedSnap.ok).toBe(true);
        if (savedSnap.ok) {
          expect(savedSnap.value?.briefing_redacted).toBe('');
          expect(savedSnap.value?.fact_ids).toEqual([]);
          expect(savedSnap.value?.symbols).toEqual([]);
        }
      }

      // 2. local_only=true with cloud provider -> fail-closed zeroed payload inside daemon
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
        expect(localOnly.value.briefing).toBe('');
        expect(localOnly.value.fact_ids).toEqual([]);
        expect(localOnly.value.symbols).toEqual([]);
      }

      // 3. Expired corporate lease on tenant-scoped request -> AUTHORIZATION_UNAVAILABLE + MANDATORY_POLICY_MISSING + zeroed payload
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
        expect(blockedLease.value.briefing).toBe('');
        expect(blockedLease.value.fact_ids).toEqual([]);
        expect(blockedLease.value.symbols).toEqual([]);
      }

      // 4. Contested mandatory policy in local project scope -> MANDATORY_POLICY_MISSING + zeroed payload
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
        expect(contestedRes.value.briefing).toBe('');
        expect(contestedRes.value.fact_ids).toEqual([]);
        expect(contestedRes.value.symbols).toEqual([]);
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

      // DEADLINE_EXCEEDED with allowed provider degrades optional code.db while preserving mandatory policy
      let allowedClockTick = 0;
      const slowAllowedClockEngine = new ContextCompileEngine({
        storage: env.storage,
        codeIndex: env.codeIndex,
        now: () => new Date('2026-12-21T15:00:00.000Z'),
        clockMs: () => {
          allowedClockTick += 1;
          return allowedClockTick === 1 ? 0 : 350;
        },
      });
      const timedOutAllowed = slowAllowedClockEngine.compile(
        makeSession(),
        makeRequest({ deadline_ms: 300 }),
      );
      expect(timedOutAllowed.ok).toBe(true);
      if (timedOutAllowed.ok) {
        expect(timedOutAllowed.value.degradation_reasons).toContain('DEADLINE_EXCEEDED');
        expect(timedOutAllowed.value.degradation_reasons).not.toContain(
          'AUTHORIZATION_UNAVAILABLE',
        );
        expect(timedOutAllowed.value.symbols).toEqual([]);
        expect(timedOutAllowed.value.fact_ids).toContain(secretPolicy.id);
      }

      // DEADLINE_EXCEEDED + disallowed provider STILL enforces auth fail-closed with zeroed payload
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
        // Auth check was NOT bypassed despite deadline expiration, and daemon zeroed payload!
        expect(timedOut.value.degradation_reasons).toContain('AUTHORIZATION_UNAVAILABLE');
        expect(timedOut.value.briefing).toBe('');
        expect(timedOut.value.fact_ids).toEqual([]);
        expect(timedOut.value.symbols).toEqual([]);
      }

      // Mandatory policy above token_budget triggers MANDATORY_POLICY_MISSING + TOKEN_BUDGET_EXCEEDED + zeroed payload + warning
      const tinyBudget = engine.compile(makeSession(), makeRequest({ token_budget: 40 }));
      expect(tinyBudget.ok).toBe(true);
      if (tinyBudget.ok) {
        expect(tinyBudget.value.degradation_reasons).toContain('TOKEN_BUDGET_EXCEEDED');
        expect(tinyBudget.value.degradation_reasons).toContain('MANDATORY_POLICY_MISSING');
        expect(tinyBudget.value.briefing).toBe('');
        expect(tinyBudget.value.fact_ids).toEqual([]);
        expect(tinyBudget.value.symbols).toEqual([]);
        expect(
          tinyBudget.value.warnings.some(
            (w) => /split the task/i.test(w) && /token_budget/i.test(w),
          ),
        ).toBe(true);
      }

      // Optional overflow (when all mandatory policies fit) trims gracefully without MANDATORY_POLICY_MISSING
      for (let i = 0; i < 6; i += 1) {
        const optConvention = createItem({
          authority: 'convention',
          epistemic_type: 'gotcha',
          title: `Optional Billing Convention ${String(i)}`,
          summary: `Optional guidance note number ${String(i)} `.repeat(6).trim(),
          body_md: `Optional detail ${String(i)}`,
          anchor: 'domain:billing',
        });
        expect(env.storage.upsertIndexedItem(optConvention).ok).toBe(true);
      }
      const optionalTrimRes = engine.compile(makeSession(), makeRequest({ token_budget: 260 }));
      expect(optionalTrimRes.ok).toBe(true);
      if (optionalTrimRes.ok) {
        expect(optionalTrimRes.value.degradation_reasons).toContain('TOKEN_BUDGET_EXCEEDED');
        expect(optionalTrimRes.value.degradation_reasons).not.toContain('MANDATORY_POLICY_MISSING');
        expect(optionalTrimRes.value.fact_ids).toContain(secretPolicy.id);
        expect(optionalTrimRes.value.briefing.length).toBeGreaterThan(0);
      }
    } finally {
      env.codeIndex.close();
      env.storage.close();
    }
  });

  it('returns INVALID_REQUEST for unknown or prototype-key methods instead of throwing (hardening)', async () => {
    const env = setupFixtureEnv();
    try {
      const router = new ToolRouter({
        storage: env.storage,
        codeIndex: env.codeIndex,
        socketPath: path.join(env.baseDir, 'daemon.sock'),
        startedAtMs: Date.now(),
      });
      for (const method of ['not_a_method', 'toString', '__proto__', 'constructor']) {
        const res = await router.dispatch(makeSession({ client_kind: 'cli' }), method as never, {});
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.error.code).toBe('INVALID_REQUEST');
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

  it('B0-B stress: 30 and 100 unanchored decisions never inflate briefing or evict active file/module context', () => {
    for (const unanchoredCount of [30, 100]) {
      const env = setupFixtureEnv();
      try {
        const anchoredDecision = createItem({
          scope: 'project',
          authority: 'decision',
          epistemic_type: 'decision',
          title: 'Invoice BRL Rounding Rule',
          summary: 'Round invoice totals half-even to 2 decimals',
          body_md: 'File-specific rounding rule for invoice.ts.',
          related_paths: ['packages/billing/src/invoice.ts'],
          anchor: null,
        });
        expect(env.storage.upsertIndexedItem(anchoredDecision).ok).toBe(true);

        for (let i = 0; i < unanchoredCount; i += 1) {
          const unanchored = createItem({
            scope: 'project',
            authority: 'decision',
            epistemic_type: 'decision',
            title: `Unanchored Decision #${String(i)}`,
            summary: `Generic unanchored historical decision number ${String(i)}`,
            body_md: `UNANCHORED_NOISE_${String(i)} should never auto-inject.`,
            related_paths: [],
            anchor: null,
            updated_at: `2026-12-21T14:${String(i % 60).padStart(2, '0')}:00.000Z`,
          });
          expect(env.storage.upsertIndexedItem(unanchored).ok).toBe(true);
        }

        const engine = new ContextCompileEngine({
          storage: env.storage,
          codeIndex: env.codeIndex,
          now: () => new Date('2026-12-21T15:00:00.000Z'),
        });

        const res = engine.compile(makeSession(), makeRequest({ token_budget: 1200 }));
        expect(res.ok).toBe(true);
        if (!res.ok) return;

        expect(res.value.abstained).toBe(false);
        expect(res.value.fact_ids).toEqual([anchoredDecision.id]);
        expect(res.value.briefing).toContain('Invoice BRL Rounding Rule');
        expect(res.value.briefing).not.toContain('UNANCHORED_NOISE_');
        expect(res.value.briefing).not.toContain('Unanchored Decision #');
        expect(res.value.symbols.length).toBeGreaterThan(0);
      } finally {
        env.codeIndex.close();
        env.storage.close();
      }
    }
  });

  it('B0-B stress: 40 generic policies never evict or outrank a specific decision anchored to the edited file', () => {
    const env = setupFixtureEnv();
    try {
      const fileDecision = createItem({
        scope: 'project',
        authority: 'decision',
        epistemic_type: 'decision',
        title: 'Invoice Precision Decision',
        summary: 'Use integer cents inside computeTax before final rounding',
        body_md: 'Specific anchored decision for invoice.ts.',
        related_paths: ['packages/billing/src/invoice.ts'],
        anchor: null,
      });
      expect(env.storage.upsertIndexedItem(fileDecision).ok).toBe(true);

      // Part A: 40 unanchored/non-global generic policies are blocked by unanchored barrier even under tight budget
      for (let i = 0; i < 40; i += 1) {
        const unanchoredPolicy = createItem({
          scope: 'project',
          authority: 'policy',
          epistemic_type: 'constraint',
          title: `Unanchored Generic Policy #${String(i)}`,
          summary: `Generic project policy ${String(i)} without path or global anchor`,
          body_md: `GENERIC_UNANCHORED_POLICY_${String(i)}`,
          related_paths: [],
          anchor: null,
        });
        expect(env.storage.upsertIndexedItem(unanchoredPolicy).ok).toBe(true);
      }

      const engine = new ContextCompileEngine({
        storage: env.storage,
        codeIndex: env.codeIndex,
        now: () => new Date('2026-12-21T15:00:00.000Z'),
      });

      const tightRes = engine.compile(makeSession(), makeRequest({ token_budget: 600 }));
      expect(tightRes.ok).toBe(true);
      if (!tightRes.ok) return;
      expect(tightRes.value.degradation_reasons).not.toContain('MANDATORY_POLICY_MISSING');
      expect(tightRes.value.fact_ids).toEqual([fileDecision.id]);
      expect(tightRes.value.briefing).toContain('Invoice Precision Decision');

      // Part B: 40 explicitly global repo-wide policies (anchor='repo:*') rank strictly AFTER the file-anchored decision
      for (let i = 0; i < 40; i += 1) {
        const globalPolicy = createItem({
          scope: 'project',
          authority: 'policy',
          epistemic_type: 'constraint',
          title: `Global Repo Policy ${String(i)}`,
          summary: `Keep check ${String(i)} deterministic`,
          body_md: `Global repo policy ${String(i)}.`,
          related_paths: [],
          anchor: 'repo:*',
        });
        expect(env.storage.upsertIndexedItem(globalPolicy).ok).toBe(true);
      }

      const fullRes = engine.compile(makeSession(), makeRequest({ token_budget: 3500 }));
      expect(fullRes.ok).toBe(true);
      if (!fullRes.ok) return;
      expect(fullRes.value.degradation_reasons).not.toContain('MANDATORY_POLICY_MISSING');
      expect(fullRes.value.fact_ids[0]).toBe(fileDecision.id);
      expect(fullRes.value.fact_ids).toHaveLength(41);
      expect(fullRes.value.briefing).toContain('Invoice Precision Decision');
    } finally {
      env.codeIndex.close();
      env.storage.close();
    }
  });

  it('B0-B: incorporates code.db symbol/edge affinity and abstains cleanly when nothing is applicable', () => {
    const env = setupFixtureEnv();
    try {
      // Seed an item anchored strictly to the depth-1 test file / symbol discovered via code.db
      const graphAnchoredItem = createItem({
        scope: 'project',
        authority: 'convention',
        epistemic_type: 'gotcha',
        title: 'ComputeTax Test Edge Gotcha',
        summary: 'Keep invoice.test.ts deterministic without floating drift',
        body_md: 'Graph-linked gotcha discovered through code.db symbol anchor.',
        related_paths: [],
        anchor: 'symbol:computeTax',
      });
      // Seed an unrelated decision anchored to another module
      const unrelatedItem = createItem({
        scope: 'project',
        authority: 'decision',
        epistemic_type: 'decision',
        title: 'Auth Session Cookie Rule',
        summary: 'Use HttpOnly cookies in auth module',
        body_md: 'Only applies to packages/auth.',
        related_paths: ['packages/auth/src/session.ts'],
        anchor: 'domain:auth',
      });
      expect(env.storage.upsertIndexedItem(graphAnchoredItem).ok).toBe(true);
      expect(env.storage.upsertIndexedItem(unrelatedItem).ok).toBe(true);

      const engine = new ContextCompileEngine({
        storage: env.storage,
        codeIndex: env.codeIndex,
        now: () => new Date('2026-12-21T15:00:00.000Z'),
      });

      // 1. Editing invoice.ts picks up symbol:computeTax via code.db graph affinity (90)
      const graphRes = engine.compile(makeSession(), makeRequest());
      expect(graphRes.ok).toBe(true);
      if (!graphRes.ok) return;
      expect(graphRes.value.abstained).toBe(false);
      expect(graphRes.value.fact_ids).toContain(graphAnchoredItem.id);
      expect(graphRes.value.fact_ids).not.toContain(unrelatedItem.id);

      // 2. Task touching an unrelated file with no applicable memories/policies/code abstains cleanly
      const abstainRes = engine.compile(
        makeSession(),
        makeRequest({
          repository: {
            base_sha: env.baseSha,
            touches_paths: ['packages/unrelated-empty/src/noop.ts'],
          },
          work_item: {
            work_item_id: generateUlid(),
            workspace_id: 'local',
            repo_id: 'repo_p3a',
            epoch: 0,
            title: 'Unrelated isolated edit',
            touches_paths: ['packages/unrelated-empty/src/noop.ts'],
          },
        }),
      );
      expect(abstainRes.ok).toBe(true);
      if (!abstainRes.ok) return;
      expect(abstainRes.value.abstained).toBe(true);
      expect(abstainRes.value.abstention_reason).toBe('NO_APPLICABLE_CONTEXT');
      expect(abstainRes.value.briefing).toBe('');
      expect(abstainRes.value.fact_ids).toEqual([]);
      expect(abstainRes.value.symbols).toEqual([]);
      expect(abstainRes.value.degradation_reasons).toEqual([]);
      expect(abstainRes.value.warnings.some((w) => w.includes('NO_APPLICABLE_CONTEXT'))).toBe(true);
    } finally {
      env.codeIndex.close();
      env.storage.close();
    }
  });

  it('B0-B compact cards (interactive MCP discovery): averages and caps <= 45 tokens/card with no verbose provenance while keeping provenance in receipts/storage', async () => {
    const env = setupFixtureEnv();
    try {
      const seededIds: string[] = [];
      for (let i = 0; i < 12; i += 1) {
        const verboseItem = createItem({
          scope: 'project',
          authority: i % 2 === 0 ? 'decision' : 'convention',
          epistemic_type: i % 2 === 0 ? 'decision' : 'gotcha',
          title: `Decisão arquitetural muito longa número ${String(i)} sobre faturamento determinístico BRL`,
          summary:
            `Sempre aplicar arredondamento determinístico em centavos inteiros com auditoria completa para item ${String(i)} `.repeat(
              2,
            ),
          body_md: `Corpo verboso que não deve ser despejado no cartão do LLM para item ${String(i)}.`,
          related_paths: ['packages/billing/src/invoice.ts'],
          anchor: 'domain:billing-very-long-anchor-name',
          provenance: {
            author_id: `usr_provenance_canary_${String(i)}`,
            source_ref: `pr:secret_source_ref_${String(i)}`,
            session_id: `sess_provenance_${String(i)}`,
          },
        });
        expect(env.storage.upsertIndexedItem(verboseItem).ok).toBe(true);
        seededIds.push(verboseItem.id);
      }

      const engine = new ContextCompileEngine({
        storage: env.storage,
        codeIndex: env.codeIndex,
        now: () => new Date('2026-12-21T15:00:00.000Z'),
      });

      const res = engine.compile(
        makeSession({ client_kind: 'claude-code' }),
        makeRequest({
          execution: {
            run_id: 'run_interactive_compact',
            attempt_id: 'att_1',
            execution_id: 'exec_1',
            role: 'interactive',
            provider: 'claude-code',
          },
          token_budget: 4000,
        }),
      );
      expect(res.ok).toBe(true);
      if (!res.ok) return;

      expect(res.value.fact_ids).toHaveLength(12);
      const cardLines = res.value.briefing
        .split('\n')
        .filter((line) => /^- \[[0-9A-HJKMNP-TV-Z]{26}\] /.test(line));
      expect(cardLines).toHaveLength(12);

      let totalCardTokens = 0;
      for (const line of cardLines) {
        const tokens = estimateMarkdownTokens(line);
        expect(tokens).toBeLessThanOrEqual(COMPACT_CARD_MAX_TOKENS);
        totalCardTokens += tokens;
        // Format: - [id] title — summary (short-anchor)
        expect(line).toContain(' — ');
      }
      expect(totalCardTokens / cardLines.length).toBeLessThanOrEqual(COMPACT_CARD_MAX_TOKENS);

      // No verbose provenance fields leaked into LLM briefing text
      expect(res.value.briefing).not.toContain('usr_provenance_canary_');
      expect(res.value.briefing).not.toContain('pr:secret_source_ref_');
      expect(res.value.briefing).not.toContain('sess_provenance_');
      expect(res.value.briefing).not.toContain('Detail:');

      // Full provenance remains intact in SQLite storage and receipt audit trail
      const storedFirst = env.storage.getById(seededIds[0]!, {
        scopes: ['project'],
        tenantId: null,
      });
      expect(storedFirst.ok).toBe(true);
      if (storedFirst.ok) {
        expect(storedFirst.value?.provenance.author_id).toBe('usr_provenance_canary_0');
        expect(storedFirst.value?.provenance.source_ref).toBe('pr:secret_source_ref_0');
        expect(storedFirst.value?.provenance.session_id).toBe('sess_provenance_0');
      }

      // Direct helper formatCompactBriefingCard & renderCompactBootstrapBriefing also stay <= 45 tokens/card
      const directCard = formatCompactBriefingCard({
        id: seededIds[0]!,
        title: 'A'.repeat(180),
        summary: 'B'.repeat(260),
        anchor: 'domain:billing-extremely-long-anchor',
      });
      expect(estimateMarkdownTokens(directCard)).toBeLessThanOrEqual(COMPACT_CARD_MAX_TOKENS);

      const router = new ToolRouter({
        storage: env.storage,
        codeIndex: env.codeIndex,
        socketPath: path.join(env.baseDir, 'daemon.sock'),
        startedAtMs: Date.now(),
      });
      const bootRes = await router.dispatch(
        makeSession({ client_kind: 'claude-code' }),
        'context_bootstrap',
        { repo_path: env.repoDir, agent: 'claude-code' },
      );
      expect(bootRes.ok).toBe(true);
      if (bootRes.ok) {
        const boot = bootRes.value as { receipt_id: string; delta_items: Array<{ id: string }> };
        const rendered = renderCompactBootstrapBriefing(
          bootRes.value as Parameters<typeof renderCompactBootstrapBriefing>[0],
        );
        for (const line of rendered.split('\n').filter((l) => l.length > 0)) {
          expect(estimateMarkdownTokens(line)).toBeLessThanOrEqual(COMPACT_CARD_MAX_TOKENS);
        }
        const savedReceipt = env.storage.getMemoryReceiptById(boot.receipt_id);
        expect(savedReceipt.ok).toBe(true);
        if (savedReceipt.ok) {
          expect(savedReceipt.value?.id).toBe(boot.receipt_id);
        }
      }
    } finally {
      env.codeIndex.close();
      env.storage.close();
    }
  });

  it('v2.2.8 autonomous briefing: renders full Binding Decisions & Policies without destructive truncation, strips Objective/Modules/Steering boilerplate, and warns explicitly on bounded decision truncation', () => {
    const env = setupFixtureEnv();
    try {
      const auditPolicy = createItem({
        scope: 'project',
        authority: 'policy',
        epistemic_type: 'constraint',
        title: 'Auditoria: cabeçalho X-AUDIT-REV: 2 e código ERR-MBX-402',
        summary:
          'gerar_relatorio_auditoria inicia com "X-AUDIT-REV: 2"; quando status_ok=False inclui o código "ERR-MBX-402".',
        body_md: 'Corpo detalhado que não deve vazar no briefing.',
        related_paths: ['packages/billing/src/invoice.ts'],
        provenance: {
          author_id: 'usr_hidden_author',
          source_ref: 'pr:hidden_ref',
        },
      });
      const csvDecision = createItem({
        scope: 'project',
        authority: 'decision',
        epistemic_type: 'decision',
        title: 'Exportação CSV: csv.writer obrigatório com pipe e LF',
        summary:
          'exportar_tabela_csv usa csv.writer (proibido csv.DictWriter), delimiter="|" e lineterminator="\\n".',
        body_md: 'Corpo detalhado CSV.',
        related_paths: ['packages/billing/src/invoice.ts'],
      });
      expect(env.storage.upsertIndexedItem(auditPolicy).ok).toBe(true);
      expect(env.storage.upsertIndexedItem(csvDecision).ok).toBe(true);

      const engine = new ContextCompileEngine({
        storage: env.storage,
        codeIndex: null,
        repoPaths: { repo_p3a: env.repoDir },
        now: () => new Date('2026-12-21T15:00:00.000Z'),
      });

      const res = engine.compile(
        makeSession(),
        makeRequest({
          objective: 'OBJETIVO_LONGO_QUE_NAO_DEVE_SER_ECOADO_NO_BRIEFING '.repeat(4).trim(),
          acceptance_criteria: ['CRITERIO_REDUNDANTE_NAO_ECOAR'],
          token_budget: 1500,
        }),
      );
      expect(res.ok).toBe(true);
      if (!res.ok) return;

      // 1. Full normative literals survive intact with zero destructive ellipsis truncation
      expect(res.value.fact_ids).toContain(auditPolicy.id);
      expect(res.value.fact_ids).toContain(csvDecision.id);
      expect(res.value.briefing).toContain('X-AUDIT-REV: 2');
      expect(res.value.briefing).toContain('ERR-MBX-402');
      expect(res.value.briefing).toContain('delimiter="|"');
      expect(res.value.briefing).toContain('lineterminator="\\n"');
      expect(res.value.briefing).not.toContain('…');
      expect(res.value.briefing).not.toContain('usr_hidden_author');
      expect(res.value.briefing).not.toContain('pr:hidden_ref');

      // 2. Redundant Objective / Acceptance Criteria / Modules / Steering boilerplate stripped (~80-150 tokens total)
      expect(res.value.briefing).not.toContain('OBJETIVO_LONGO_QUE_NAO_DEVE_SER_ECOADO');
      expect(res.value.briefing).not.toContain('CRITERIO_REDUNDANTE_NAO_ECOAR');
      expect(res.value.briefing).not.toContain('- Objective:');
      expect(res.value.briefing).not.toContain('(anchors:');
      expect(res.value.briefing).not.toContain('## Steering');
      const totalTokens = estimateMarkdownTokens(res.value.briefing);
      expect(totalTokens).toBeGreaterThanOrEqual(80);
      expect(totalTokens).toBeLessThanOrEqual(160);

      // 3. Direct helper formatAutonomousBriefingCard reports truncated=false when untruncated and truncated=true when clamped
      const untruncated = formatAutonomousBriefingCard(auditPolicy);
      expect(untruncated.truncated).toBe(false);
      expect(untruncated.line).toContain('ERR-MBX-402');
      const clamped = formatAutonomousBriefingCard(auditPolicy, { maxBytes: 110 });
      expect(clamped.truncated).toBe(true);
      expect(clamped.line).toContain('…');

      // 4. Non-policy binding decision forced to truncate under tight budget emits explicit BRIEFING_CARD_TRUNCATED warning
      const tightDecisionBudget =
        estimateMarkdownTokens(
          `# Surgical Context Briefing (role=maker)\n\n## Binding Decisions & Policies\n${untruncated.line}`,
        ) + 36;
      const tightRes = engine.compile(
        makeSession(),
        makeRequest({ token_budget: tightDecisionBudget }),
      );
      expect(tightRes.ok).toBe(true);
      if (tightRes.ok) {
        expect(tightRes.value.degradation_reasons).toContain('TOKEN_BUDGET_EXCEEDED');
        expect(tightRes.value.degradation_reasons).not.toContain('MANDATORY_POLICY_MISSING');
        expect(tightRes.value.fact_ids).toContain(auditPolicy.id);
        expect(tightRes.value.fact_ids).toContain(csvDecision.id);
        expect(tightRes.value.warnings.some((w) => w.includes('BRIEFING_CARD_TRUNCATED'))).toBe(
          true,
        );
      }

      // 5. Mandatory policy (`authority: 'policy'`) that cannot fit untruncated NEVER truncates silently — fails closed
      const tooTightForPolicy = engine.compile(makeSession(), makeRequest({ token_budget: 55 }));
      expect(tooTightForPolicy.ok).toBe(true);
      if (tooTightForPolicy.ok) {
        expect(tooTightForPolicy.value.degradation_reasons).toContain('MANDATORY_POLICY_MISSING');
        expect(tooTightForPolicy.value.degradation_reasons).toContain('TOKEN_BUDGET_EXCEEDED');
        expect(tooTightForPolicy.value.briefing).toBe('');
        expect(tooTightForPolicy.value.fact_ids).toEqual([]);
      }
    } finally {
      env.codeIndex.close();
      env.storage.close();
    }
  });
});
