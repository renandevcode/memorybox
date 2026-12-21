import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { computeMemoryContentHash, generateUlid, type MemoryItem } from '@memorybox/core';
import { afterEach, describe, expect, it } from 'vitest';
import { CodeIndexDatabase, ModuleMapResolver, scoreMemoryItemAffinity } from '../src/index.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeRepoFile(root: string, relPath: string, content: string): void {
  const abs = path.join(root, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

function createSampleTsRepo(): string {
  const repoDir = createTempDir('mb-code-repo-');

  writeRepoFile(
    repoDir,
    'packages/billing/src/base.ts',
    `export interface Entity {
  readonly id: string;
}

export class BaseLedger implements Entity {
  public readonly id: string;
  constructor(id: string) {
    this.id = id;
  }
  public describe(): string {
    return \`ledger:\${this.id}\`;
  }
}
`,
  );

  writeRepoFile(
    repoDir,
    'packages/billing/src/invoice.ts',
    `import { BaseLedger } from './base.js';

export type CurrencyCode = 'BRL' | 'USD';

export class InvoiceCalculator extends BaseLedger {
  public computeTotal(subtotal: number, taxRate: number): number {
    return Math.round(subtotal * (1 + taxRate) * 100) / 100;
  }
}

export function formatInvoiceTotal(amount: number, currency: CurrencyCode): string {
  return \`\${currency} \${amount.toFixed(2)}\`;
}
`,
  );

  writeRepoFile(
    repoDir,
    'packages/billing/src/service.ts',
    `import { InvoiceCalculator, formatInvoiceTotal } from './invoice.js';

export function buildReceiptLine(subtotal: number): string {
  const calc = new InvoiceCalculator('inv_1');
  const total = calc.computeTotal(subtotal, 0.1);
  return formatInvoiceTotal(total, 'BRL');
}
`,
  );

  writeRepoFile(
    repoDir,
    'packages/billing/tests/invoice.test.ts',
    `import { describe, expect, it } from 'vitest';
import { InvoiceCalculator, formatInvoiceTotal } from '../src/invoice.js';

describe('InvoiceCalculator', () => {
  it('computes rounded invoice total', () => {
    const calc = new InvoiceCalculator('inv_test');
    expect(calc.computeTotal(100, 0.15)).toBe(115);
    expect(formatInvoiceTotal(115, 'BRL')).toBe('BRL 115.00');
  });
});
`,
  );

  writeRepoFile(
    repoDir,
    'packages/auth/src/token.ts',
    `export function verifySessionToken(raw: string): boolean {
  return raw.startsWith('mb_tok_');
}
`,
  );

  return repoDir;
}

function makeMemoryItem(overrides: Partial<MemoryItem>): MemoryItem {
  const title = overrides.title ?? 'Billing rule';
  const summary = overrides.summary ?? 'Always round totals to 2 decimals';
  const bodyMd = overrides.body_md ?? 'Detailed billing rounding rule.';
  const now = '2026-12-21T12:00:00.000Z';
  return {
    id: generateUlid(),
    tenant_id: null,
    project_id: 'repo_test',
    scope: 'project',
    epistemic_type: 'decision',
    lifecycle: 'active',
    origin: 'human',
    title,
    summary,
    body_md: bodyMd,
    valid_from: now,
    valid_to: null,
    replaces_id: null,
    related_paths: [],
    commit_sha: null,
    provenance: { author_id: 'renan', source_ref: 'test' },
    version: 1,
    content_hash: computeMemoryContentHash({ title, summary, body_md: bodyMd }),
    updated_at: now,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('CodeIndexDatabase (code.db) & ModuleMapResolver (P3A)', () => {
  it('indexes TS files incrementally, extracts symbols/edges, and rebuilds cleanly after corruption', () => {
    const repoDir = createSampleTsRepo();
    const dbDir = createTempDir('mb-codedb-');
    const codeDbPath = path.join(dbDir, 'code.db');
    const baseSha = '1111111111111111111111111111111111111111';

    const opened = CodeIndexDatabase.open(codeDbPath);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const codeDb = opened.value;

    const first = codeDb.indexRepository({
      repoId: 'repo_billing',
      repoPath: repoDir,
      baseCommit: baseSha,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.filesScanned).toBe(5);
    expect(first.value.filesIndexed).toBe(5);
    expect(first.value.filesSkipped).toBe(0);
    expect(first.value.symbolCount).toBeGreaterThanOrEqual(10);
    expect(first.value.edgeCount).toBeGreaterThanOrEqual(5);

    // Incremental re-index skips all unchanged files
    const second = codeDb.indexRepository({
      repoId: 'repo_billing',
      repoPath: repoDir,
      baseCommit: baseSha,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.filesIndexed).toBe(0);
    expect(second.value.filesSkipped).toBe(5);

    // Modify one file & delete another
    writeRepoFile(
      repoDir,
      'packages/billing/src/invoice.ts',
      `import { BaseLedger } from './base.js';
export type CurrencyCode = 'BRL' | 'USD' | 'EUR';
export class InvoiceCalculator extends BaseLedger {
  public computeTotal(subtotal: number, taxRate: number): number {
    return Math.round(subtotal * (1 + taxRate) * 100) / 100;
  }
}
export function formatInvoiceTotal(amount: number, currency: CurrencyCode): string {
  return \`\${currency} \${amount.toFixed(2)}\`;
}
`,
    );
    fs.unlinkSync(path.join(repoDir, 'packages/auth/src/token.ts'));

    const third = codeDb.indexRepository({
      repoId: 'repo_billing',
      repoPath: repoDir,
      baseCommit: baseSha,
    });
    expect(third.ok).toBe(true);
    if (!third.ok) return;
    expect(third.value.filesIndexed).toBe(1);
    expect(third.value.filesSkipped).toBe(3);
    expect(third.value.filesRemoved).toBe(1);

    codeDb.close();

    // Corrupt code.db with random garbage and verify 100% automatic rebuildability
    fs.writeFileSync(codeDbPath, 'CORRUPTED_NON_SQLITE_BYTES_00000000', 'utf8');
    const recovered = CodeIndexDatabase.open(codeDbPath);
    expect(recovered.ok).toBe(true);
    if (!recovered.ok) return;
    const rebuilt = recovered.value.indexRepository({
      repoId: 'repo_billing',
      repoPath: repoDir,
      baseCommit: baseSha,
      forceRebuild: true,
    });
    expect(rebuilt.ok).toBe(true);
    if (rebuilt.ok) {
      expect(rebuilt.value.filesIndexed).toBe(4);
      expect(rebuilt.value.symbolCount).toBeGreaterThanOrEqual(8);
    }
    recovered.value.close();
  });

  it('runs bounded depth-1 BFS under 15ms returning real code snippets, callers, imports, tests, and pointers', () => {
    const repoDir = createSampleTsRepo();
    const dbDir = createTempDir('mb-codedb-bfs-');
    const codeDbPath = path.join(dbDir, 'code.db');
    const baseSha = '2222222222222222222222222222222222222222';

    const opened = CodeIndexDatabase.open(codeDbPath);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const codeDb = opened.value;

    const indexed = codeDb.indexRepository({
      repoId: 'repo_billing',
      repoPath: repoDir,
      baseCommit: baseSha,
    });
    expect(indexed.ok).toBe(true);

    // Warm once, then measure 10 runs to verify < 15ms latency budget
    const latencies: number[] = [];
    let latestResult = codeDb.queryBfsDepth1({
      repoId: 'repo_billing',
      repoPath: repoDir,
      baseSha,
      touchesPaths: ['packages/billing/src/invoice.ts'],
      maxBudgetMs: 15,
    });
    for (let i = 0; i < 10; i += 1) {
      latestResult = codeDb.queryBfsDepth1({
        repoId: 'repo_billing',
        repoPath: repoDir,
        baseSha,
        touchesPaths: ['packages/billing/src/invoice.ts'],
        maxBudgetMs: 15,
      });
      latencies.push(latestResult.elapsedMs);
    }

    latencies.sort((a, b) => a - b);
    const p95 = latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))]!;
    expect(p95).toBeLessThan(15);

    expect(latestResult.stale).toBe(false);
    expect(latestResult.indexRevision).toMatch(/^code:[0-9a-f]{16}$/);

    // Direct depth-0 real code snippets from invoice.ts
    const directSnippets = latestResult.snippets.filter(
      (s) => s.path === 'packages/billing/src/invoice.ts' && s.depth === 0,
    );
    expect(directSnippets.length).toBeGreaterThanOrEqual(2);
    const directCodeCombined = directSnippets.map((s) => s.code).join('\n');
    expect(directCodeCombined).toContain('computeTotal');
    expect(directCodeCombined).toContain('formatInvoiceTotal');

    // Immediate neighbors at depth 1 (base.ts import/extends, service.ts caller, invoice.test.ts test)
    const touchedPathsInResult = new Set([
      ...latestResult.snippets.map((s) => s.path),
      ...latestResult.pointers.map((p) => p.path),
    ]);
    expect(touchedPathsInResult.has('packages/billing/src/base.ts')).toBe(true);
    expect(touchedPathsInResult.has('packages/billing/src/service.ts')).toBe(true);
    expect(touchedPathsInResult.has('packages/billing/tests/invoice.test.ts')).toBe(true);
    // Unrelated auth module must NOT be included
    expect(touchedPathsInResult.has('packages/auth/src/token.ts')).toBe(false);

    // Base SHA mismatch signals INDEX_STALE gracefully
    const staleResult = codeDb.queryBfsDepth1({
      repoId: 'repo_billing',
      repoPath: repoDir,
      baseSha: '9999999999999999999999999999999999999999',
      touchesPaths: ['packages/billing/src/invoice.ts'],
    });
    expect(staleResult.stale).toBe(true);
    expect(staleResult.staleReason).toBe('base_commit_mismatch');
    expect(staleResult.snippets).toEqual([]);

    // Unindexed repo signals INDEX_STALE gracefully
    const unindexedResult = codeDb.queryBfsDepth1({
      repoId: 'repo_unknown',
      baseSha,
      touchesPaths: ['packages/billing/src/invoice.ts'],
    });
    expect(unindexedResult.stale).toBe(true);
    expect(unindexedResult.staleReason).toBe('not_indexed');

    codeDb.close();
  });

  it('resolves ModuleMap from explicit .memorybox/modules.yaml and deterministic fallback', () => {
    const repoDir = createTempDir('mb-modmap-');
    const resolver = new ModuleMapResolver();

    // Without .memorybox/modules.yaml -> deterministic fallback
    const fallback = resolver.resolve(
      ['packages/billing/src/invoice.ts', 'apps/web/src/page.tsx'],
      repoDir,
    );
    expect(fallback.source).toBe('fallback');
    expect(fallback.modules).toContain('billing');
    expect(fallback.modules).toContain('web');
    expect(fallback.anchors).toContain('module:billing');
    expect(fallback.anchors).toContain('packages/billing');

    // With explicit .memorybox/modules.yaml
    writeRepoFile(
      repoDir,
      '.memorybox/modules.yaml',
      `version: 1
modules:
  - id: billing-core
    name: Billing & Invoicing
    paths:
      - packages/billing/**
    anchors:
      - domain:payments
      - module:billing
`,
    );

    const explicit = resolver.resolve(['packages/billing/src/invoice.ts'], repoDir);
    expect(explicit.source).toBe('explicit_yaml');
    expect(explicit.modules).toContain('billing-core');
    expect(explicit.anchors).toContain('domain:payments');
    expect(explicit.anchors).toContain('module:billing');

    const exactPathItem = makeMemoryItem({ related_paths: ['packages/billing/src/invoice.ts'] });
    const anchoredItem = makeMemoryItem({ anchor: 'domain:payments', related_paths: [] });
    const modulePathItem = makeMemoryItem({ related_paths: ['packages/billing/src/other.ts'] });
    const unrelatedItem = makeMemoryItem({ related_paths: ['packages/auth/src/token.ts'] });

    expect(
      scoreMemoryItemAffinity(exactPathItem, explicit, ['packages/billing/src/invoice.ts']),
    ).toBe(100);
    expect(
      scoreMemoryItemAffinity(anchoredItem, explicit, ['packages/billing/src/invoice.ts']),
    ).toBe(75);
    expect(
      scoreMemoryItemAffinity(modulePathItem, explicit, ['packages/billing/src/invoice.ts']),
    ).toBe(50);
    expect(
      scoreMemoryItemAffinity(unrelatedItem, explicit, ['packages/billing/src/invoice.ts']),
    ).toBe(0);
  });
});
