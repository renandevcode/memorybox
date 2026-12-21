import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OrchestratorRepository, openOrchestratorDb } from '@memorybox/orch-persistence';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_LEARNING_THRESHOLDS,
  extractMechanicalId,
  resolveLearningThresholds,
  runShadowLearning,
} from '../src/index.js';
import { ESLINT_OUT, FP_A, FP_B, FP_C, PLAIN_OUT, seedRun, type SeedRun } from './p4-seed.js';

const handles: Array<{ close: () => void }> = [];

function open(): { repo: OrchestratorRepository; db: ReturnType<typeof openOrchestratorDb>['db'] } {
  const h = openOrchestratorDb({ dbPath: ':memory:', skipDiskSpaceCheck: true });
  handles.push(h);
  return { repo: new OrchestratorRepository(h.db), db: h.db };
}

afterEach(() => {
  while (handles.length > 0) handles.pop()?.close();
});

const day = (n: number): string => `2026-12-0${n}T10:00:00.000Z`;

function recurring(
  db: ReturnType<typeof open>['db'],
  output: string,
  gateId: string,
  fp = FP_A,
  count = 2,
  extra: Partial<SeedRun> = {},
): void {
  for (let i = 1; i <= count; i += 1) {
    seedRun(db, {
      runId: `run-${fp.slice(0, 2)}-${i}-${extra.touches?.[0] ?? ''}`,
      workItemId: `wi-${i}`,
      createdAt: day(i),
      failures: [{ fingerprint: fp, gateId, output }],
      passed: true,
      integrated: true,
      ...extra,
    });
  }
}

describe('P4 shadow learning: thresholds and mechanical extraction', () => {
  it('clamps thresholds upward only and extracts mechanical ids deterministically', () => {
    expect(resolveLearningThresholds({ minDistinctWorkItems: 1, utilityMinN: 5 })).toEqual(
      DEFAULT_LEARNING_THRESHOLDS,
    );
    expect(resolveLearningThresholds({ minDistinctWorkItems: 4 }).minDistinctWorkItems).toBe(4);
    expect(extractMechanicalId('lint', ESLINT_OUT)).toEqual({
      kind: 'lint',
      id: '@typescript-eslint/no-explicit-any',
    });
    expect(extractMechanicalId('typecheck', 'src/a.ts(1,1): error TS2322: bad')?.id).toBe('TS2322');
    expect(extractMechanicalId('unit-test', ' FAIL  tests/a.test.ts > does x')?.kind).toBe('test');
    expect(extractMechanicalId('custom-gate', ESLINT_OUT)).toBeNull();
    expect(extractMechanicalId('lint', PLAIN_OUT)).toBeNull();
  });
});

describe('P4 shadow learning: correlation, grouping and hierarchy', () => {
  it('Tier 1: recurring mechanical lint failure -> lint_test recommendation, never an event', () => {
    const { repo, db } = open();
    recurring(db, ESLINT_OUT, 'lint');
    const report = runShadowLearning({ repo, emitProposals: true });
    const kinds = report.findings.map((f) => f.kind);
    expect(kinds).toEqual(['lint_test']);
    const f = report.findings[0]!;
    expect(f.distinctWorkItems).toBe(2);
    expect(f.mechanical?.id).toBe('@typescript-eslint/no-explicit-any');
    expect(f.fingerprint).toBe(FP_A);
    expect(f.anchor).toBe('src/auth/token.ts');
    expect(f.evidence.gateRunIds.length).toBe(2);
    expect(report.emittedProposalIds).toEqual([]);
    expect(repo.listOutbox()).toHaveLength(0);
  });

  it('Tier 2: non-mechanical recurrence -> anchored fact; emitted once as rule.proposed (quarantine)', () => {
    const { repo, db } = open();
    recurring(db, PLAIN_OUT, 'custom-gate');
    const shadowOnly = runShadowLearning({ repo });
    expect(shadowOnly.findings.map((f) => f.kind)).toEqual(['anchored_fact']);
    expect(repo.listOutbox()).toHaveLength(0);
    expect(repo.listLearningFindings()[0]?.status).toBe('shadow');

    const emitted = runShadowLearning({ repo, emitProposals: true });
    expect(emitted.emittedProposalIds).toHaveLength(1);
    const outbox = repo.listOutbox();
    expect(outbox).toHaveLength(1);
    const env = JSON.parse(outbox[0]!.envelope_json) as {
      event_type: string;
      payload: {
        target_state: string;
        related_paths: string[];
        body_md: string;
        authority: string;
      };
    };
    expect(env.event_type).toBe('rule.proposed');
    expect(env.payload.target_state).toBe('proposed');
    expect(env.payload.authority).toBe('convention');
    expect(env.payload.related_paths).toEqual(['src/auth/token.ts']);
    expect(env.payload.body_md).toContain('run-');

    const again = runShadowLearning({ repo, emitProposals: true });
    expect(again.emittedProposalIds).toEqual([]);
    expect(repo.listOutbox()).toHaveLength(1);
    expect(repo.listLearningFindings()[0]?.status).toBe('proposed_emitted');
    expect(again.reportHash).toBe(emitted.reportHash);
  });

  it('thresholds: single WorkItem and runs without WorkItem never produce proposals', () => {
    const { repo, db } = open();
    seedRun(db, {
      runId: 'solo',
      workItemId: 'wi-1',
      createdAt: day(1),
      failures: [{ fingerprint: FP_A, gateId: 'custom-gate', output: PLAIN_OUT }],
    });
    for (let i = 1; i <= 3; i += 1) {
      seedRun(db, {
        runId: `nowi-${i}`,
        workItemId: null,
        createdAt: day(i),
        failures: [{ fingerprint: FP_B, gateId: 'custom-gate', output: PLAIN_OUT }],
      });
    }
    const report = runShadowLearning({ repo, emitProposals: true });
    expect(report.findings).toHaveLength(0);
    expect(report.observationalNoWorkItem).toEqual([
      { fingerprint: FP_B, anchor: 'src/auth/token.ts', occurrences: 3 },
    ]);
    expect(repo.listOutbox()).toHaveLength(0);
  });

  it('fix confirmation: reverted/aborted or unreachable commits block proposals; unavailable git degrades', () => {
    const aborted = open();
    recurring(aborted.db, PLAIN_OUT, 'custom-gate', FP_A, 2, {
      intents: [
        { status: 'COMMITTED', createdAt: day(1) },
        { status: 'ABORTED', createdAt: '2026-12-09T00:00:00.000Z' },
      ],
    });
    expect(runShadowLearning({ repo: aborted.repo }).findings).toHaveLength(0);

    const unreachable = open();
    recurring(unreachable.db, PLAIN_OUT, 'custom-gate');
    expect(
      runShadowLearning({ repo: unreachable.repo, ancestry: () => false }).findings,
    ).toHaveLength(0);

    const degraded = open();
    recurring(degraded.db, PLAIN_OUT, 'custom-gate');
    expect(runShadowLearning({ repo: degraded.repo, ancestry: () => null }).findings).toHaveLength(
      1,
    );

    const notFixed = open();
    recurring(notFixed.db, PLAIN_OUT, 'custom-gate', FP_A, 2, { passed: false, integrated: false });
    expect(runShadowLearning({ repo: notFixed.repo }).findings).toHaveLength(0);
  });

  it('review_flag: >=3 recurrences on one anchor list exposed facts as authority unknown; nothing is mutated', () => {
    const { repo, db } = open();
    recurring(db, PLAIN_OUT, 'custom-gate', FP_A, 3, {
      exposures: [{ factId: 'fact-human-decision' }],
      passed: false,
      integrated: false,
    });
    const before = JSON.stringify(db.prepare('SELECT * FROM memory_exposures').all());
    const report = runShadowLearning({ repo, emitProposals: true });
    const flag = report.findings.find((f) => f.kind === 'review_flag');
    expect(flag?.facts).toEqual([
      { factId: 'fact-human-decision', authority: 'unknown', exposures: 3 },
    ]);
    expect(report.findings.some((f) => f.kind === 'anchored_fact')).toBe(false);
    expect(repo.listOutbox()).toHaveLength(0);
    expect(JSON.stringify(db.prepare('SELECT * FROM memory_exposures').all())).toBe(before);
  });

  it('Tier 3: recurring 3-step procedure -> SKILL.md draft; mechanical step defers to Tier 1', () => {
    const procedural = open();
    for (let wi = 1; wi <= 3; wi += 1) {
      seedRun(procedural.db, {
        runId: `proc-${wi}`,
        workItemId: `wi-${wi}`,
        createdAt: day(wi),
        failures: [FP_A, FP_B, FP_C].map((fp, i) => ({
          fingerprint: fp,
          gateId: 'custom-gate',
          output: PLAIN_OUT,
          at: `2026-12-0${wi}T10:0${i}:00.000Z`,
        })),
      });
    }
    const report = runShadowLearning({ repo: procedural.repo, emitProposals: true });
    const skill = report.findings.find((f) => f.kind === 'skill_candidate');
    expect(skill?.steps).toEqual([FP_A, FP_B, FP_C]);
    expect(skill?.skillDraftMd).toContain('NOT installed');
    expect(skill?.distinctWorkItems).toBe(3);

    const mech = open();
    for (let wi = 1; wi <= 3; wi += 1) {
      seedRun(mech.db, {
        runId: `m-${wi}`,
        workItemId: `wi-${wi}`,
        createdAt: day(wi),
        failures: [FP_A, FP_B, FP_C].map((fp, i) => ({
          fingerprint: fp,
          gateId: i === 0 ? 'lint' : 'custom-gate',
          output: i === 0 ? ESLINT_OUT : PLAIN_OUT,
          at: `2026-12-0${wi}T10:0${i}:00.000Z`,
        })),
      });
    }
    const r2 = runShadowLearning({ repo: mech.repo });
    expect(r2.findings.some((f) => f.kind === 'skill_candidate')).toBe(false);
    expect(r2.findings.some((f) => f.kind === 'lint_test')).toBe(true);
  });

  it('utility signals appear only with >= 20 exposed runs and are recommendations only', () => {
    const { repo, db } = open();
    for (let i = 1; i <= 20; i += 1) {
      seedRun(db, {
        runId: `u-${i}`,
        workItemId: `wi-${i}`,
        createdAt: `2026-11-${String(i).padStart(2, '0')}T10:00:00.000Z`,
        firstPass: false,
        exposures: [{ factId: 'fact-x' }],
      });
    }
    for (let i = 1; i <= 5; i += 1) {
      seedRun(db, {
        runId: `base-${i}`,
        workItemId: `wib-${i}`,
        createdAt: `2026-10-0${i}T10:00:00.000Z`,
        firstPass: true,
      });
    }
    const report = runShadowLearning({ repo });
    expect(report.utilitySignals).toHaveLength(1);
    expect(report.utilitySignals[0]).toMatchObject({
      factId: 'fact-x',
      authority: 'unknown',
      recommendation: 'review_regression',
    });
    expect(repo.listOutbox()).toHaveLength(0);

    const few = open();
    for (let i = 1; i <= 19; i += 1) {
      seedRun(few.db, {
        runId: `f-${i}`,
        workItemId: null,
        createdAt: day(1),
        exposures: [{ factId: 'fact-y' }],
      });
    }
    expect(runShadowLearning({ repo: few.repo }).utilitySignals).toHaveLength(0);
  });

  it('SEC-008: secrets never reach findings, proposals, reports or the findings table', () => {
    const { repo, db } = open();
    const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    recurring(db, `${PLAIN_OUT}\nGITHUB_TOKEN=${secret}`, 'custom-gate', FP_A, 2, {
      touches: [`src/${secret}/x.ts`],
    });
    const report = runShadowLearning({ repo, emitProposals: true });
    const blob = JSON.stringify([
      report,
      repo.listLearningFindings(),
      repo.listOutbox().map((o) => o.envelope_json),
    ]);
    expect(blob).not.toContain(secret);
    expect(report.findings.length).toBeGreaterThan(0);
    expect(report.findings[0]?.fingerprint).toBe(FP_A);
  });

  it('is deterministic and records an auditable shadow learning run', () => {
    const { repo, db } = open();
    recurring(db, PLAIN_OUT, 'custom-gate');
    const a = runShadowLearning({ repo });
    const b = runShadowLearning({ repo });
    expect(a.reportHash).toBe(b.reportHash);
    const rows = db.prepare('SELECT mode, report_hash FROM learning_runs').all() as Array<{
      mode: string;
      report_hash: string;
    }>;
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.mode === 'shadow' && r.report_hash === a.reportHash)).toBe(true);
  });

  it('structural invariant: learning/ has no fact-mutation path and no private cross-domain imports', () => {
    const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/learning');
    for (const file of fs.readdirSync(dir)) {
      const src = fs.readFileSync(path.join(dir, file), 'utf8');
      expect(src).not.toMatch(
        /facts:activate|lifecycle\s*[:=]\s*'active'|target_state:\s*'active'/,
      );
      for (const m of src.matchAll(/from '(@memorybox\/[^']+)'/g)) {
        expect(['@memorybox/orch-persistence', '@memorybox/redaction']).toContain(m[1]);
      }
    }
  });
});
