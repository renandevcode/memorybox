import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  PrepareContextResponseSchema,
  type PlanSpec,
  type PrepareContextRequest,
  type PrepareContextResponse,
} from '../../packages/contracts/src/index.js';
import {
  computeMemoryContentHash,
  generateUlid,
  type MemoryItem,
} from '../../packages/core/src/index.js';
import { MemoryBoxDaemon, deriveRepoId } from '../../packages/daemon/src/index.js';
import { FakeAdapter, FakeCheckerAdapter } from '../../packages/orch-adapters/src/index.js';
import { extendGateCatalog, lintPlanSpec } from '../../packages/orch-core/src/index.js';
import {
  OrchestratorRepository,
  openOrchestratorDb,
} from '../../packages/orch-persistence/src/index.js';
import {
  ContextCompilerClient,
  OrchestratorRunner,
  type ContextCompilerPort,
} from '../../packages/orch-runtime/src/index.js';
import { afterEach, describe, expect, it } from 'vitest';

const tempDirs: string[] = [];
const activeDaemons: MemoryBoxDaemon[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'MemoryBox Test',
      GIT_AUTHOR_EMAIL: 'test@memorybox.local',
      GIT_COMMITTER_NAME: 'MemoryBox Test',
      GIT_COMMITTER_EMAIL: 'test@memorybox.local',
    },
  }).trim();
}

function createTempGitRepo(): { readonly repoPath: string; readonly baseSha: string } {
  const repoPath = createTempDir('mb-p3a-git-');
  runGitSync(repoPath, ['init', '-b', 'main']);

  fs.mkdirSync(path.join(repoPath, 'packages/billing/src'), { recursive: true });
  fs.mkdirSync(path.join(repoPath, 'packages/billing/tests'), { recursive: true });
  fs.mkdirSync(path.join(repoPath, '.memorybox'), { recursive: true });

  fs.writeFileSync(
    path.join(repoPath, '.memorybox/modules.yaml'),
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
    path.join(repoPath, 'packages/billing/src/invoice.ts'),
    `export function computeInvoiceTotal(amount: number): number {
  return amount;
}
`,
    'utf8',
  );

  fs.writeFileSync(
    path.join(repoPath, 'packages/billing/tests/invoice.test.ts'),
    `import { computeInvoiceTotal } from '../src/invoice.js';
export function verifyBilling(): number {
  return computeInvoiceTotal(100);
}
`,
    'utf8',
  );

  runGitSync(repoPath, ['add', '.']);
  runGitSync(repoPath, ['commit', '-m', 'chore: initial billing fixture']);
  const baseSha = runGitSync(repoPath, ['rev-parse', 'HEAD']);
  return { repoPath, baseSha };
}

function buildPlan(input: {
  readonly planId: string;
  readonly workItemId: string;
  readonly repoPath: string;
  readonly baseSha: string;
  readonly taskId: string;
}): PlanSpec {
  return {
    schema_version: 1,
    plan_id: input.planId,
    version: 1,
    work_item_id: input.workItemId,
    repo_path: input.repoPath,
    base_ref: 'main',
    base_sha: input.baseSha,
    constraints: [
      {
        id: 'c_frozen_1',
        authority: 'policy',
        text: 'FROZEN_CONSTRAINT: Always keep computeInvoiceTotal pure and deterministic.',
      },
    ],
    tasks: [
      {
        id: input.taskId,
        title: 'Add BRL rounding to computeInvoiceTotal',
        objective: 'Update computeInvoiceTotal to round BRL values to 2 decimal places',
        non_goals: ['Do not change auth module'],
        depends_on: [],
        touches_paths: ['packages/billing/src/invoice.ts'],
        forbidden_paths: ['packages/auth/**'],
        acceptance: [
          {
            id: 'check_node',
            cmd: 'fast_ok',
            required: true,
            description: 'Verify invoice module syntax',
          },
        ],
        authorized_effects: [],
        max_repair_attempts: 2,
        max_wall_minutes: 5,
        max_idle_minutes: 2,
        max_model_calls: 4,
      },
    ],
  };
}

function makeMemoryItem(overrides: Partial<MemoryItem>): MemoryItem {
  const now = '2026-12-21T12:00:00.000Z';
  const title = overrides.title ?? 'Billing policy';
  const summary = overrides.summary ?? 'Round all BRL totals to 2 decimals';
  const bodyMd = overrides.body_md ?? 'Binding BRL rounding decision for billing.';
  return {
    id: generateUlid(),
    tenant_id: null,
    project_id: overrides.project_id ?? 'repo_default',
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
    authority: 'policy',
    anchor: 'domain:billing',
    related_paths: [],
    commit_sha: null,
    provenance: { author_id: 'renan', source_ref: 'test' },
    version: 1,
    content_hash: computeMemoryContentHash({ title, summary, body_md: bodyMd }),
    updated_at: now,
    ...overrides,
  };
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop()!;
    await d.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('P3A E2E: OrchestratorRunner (PREPARING & REVIEWING) <-> MemoryBoxDaemon (context.compile) via real UDS', () => {
  it('compiles surgical Maker & isolated Checker briefings over UDS, records MemoryExposure, falls back offline with constraints[], and enforces fail-closed blocking', async () => {
    const { repoPath, baseSha } = createTempGitRepo();
    const repoId = deriveRepoId(repoPath);
    const mbHome = createTempDir('mb-p3a-home-');
    const orchHome = createTempDir('mb-p3a-orch-');
    const socketPath = path.join(mbHome, 'run', 'daemon.sock');

    const daemon = new MemoryBoxDaemon({
      vaultDir: path.join(mbHome, 'personal'),
      dbPath: path.join(mbHome, 'index.sqlite'),
      codeDbPath: path.join(mbHome, 'code.db'),
      socketPath,
      allowFileKeyStore: true,
    });
    const started = await daemon.start();
    expect(started.ok).toBe(true);
    activeDaemons.push(daemon);

    const orchTokenRes = await daemon.tokenStore.issueToken({
      client_kind: 'orchestrator',
      user_id: 'renan',
      allowed_scopes: ['personal', 'project', 'org'],
    });
    expect(orchTokenRes.ok).toBe(true);
    if (!orchTokenRes.ok) return;
    const orchToken = orchTokenRes.value.rawToken;

    // Index the real Git repository into code.db at baseSha
    const codeIndex = daemon.getCodeIndex()!;
    expect(codeIndex).not.toBeNull();
    const indexed = codeIndex.indexRepository({
      repoId,
      repoPath,
      baseCommit: baseSha,
    });
    expect(indexed.ok).toBe(true);

    // Seed anchored project policy, personal canary (SEC-009), and active WorkCheckpoint
    const storage = daemon.getStorage()!;
    const workItemId = generateUlid();
    const billingPolicy = makeMemoryItem({
      project_id: repoId,
      scope: 'project',
      authority: 'policy',
      epistemic_type: 'constraint',
      title: 'BRL Half-Even Rounding Policy',
      summary: 'Round all BRL currency outputs deterministically to 2 decimals',
      anchor: 'domain:billing',
    });
    const personalCanary = makeMemoryItem({
      project_id: repoId,
      scope: 'personal',
      authority: 'observation',
      epistemic_type: 'observation',
      title: 'PERSONAL_CANARY_TITLE',
      summary: 'PERSONAL_CANARY_MUST_NOT_LEAK',
      body_md: 'PERSONAL_CANARY_MUST_NOT_LEAK',
      anchor: 'domain:billing',
    });
    expect(storage.upsertIndexedItem(billingPolicy).ok).toBe(true);
    expect(storage.upsertIndexedItem(personalCanary).ok).toBe(true);
    expect(
      storage.upsertWorkItem({
        work_item_id: workItemId,
        workspace_id: 'local',
        repo_id: repoId,
        title: 'BRL rounding work item',
        touches_paths: ['packages/billing/src/invoice.ts'],
      }).ok,
    ).toBe(true);
    expect(
      storage.appendWorkCheckpoint({
        work_item_id: workItemId,
        source: 'interactive_hook',
        provider: 'claude-code',
        base_commit: baseSha,
        objective: 'MAKER_CHECKPOINT_PROSE_ONLY_FOR_MAKER',
        next_action: 'Update computeInvoiceTotal',
      }).ok,
    ).toBe(true);

    const dbHandle = openOrchestratorDb({ dbPath: path.join(orchHome, 'state.sqlite') });
    const repo = new OrchestratorRepository(dbHandle.db);

    try {
      const gateCatalog = extendGateCatalog({
        fast_ok: {
          id: 'fast_ok',
          kind: 'command',
          description: 'Fast deterministic check',
          defaultTimeoutMs: 10_000,
          buildCommand: () => ({
            executable: process.execPath,
            argv: ['-e', 'process.exit(0)'],
          }),
        },
      });

      const contextClient = new ContextCompilerClient({
        socketPath,
        token: orchToken,
        capabilities: ['context:compile'],
      });

      // -----------------------------------------------------------------------
      // Scenario 1: Online E2E (Maker + Checker) via real UDS + real code.db
      // -----------------------------------------------------------------------
      const plan1 = buildPlan({
        planId: 'plan_p3a_online',
        workItemId,
        repoPath,
        baseSha,
        taskId: 'task_online',
      });
      const lint1 = lintPlanSpec(plan1, { catalog: gateCatalog });
      expect(lint1.valid).toBe(true);
      const imported1 = repo.importPlan(plan1, lint1.spec_hash!, lint1.task_risks);
      const run1Id = imported1.runs[0]!.run_id;

      let capturedMakerBriefing: string | undefined;
      let capturedCheckerBriefing: string | undefined;

      const maker1 = new FakeAdapter({
        provider: 'claude-code',
        handler: (ctx) => {
          capturedMakerBriefing = ctx.compiledBriefing;
          return {
            edits: [
              {
                path: 'packages/billing/src/invoice.ts',
                content: `export function computeInvoiceTotal(amount: number): number {\n  return Math.round(amount * 100) / 100;\n}\n`,
              },
            ],
            summary: 'Applied BRL rounding',
          };
        },
      });

      const checker1 = new FakeCheckerAdapter({
        provider: 'codex',
        handler: (ctx) => {
          capturedCheckerBriefing = ctx.compiledBriefing;
          return {
            result: {
              verdict: 'APPROVED',
              scope_compliant: true,
              summary: 'Rounding matches policy',
              evidence: [],
              concerns: [],
            },
          };
        },
      });

      const runner1 = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: maker1,
        checker: checker1,
        contextClient,
        catalog: gateCatalog,
      });

      const summary1 = await runner1.runAll({ planId: plan1.plan_id });
      const finalRun1 = summary1.finalRuns.find((r) => r.run_id === run1Id)!;
      expect(finalRun1.state).toBe('APPROVED');
      expect(finalRun1.snapshot_id).toMatch(/^snap_/);
      expect(finalRun1.briefing_hash).toMatch(/^sha256:/);

      // Maker received surgical briefing with code.db snippet, full policy, WorkCheckpoint, zero redundant boilerplate, NO personal canary
      expect(capturedMakerBriefing).toBeDefined();
      expect(capturedMakerBriefing).toContain('BRL Half-Even Rounding Policy');
      expect(capturedMakerBriefing).toContain('computeInvoiceTotal');
      expect(capturedMakerBriefing).toContain('MAKER_CHECKPOINT_PROSE_ONLY_FOR_MAKER');
      expect(capturedMakerBriefing).not.toContain('## Steering');
      expect(capturedMakerBriefing).not.toContain('(anchors:');
      expect(capturedMakerBriefing).not.toContain('PERSONAL_CANARY_MUST_NOT_LEAK');

      // Checker received isolated briefing: policy YES, Maker prose/WorkCheckpoint/personal NO
      expect(capturedCheckerBriefing).toBeDefined();
      expect(capturedCheckerBriefing).toContain('BRL Half-Even Rounding Policy');
      expect(capturedCheckerBriefing).toContain('Isolation Notice');
      expect(capturedCheckerBriefing).not.toContain('MAKER_CHECKPOINT_PROSE_ONLY_FOR_MAKER');
      expect(capturedCheckerBriefing).not.toContain('PERSONAL_CANARY_MUST_NOT_LEAK');

      // Both Maker and Checker MemoryExposure rows recorded in state.sqlite
      const exposures1 = repo.listMemoryExposures({ runId: run1Id });
      expect(
        exposures1.some(
          (e) => e.reason === 'context.compile:maker' && e.fact_id === billingPolicy.id,
        ),
      ).toBe(true);
      expect(
        exposures1.some(
          (e) => e.reason === 'context.compile:checker' && e.fact_id === billingPolicy.id,
        ),
      ).toBe(true);

      // -----------------------------------------------------------------------
      // Scenario 2: Fail-closed blocking in PREPARING (AUTHORIZATION_UNAVAILABLE)
      // -----------------------------------------------------------------------
      const plan2 = buildPlan({
        planId: 'plan_p3a_blocked_maker',
        workItemId,
        repoPath,
        baseSha,
        taskId: 'task_blocked_maker',
      });
      const lint2 = lintPlanSpec(plan2, { catalog: gateCatalog });
      expect(lint2.valid).toBe(true);
      const imported2 = repo.importPlan(plan2, lint2.spec_hash!, lint2.task_risks);
      const run2Id = imported2.runs[0]!.run_id;

      let maker2Called = false;
      const runner2 = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: new FakeAdapter({
          provider: 'claude-code',
          handler: () => {
            maker2Called = true;
            return { summary: 'should never run' };
          },
        }),
        checker: checker1,
        contextClient,
        processingPolicy: {
          allowed_providers: ['codex'], // blocks claude-code maker
          local_only: false,
          external_transmission_allowed: true,
        },
        catalog: gateCatalog,
      });

      const summary2 = await runner2.runAll({ planId: plan2.plan_id });
      const finalRun2 = summary2.finalRuns.find((r) => r.run_id === run2Id)!;
      expect(maker2Called).toBe(false);
      expect(finalRun2.state).toBe('BLOCKED_ON_HUMAN');
      expect(finalRun2.last_deny_cause).toContain('AUTHORIZATION_UNAVAILABLE');
      expect(finalRun2.repair_attempts_used).toBe(0);
      expect(finalRun2.model_calls_used).toBe(0);

      // -----------------------------------------------------------------------
      // Scenario 3: Fail-closed blocking in REVIEWING (MANDATORY_POLICY_MISSING)
      // -----------------------------------------------------------------------
      const plan3 = buildPlan({
        planId: 'plan_p3a_blocked_checker',
        workItemId,
        repoPath,
        baseSha,
        taskId: 'task_blocked_checker',
      });
      const lint3 = lintPlanSpec(plan3, { catalog: gateCatalog });
      expect(lint3.valid).toBe(true);
      const imported3 = repo.importPlan(plan3, lint3.spec_hash!, lint3.task_risks);
      const run3Id = imported3.runs[0]!.run_id;

      let checker3Called = false;
      const checkerBlockingPort: ContextCompilerPort = {
        async compile(req: PrepareContextRequest, fallback): Promise<PrepareContextResponse> {
          if (req.execution.role === 'checker') {
            return PrepareContextResponseSchema.parse({
              schema_version: 1,
              snapshot_id: `snap_chk_block_${generateUlid()}`,
              briefing: '# Blocked\nMandatory policy contested',
              briefing_hash:
                'sha256:0000000000000000000000000000000000000000000000000000000000000000',
              knowledge_revision: 'know:blocked',
              policy_revision: 'pol:blocked',
              observed_sequence: {},
              fact_ids: [],
              symbols: [],
              degradation_reasons: ['MANDATORY_POLICY_MISSING'],
              warnings: ['Contested mandatory policy blocks autonomous review'],
            });
          }
          return contextClient.compile(req, fallback);
        },
      };

      const runner3 = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: maker1,
        checker: new FakeCheckerAdapter({
          provider: 'codex',
          handler: () => {
            checker3Called = true;
            return {
              result: {
                verdict: 'APPROVED',
                scope_compliant: true,
                summary: 'should never run',
                evidence: [],
                concerns: [],
              },
            };
          },
        }),
        contextClient: checkerBlockingPort,
        catalog: gateCatalog,
      });

      const summary3 = await runner3.runAll({ planId: plan3.plan_id });
      const finalRun3 = summary3.finalRuns.find((r) => r.run_id === run3Id)!;
      expect(checker3Called).toBe(false);
      expect(finalRun3.state).toBe('BLOCKED_ON_HUMAN');
      expect(finalRun3.last_deny_cause).toContain('MANDATORY_POLICY_MISSING');
      expect(finalRun3.repair_attempts_used).toBe(0);
      expect(finalRun3.model_calls_used).toBe(1); // Only Maker ran; Checker was blocked before spawn

      // -----------------------------------------------------------------------
      // Scenario 4: Offline Daemon Fallback (MEMORY_UNAVAILABLE -> PlanSpec.constraints[])
      // -----------------------------------------------------------------------
      await daemon.stop();

      const plan4 = buildPlan({
        planId: 'plan_p3a_offline',
        workItemId,
        repoPath,
        baseSha,
        taskId: 'task_offline',
      });
      const lint4 = lintPlanSpec(plan4, { catalog: gateCatalog });
      expect(lint4.valid).toBe(true);
      const imported4 = repo.importPlan(plan4, lint4.spec_hash!, lint4.task_risks);
      const run4Id = imported4.runs[0]!.run_id;

      let offlineMakerBriefing: string | undefined;
      const runner4 = new OrchestratorRunner({
        repo,
        orchestratorHome: orchHome,
        maker: new FakeAdapter({
          provider: 'claude-code',
          handler: (ctx) => {
            offlineMakerBriefing = ctx.compiledBriefing;
            return {
              edits: [
                {
                  path: 'packages/billing/src/invoice.ts',
                  content: `export function computeInvoiceTotal(amount: number): number {\n  return Number(amount.toFixed(2));\n}\n`,
                },
              ],
              summary: 'Applied offline rounding',
            };
          },
        }),
        checker: checker1,
        contextClient, // points to stopped daemon socket!
        catalog: gateCatalog,
      });

      const summary4 = await runner4.runAll({ planId: plan4.plan_id });
      const finalRun4 = summary4.finalRuns.find((r) => r.run_id === run4Id)!;
      expect(finalRun4.state).toBe('APPROVED');
      expect(finalRun4.snapshot_id).toMatch(/^snap_offline_/);
      expect(offlineMakerBriefing).toContain(
        'FROZEN_CONSTRAINT: Always keep computeInvoiceTotal pure and deterministic.',
      );
    } finally {
      dbHandle.close();
    }
  });
});
