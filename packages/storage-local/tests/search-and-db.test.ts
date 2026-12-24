import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import {
  computeHandoffChecksum,
  computeMemoryContentHash,
  computeSha256,
  generateUlid,
  type HandoffPacket,
  type Lifecycle,
  type MemoryItem,
  type MemoryReceipt,
} from '@memorybox/core';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalDatabase } from '../src/index.js';

const tempDirs: string[] = [];
const openDbs: LocalDatabase[] = [];

async function openTempDb(): Promise<LocalDatabase> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'memorybox-db-test-'));
  tempDirs.push(dir);
  const res = LocalDatabase.open(path.join(dir, 'index.sqlite'));
  if (!res.ok) {
    throw res.error;
  }
  openDbs.push(res.value);
  return res.value;
}

function makeItem(overrides: Partial<MemoryItem> = {}): MemoryItem {
  const title = overrides.title ?? 'Decisão padrão de armazenamento';
  const summary = overrides.summary ?? 'Resumo compacto de 1 linha.';
  const bodyMd = overrides.body_md ?? 'Corpo detalhado da memória técnica.';
  const scope = overrides.scope ?? 'personal';

  return {
    id: overrides.id ?? generateUlid(),
    tenant_id: overrides.tenant_id !== undefined ? overrides.tenant_id : null,
    project_id: overrides.project_id !== undefined ? overrides.project_id : 'repo-alpha',
    scope,
    epistemic_type: overrides.epistemic_type ?? 'decision',
    lifecycle: overrides.lifecycle ?? 'active',
    origin: overrides.origin ?? 'human',
    title,
    summary,
    body_md: bodyMd,
    valid_from: overrides.valid_from ?? '2026-12-18T03:00:00Z',
    valid_to: overrides.valid_to !== undefined ? overrides.valid_to : null,
    replaces_id: overrides.replaces_id !== undefined ? overrides.replaces_id : null,
    related_paths: overrides.related_paths ?? ['packages/storage-local/src/db.ts'],
    commit_sha: overrides.commit_sha !== undefined ? overrides.commit_sha : 'a1b2c3d',
    provenance: overrides.provenance ?? {
      author_id: 'usr_local',
      source_ref: 'cli:test',
    },
    version: overrides.version ?? 1,
    content_hash: computeMemoryContentHash({ title, summary, body_md: bodyMd }),
    updated_at: overrides.updated_at ?? '2026-12-18T03:00:00Z',
  };
}

afterEach(async () => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('LocalDatabase PRAGMAs, schema & FTS5 search', () => {
  it('opens with mandatory PRAGMAs and creates all §2.1 tables including blockers_json', async () => {
    const db = await openTempDb();

    expect(db.getPragmaStatus()).toEqual({
      journal_mode: 'wal',
      synchronous: 1,
      foreign_keys: 1,
      busy_timeout: 5000,
    });

    const tables = db.listTables();
    expect(tables).toContain('memory_items');
    expect(tables).toContain('memory_items_fts');
    expect(tables).toContain('handoff_packets');
    expect(tables).toContain('memory_receipts');
    expect(tables).toContain('sync_outbox');
    expect(tables).toContain('lease_state');

    const handoffColumns = db.getTableColumns('handoff_packets');
    expect(handoffColumns).toContain('blockers_json');
  });

  it('round-trips HandoffPacket (with blockers) and MemoryReceipt', async () => {
    const db = await openTempDb();
    const handoffInput = {
      repo_id: 'repo-alpha',
      agent_from: 'claude-code' as const,
      branch: 'feat/storage-local',
      head_sha: 'a1b2c3d',
      diff_stat: '3 files changed, 120 insertions(+)',
      modified_files: ['packages/storage-local/src/db.ts'],
      failing_checks: ['pnpm test'],
      summary: 'Implementado schema SQLite e FTS5',
      next_steps: ['Finalizar testes de reindex'],
      open_questions: ['Manter cache local separado?'],
      blockers: ['Aguardando chave de teste'],
    };

    const packet: HandoffPacket = {
      id: generateUlid(),
      ...handoffInput,
      checksum: computeHandoffChecksum(handoffInput),
      created_at: '2026-12-18T03:10:00Z',
    };

    expect(db.saveHandoffPacket(packet).ok).toBe(true);
    const loadedPacket = db.getLatestHandoffPacket('repo-alpha');
    expect(loadedPacket.ok).toBe(true);
    if (loadedPacket.ok) {
      expect(loadedPacket.value).toEqual(packet);
    }

    const receipt: MemoryReceipt = {
      id: generateUlid(),
      session_id: 'sess_42',
      agent: 'codex',
      repo_id: 'repo-alpha',
      handoff_id: packet.id,
      injected_item_ids: [generateUlid()],
      token_count: 420,
      bootstrap_hash: computeSha256('bootstrap-payload'),
      created_at: '2026-12-18T03:11:00Z',
    };

    expect(db.saveMemoryReceipt(receipt).ok).toBe(true);
    const loadedReceipt = db.getLatestMemoryReceipt('repo-alpha');
    expect(loadedReceipt.ok).toBe(true);
    if (loadedReceipt.ok) {
      expect(loadedReceipt.value).toEqual(receipt);
    }
  });

  it('matches PT-BR diacritics via unicode61 remove_diacritics 2 and handles special FTS characters safely', async () => {
    const db = await openTempDb();
    const item = makeItem({
      title: 'Decisão sobre autenticação e migração de configuração',
      summary: 'Usar validação determinística no módulo de banco local.',
      body_md: 'A autenticação no Daemon exige permissão 0600 no socket.',
      related_paths: ['packages/storage-local/src/db.ts'],
    });
    expect(db.upsertMemoryItem(item).ok).toBe(true);

    const byAscii = db.searchMemoryCards({
      query: 'decisao autenticacao configuracao',
      scopes: ['personal'],
    });
    expect(byAscii.ok).toBe(true);
    if (!byAscii.ok) return;
    expect(byAscii.value).toHaveLength(1);
    expect(byAscii.value[0]?.id).toBe(item.id);
    // Must return MemoryCard shape (no body_md leaked in search cards)
    expect('body_md' in (byAscii.value[0] as Record<string, unknown>)).toBe(false);

    const byPathAndPunctuation = db.searchMemoryCards({
      query: 'packages/storage-local/src/db.ts (OR) * "unclosed:',
      scopes: ['personal'],
    });
    expect(byPathAndPunctuation.ok).toBe(true);
    if (!byPathAndPunctuation.ok) return;
    // "OR" and "unclosed" are treated as literal tokens, so no syntax error; searching the exact path matches:
    const exactPathSearch = db.searchMemoryCards({
      query: 'packages/storage-local/src/db.ts',
      scopes: ['personal'],
    });
    expect(exactPathSearch.ok).toBe(true);
    if (!exactPathSearch.ok) return;
    expect(exactPathSearch.value).toHaveLength(1);
    expect(exactPathSearch.value[0]?.id).toBe(item.id);
  });

  it('filters lifecycle = active in SQL WHERE BEFORE LIMIT (never filtering in memory afterward)', async () => {
    const db = await openTempDb();

    const inactiveStates: Lifecycle[] = [
      'proposed',
      'superseded',
      'expired',
      'contested',
      'rejected',
    ];

    // Insert 10 high-relevance non-active items saturated with the search term "quarentena"
    for (let i = 0; i < 10; i++) {
      const lifecycle = inactiveStates[i % inactiveStates.length]!;
      const inactiveItem = makeItem({
        scope: 'project',
        tenant_id: 'ten_a',
        project_id: 'repo-alpha',
        lifecycle,
        origin: lifecycle === 'proposed' ? 'agent' : 'human',
        title: `Quarentena quarentena quarentena #${i}`,
        summary: 'Quarentena quarentena quarentena resumo',
        body_md: 'Quarentena quarentena quarentena corpo altamente relevante.',
      });
      expect(db.upsertMemoryItem(inactiveItem).ok).toBe(true);
    }

    // Insert 2 active items with lower term frequency
    const activeA = makeItem({
      scope: 'project',
      tenant_id: 'ten_a',
      project_id: 'repo-alpha',
      lifecycle: 'active',
      title: 'Regra de aprovação humana',
      summary: 'Fluxo de quarentena para agentes.',
      body_md: 'Somente humanos promovem itens para active.',
    });
    const activeB = makeItem({
      scope: 'personal',
      tenant_id: null,
      project_id: 'repo-alpha',
      lifecycle: 'active',
      title: 'Nota sobre quarentena',
      summary: 'Anotação pessoal sobre revisão.',
      body_md: 'Validar comportamento da quarentena no Daemon.',
    });
    expect(db.upsertMemoryItem(activeA).ok).toBe(true);
    expect(db.upsertMemoryItem(activeB).ok).toBe(true);

    // If lifecycle filtering happened in memory after LIMIT 2, this would return 0 items.
    const result = db.searchMemoryCards({
      query: 'quarentena',
      scopes: ['personal', 'project'],
      tenantId: 'ten_a',
      projectId: 'repo-alpha',
      limit: 2,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value).toHaveLength(2);
    const returnedIds = new Set(result.value.map((card) => card.id));
    expect(returnedIds).toEqual(new Set([activeA.id, activeB.id]));
    expect(result.value.every((card) => card.lifecycle === 'active')).toBe(true);
  });

  it('enforces strict project_id matching by default, optional includeGlobalPersonal, and tenant isolation', async () => {
    const db = await openTempDb();

    const personalGlobal = makeItem({
      scope: 'personal',
      tenant_id: null,
      project_id: null,
      title: 'Preferência global de TypeScript',
      summary: 'Usar strict e noUncheckedIndexedAccess sempre.',
      body_md: 'Preferência pessoal sem vínculo a projeto.',
    });
    const personalRepoA = makeItem({
      scope: 'personal',
      tenant_id: null,
      project_id: 'repo-a',
      title: 'Configuração TypeScript do repo A',
      summary: 'Usa NodeNext com verbatimModuleSyntax.',
      body_md: 'Detalhe específico do repo A.',
    });
    const projectTenantA = makeItem({
      scope: 'project',
      tenant_id: 'ten_a',
      project_id: 'repo-a',
      title: 'Convenção TypeScript do time A',
      summary: 'Sem any explícito ou implícito.',
      body_md: 'Padrão do time A.',
    });
    const projectTenantB = makeItem({
      scope: 'project',
      tenant_id: 'ten_b',
      project_id: 'repo-a',
      title: 'Segredo TypeScript do time B',
      summary: 'Não pode vazar para o tenant A.',
      body_md: 'Padrão confidencial do time B.',
    });

    for (const item of [personalGlobal, personalRepoA, projectTenantA, projectTenantB]) {
      expect(db.upsertMemoryItem(item).ok).toBe(true);
    }

    // Strict project_id match (default includeGlobalPersonal: false) + tenant_a isolation
    const strictRes = db.searchMemoryCards({
      query: 'TypeScript',
      scopes: ['personal', 'project'],
      tenantId: 'ten_a',
      projectId: 'repo-a',
    });
    expect(strictRes.ok).toBe(true);
    if (!strictRes.ok) return;
    expect(new Set(strictRes.value.map((c) => c.id))).toEqual(
      new Set([personalRepoA.id, projectTenantA.id]),
    );

    // Explicit includeGlobalPersonal: true includes personalGlobal but still blocks tenant_b
    const withGlobalRes = db.searchMemoryCards({
      query: 'TypeScript',
      scopes: ['personal', 'project'],
      tenantId: 'ten_a',
      projectId: 'repo-a',
      includeGlobalPersonal: true,
    });
    expect(withGlobalRes.ok).toBe(true);
    if (!withGlobalRes.ok) return;
    expect(new Set(withGlobalRes.value.map((c) => c.id))).toEqual(
      new Set([personalGlobal.id, personalRepoA.id, projectTenantA.id]),
    );
  });

  it('excludes active items whose valid_to <= asOf in search/get/bootstrap while preserving lint detection and org ACL parity', async () => {
    const db = await openTempDb();
    const asOf = '2026-12-18T12:00:00.000Z';

    const expiredByValidTo = makeItem({
      scope: 'project',
      tenant_id: 'ten_a',
      project_id: 'repo-a',
      lifecycle: 'active',
      valid_from: '2026-11-01T00:00:00.000Z',
      valid_to: '2026-12-01T00:00:00.000Z',
      title: 'Feature flag temporaria pix expirada',
      summary: 'Valida apenas ate primeiro de dezembro.',
      body_md: 'Flag pix expirada nao pode vazar em search ou bootstrap.',
    });
    const stillValid = makeItem({
      scope: 'project',
      tenant_id: 'ten_a',
      project_id: 'repo-a',
      lifecycle: 'active',
      valid_from: '2026-11-01T00:00:00.000Z',
      valid_to: '2027-03-01T00:00:00.000Z',
      title: 'Feature flag temporaria pix vigente',
      summary: 'Valida ate marco de 2027.',
      body_md: 'Flag pix vigente deve aparecer normalmente.',
    });
    const orgGlobalTenantA = makeItem({
      scope: 'org',
      tenant_id: 'ten_a',
      project_id: null,
      lifecycle: 'active',
      title: 'Politica org global de segredos',
      summary: 'Nunca gravar chaves AWS ou JWT.',
      body_md: 'Politica corporativa global do tenant A.',
    });
    const orgGlobalTenantB = makeItem({
      scope: 'org',
      tenant_id: 'ten_b',
      project_id: null,
      lifecycle: 'active',
      title: 'Politica org global de segredos tenant B',
      summary: 'Exclusiva do tenant B.',
      body_md: 'Politica corporativa confidencial do tenant B.',
    });

    for (const item of [expiredByValidTo, stillValid, orgGlobalTenantA, orgGlobalTenantB]) {
      expect(db.upsertMemoryItem(item).ok).toBe(true);
    }

    const searchExpired = db.searchMemoryCards({
      query: 'pix',
      scopes: ['project'],
      tenantId: 'ten_a',
      projectId: 'repo-a',
      asOf,
    });
    expect(searchExpired.ok).toBe(true);
    if (!searchExpired.ok) return;
    expect(searchExpired.value.map((c) => c.id)).toEqual([stillValid.id]);

    const getExpired = db.getMemoryItemById(expiredByValidTo.id, {
      scopes: ['project'],
      tenantId: 'ten_a',
      includeInactive: false,
      asOf,
    });
    expect(getExpired.ok).toBe(true);
    if (getExpired.ok) {
      expect(getExpired.value).toBeNull();
    }

    const bootstrapCards = db.listActiveCardsForBootstrap({
      scopes: ['project'],
      tenantId: 'ten_a',
      projectId: 'repo-a',
      asOf,
    });
    expect(bootstrapCards.ok).toBe(true);
    if (!bootstrapCards.ok) return;
    expect(bootstrapCards.value.map((entry) => entry.card.id)).toEqual([stillValid.id]);

    // listActiveItemsForLint MUST still return expired valid_to items so mb lint can flag them.
    const lintItems = db.listActiveItemsForLint({
      scopes: ['project'],
      tenantId: 'ten_a',
      projectId: 'repo-a',
    });
    expect(lintItems.ok).toBe(true);
    if (!lintItems.ok) return;
    expect(new Set(lintItems.value.map((item) => item.id))).toEqual(
      new Set([expiredByValidTo.id, stillValid.id]),
    );

    // listInvalidatedItemsByIds reports valid_to <= asOf as lifecycle='expired'.
    const invalidated = db.listInvalidatedItemsByIds({
      ids: [expiredByValidTo.id, stillValid.id],
      scopes: ['project'],
      tenantId: 'ten_a',
      projectId: 'repo-a',
      asOf,
    });
    expect(invalidated.ok).toBe(true);
    if (!invalidated.ok) return;
    expect(invalidated.value).toHaveLength(1);
    expect(invalidated.value[0]?.id).toBe(expiredByValidTo.id);
    expect(invalidated.value[0]?.lifecycle).toBe('expired');

    // Org global parity: visible only when 'org' is in allowed scopes and tenant matches.
    const orgAllowed = db.searchMemoryCards({
      query: 'segredos',
      scopes: ['personal', 'project', 'org'],
      tenantId: 'ten_a',
      projectId: 'repo-a',
      includeGlobalPersonal: true,
      asOf,
    });
    expect(orgAllowed.ok).toBe(true);
    if (!orgAllowed.ok) return;
    expect(orgAllowed.value.map((c) => c.id)).toEqual([orgGlobalTenantA.id]);

    const orgNotAllowed = db.searchMemoryCards({
      query: 'segredos',
      scopes: ['personal', 'project'],
      tenantId: 'ten_a',
      projectId: 'repo-a',
      includeGlobalPersonal: true,
      asOf,
    });
    expect(orgNotAllowed.ok).toBe(true);
    if (!orgNotAllowed.ok) return;
    expect(orgNotAllowed.value).toEqual([]);
  });

  it('handles natural-language PT-BR/EN queries with 2-stage FTS5 while rejecting stopword-only, punctuation-only, and low-coverage false positives', async () => {
    const db = await openTempDb();
    const item = makeItem({
      scope: 'project',
      tenant_id: 'ten_a',
      project_id: 'repo-a',
      title: 'Quarentena obrigatória para escrita de agente no escopo project',
      summary: 'Toda proposta de agente nasce como proposed até aprovação humana.',
      body_md: 'A regra de quarentena protege a memória compartilhada contra poluição.',
    });
    const configItem = makeItem({
      scope: 'project',
      tenant_id: 'ten_a',
      project_id: 'repo-a',
      title: 'Configuração do banco local SQLite WAL',
      summary: 'Define busy_timeout em 5000ms e synchronous NORMAL.',
      body_md: 'Configuração obrigatória na abertura do banco local.',
    });
    expect(db.upsertMemoryItem(item).ok).toBe(true);
    expect(db.upsertMemoryItem(configItem).ok).toBe(true);

    // Natural-language PT-BR question with stopwords + plural ("agentes" vs "agente")
    const nlRes = db.searchMemoryCards({
      query: 'Como funciona a quarentena para agentes no escopo project?',
      scopes: ['project'],
      tenantId: 'ten_a',
      projectId: 'repo-a',
    });
    expect(nlRes.ok).toBe(true);
    if (!nlRes.ok) return;
    expect(nlRes.value[0]?.id).toBe(item.id);

    // Stopword-only and punctuation-only queries return [] cleanly without FTS5 syntax errors
    for (const emptyQuery of ['o que e para a com de', 'the and of in for', '*** () "" ::: ---']) {
      const res = db.searchMemoryCards({
        query: emptyQuery,
        scopes: ['project'],
        tenantId: 'ten_a',
        projectId: 'repo-a',
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.value).toEqual([]);
      }
    }

    // Unrelated query containing a single common word ("configuracao") must NOT false-positive
    const noMatch = db.searchMemoryCards({
      query: 'configuracao kubernetes helm ingress istio',
      scopes: ['project'],
      tenantId: 'ten_a',
      projectId: 'repo-a',
    });
    expect(noMatch.ok).toBe(true);
    if (!noMatch.ok) return;
    expect(noMatch.value).toEqual([]);
  });

  it('migrates legacy handoff_packets CHECK constraint to allow antigravity while preserving existing rows', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'mb-legacy-handoff-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'index.sqlite');

    const require = createRequire(import.meta.url);
    const DatabaseConstructor = require('better-sqlite3') as typeof BetterSqlite3;
    const rawDb = new DatabaseConstructor(dbPath);
    const legacyId = generateUlid();
    const legacyInput = {
      repo_id: 'repo-legacy',
      agent_from: 'claude-code' as const,
      branch: 'main',
      head_sha: 'abcdef1',
      diff_stat: '1 file changed',
      modified_files: ['README.md'],
      failing_checks: [],
      summary: 'Legacy handoff before Antigravity support',
      next_steps: ['Continue work'],
      open_questions: [],
      blockers: [],
    };
    const legacyChecksum = computeHandoffChecksum(legacyInput);
    rawDb.exec(`
      CREATE TABLE handoff_packets (
        id TEXT PRIMARY KEY,
        repo_id TEXT NOT NULL,
        agent_from TEXT NOT NULL CHECK (agent_from IN ('claude-code', 'codex')),
        branch TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        diff_stat TEXT NOT NULL,
        modified_files_json TEXT NOT NULL,
        failing_checks_json TEXT NOT NULL DEFAULT '[]',
        summary TEXT NOT NULL,
        next_steps_json TEXT NOT NULL DEFAULT '[]',
        open_questions_json TEXT NOT NULL DEFAULT '[]',
        blockers_json TEXT NOT NULL DEFAULT '[]',
        checksum TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    rawDb
      .prepare(
        `INSERT INTO handoff_packets (
          id, repo_id, agent_from, branch, head_sha, diff_stat,
          modified_files_json, failing_checks_json, summary,
          next_steps_json, open_questions_json, blockers_json,
          checksum, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        legacyId,
        legacyInput.repo_id,
        legacyInput.agent_from,
        legacyInput.branch,
        legacyInput.head_sha,
        legacyInput.diff_stat,
        JSON.stringify(legacyInput.modified_files),
        '[]',
        legacyInput.summary,
        JSON.stringify(legacyInput.next_steps),
        '[]',
        '[]',
        legacyChecksum,
        '2026-12-18T01:00:00Z',
      );
    rawDb.close();

    // Open via LocalDatabase -> triggers automatic transactional migration
    const opened = LocalDatabase.open(dbPath);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    openDbs.push(opened.value);

    // Existing row preserved
    const preserved = opened.value.getLatestHandoffPacket('repo-legacy');
    expect(preserved.ok).toBe(true);
    if (preserved.ok) {
      expect(preserved.value?.id).toBe(legacyId);
      expect(preserved.value?.agent_from).toBe('claude-code');
    }

    // New antigravity handoff succeeds cleanly
    const agyInput = {
      repo_id: 'repo-legacy',
      agent_from: 'antigravity' as const,
      branch: 'feat/agy',
      head_sha: '1234567',
      diff_stat: '2 files changed',
      modified_files: ['src/index.ts'],
      failing_checks: [],
      summary: 'Handoff from Antigravity CLI',
      next_steps: ['Review in Claude Code'],
      open_questions: [],
      blockers: [],
    };
    const agyPacket: HandoffPacket = {
      id: generateUlid(),
      ...agyInput,
      checksum: computeHandoffChecksum(agyInput),
      created_at: '2026-12-18T02:00:00Z',
    };
    expect(opened.value.saveHandoffPacket(agyPacket).ok).toBe(true);
    const latest = opened.value.getLatestHandoffPacket('repo-legacy');
    expect(latest.ok).toBe(true);
    if (latest.ok) {
      expect(latest.value?.agent_from).toBe('antigravity');
      expect(latest.value?.id).toBe(agyPacket.id);
    }
  });

  it('guarantees FTS5/BM25 statistical non-interference across tenants, forbidden scopes, revoked lifecycles, and expired records', async () => {
    const db = await openTempDb();
    const asOf = '2026-12-24T12:00:00.000Z';

    // Seed authorized corpus for tenant A / repo-a (Stage 1 exact AND & Stage 2 relaxed OR)
    const authDoc1 = makeItem({
      scope: 'project',
      tenant_id: 'ten_a',
      project_id: 'repo-a',
      lifecycle: 'active',
      title: 'Pagamento boleto webhook idempotencia',
      summary: 'Garantir idempotencia em webhooks de pagamento.',
      body_md: 'Processar eventos de pagamento com chave idempotente no banco.',
      updated_at: '2026-12-20T10:00:00.000Z',
    });
    const authDoc2 = makeItem({
      scope: 'project',
      tenant_id: 'ten_a',
      project_id: 'repo-a',
      lifecycle: 'active',
      title: 'Conciliacao diaria de pagamento',
      summary: 'Relatorio noturno de boleto e liquidacao.',
      body_md: 'Verifica divergencias de boleto sem repetir cobrancas.',
      updated_at: '2026-12-20T11:00:00.000Z',
    });
    const authDoc3 = makeItem({
      scope: 'project',
      tenant_id: 'ten_a',
      project_id: 'repo-a',
      lifecycle: 'active',
      title: 'Politica de retry para fila',
      summary: 'Backoff exponencial para envio de emails.',
      body_md: 'Sem relacao direta com cobrancas bancarias.',
      updated_at: '2026-12-20T12:00:00.000Z',
    });

    for (const item of [authDoc1, authDoc2, authDoc3]) {
      expect(db.upsertMemoryItem(item).ok).toBe(true);
    }

    const stage1Query = {
      query: 'pagamento boleto',
      scopes: ['project'] as const,
      tenantId: 'ten_a',
      projectId: 'repo-a',
      asOf,
    };
    const stage2Query = {
      query: 'pagamentos boletos webhooks inexistente',
      scopes: ['project'] as const,
      tenantId: 'ten_a',
      projectId: 'repo-a',
      asOf,
    };

    const baselineStage1 = db.searchMemoryCardsWithScores(stage1Query);
    const baselineStage2 = db.searchMemoryCardsWithScores(stage2Query);
    expect(baselineStage1.ok && baselineStage2.ok).toBe(true);
    if (!baselineStage1.ok || !baselineStage2.ok) return;
    expect(baselineStage1.value.length).toBe(2);
    expect(baselineStage2.value.length).toBe(2);
    expect(baselineStage1.value.every((r) => r.score > 0)).toBe(true);
    expect(baselineStage2.value.every((r) => r.score > 0)).toBe(true);

    // 1. Insert massive adversarial noise in OTHER tenant (ten_b), FORBIDDEN scopes (personal, org),
    //    OTHER project (repo-b), INACTIVE lifecycles, and EXPIRED active records (valid_to <= asOf).
    const tenantBIds: string[] = [];
    const inactiveStates: Lifecycle[] = [
      'proposed',
      'superseded',
      'expired',
      'contested',
      'rejected',
    ];

    for (let i = 0; i < 20; i += 1) {
      const otherTenantItem = makeItem({
        scope: 'project',
        tenant_id: 'ten_b',
        project_id: 'repo-a',
        lifecycle: 'active',
        title: `Pagamento pagamento boleto boleto #${String(i)}`,
        summary: 'Pagamento boleto webhook pagamento boleto '.repeat(4).trim(),
        body_md: 'Corpo extremamente longo '.repeat(25) + 'pagamento boleto webhook',
      });
      tenantBIds.push(otherTenantItem.id);
      expect(db.upsertMemoryItem(otherTenantItem).ok).toBe(true);

      const personalItem = makeItem({
        scope: 'personal',
        tenant_id: null,
        project_id: 'repo-a',
        lifecycle: 'active',
        title: `Nota pessoal pagamento boleto #${String(i)}`,
        summary: 'Anotacao pessoal sobre pagamento boleto webhook',
        body_md: 'Texto pessoal que nao pode alterar IDF do escopo project.',
      });
      expect(db.upsertMemoryItem(personalItem).ok).toBe(true);

      const orgItem = makeItem({
        scope: 'org',
        tenant_id: 'ten_a',
        project_id: null,
        lifecycle: 'active',
        title: `Org pagamento boleto #${String(i)}`,
        summary: 'Documento de org fora do escopo autorizado da busca.',
        body_md: 'Pagamento boleto webhook org',
      });
      expect(db.upsertMemoryItem(orgItem).ok).toBe(true);

      const inactiveItem = makeItem({
        scope: 'project',
        tenant_id: 'ten_a',
        project_id: 'repo-a',
        lifecycle: inactiveStates[i % inactiveStates.length]!,
        origin: 'agent',
        title: `Inativo pagamento boleto #${String(i)}`,
        summary: 'Registro revogado ou pendente na mesma fronteira.',
        body_md: 'Pagamento boleto webhook inativo.',
      });
      expect(db.upsertMemoryItem(inactiveItem).ok).toBe(true);

      const expiredActiveItem = makeItem({
        scope: 'project',
        tenant_id: 'ten_a',
        project_id: 'repo-a',
        lifecycle: 'active',
        valid_from: '2026-01-01T00:00:00.000Z',
        valid_to: '2026-12-01T00:00:00.000Z',
        title: `Expirado pagamento boleto #${String(i)}`,
        summary: 'Registro expirado por valid_to <= asOf.',
        body_md: 'Pagamento boleto webhook expirado.',
      });
      expect(db.upsertMemoryItem(expiredActiveItem).ok).toBe(true);
    }

    const afterInsertStage1 = db.searchMemoryCardsWithScores(stage1Query);
    const afterInsertStage2 = db.searchMemoryCardsWithScores(stage2Query);
    expect(afterInsertStage1.ok && afterInsertStage2.ok).toBe(true);
    if (!afterInsertStage1.ok || !afterInsertStage2.ok) return;
    expect(afterInsertStage1.value).toEqual(baselineStage1.value);
    expect(afterInsertStage2.value).toEqual(baselineStage2.value);

    // 2. Mutate documents in forbidden tenant (ten_b) -> authorized results, order, and scores stay identical
    const mutatedOtherTenant = makeItem({
      id: tenantBIds[0]!,
      scope: 'project',
      tenant_id: 'ten_b',
      project_id: 'repo-a',
      lifecycle: 'active',
      title: 'Mutated ten_b pagamento '.repeat(6).trim(),
      summary: 'Updated ten_b document',
      body_md: 'Completely different document length '.repeat(50),
      version: 2,
    });
    expect(db.upsertMemoryItem(mutatedOtherTenant).ok).toBe(true);

    const afterMutateStage1 = db.searchMemoryCardsWithScores(stage1Query);
    const afterMutateStage2 = db.searchMemoryCardsWithScores(stage2Query);
    expect(afterMutateStage1.ok && afterMutateStage2.ok).toBe(true);
    if (!afterMutateStage1.ok || !afterMutateStage2.ok) return;
    expect(afterMutateStage1.value).toEqual(baselineStage1.value);
    expect(afterMutateStage2.value).toEqual(baselineStage2.value);

    // 3. Revoke & purge tenant B -> authorized results, order, and scores stay identical
    const purgeRes = db.purgeTenantRecords('ten_b');
    expect(purgeRes.ok).toBe(true);

    const afterRevokeStage1 = db.searchMemoryCardsWithScores(stage1Query);
    const afterRevokeStage2 = db.searchMemoryCardsWithScores(stage2Query);
    expect(afterRevokeStage1.ok && afterRevokeStage2.ok).toBe(true);
    if (!afterRevokeStage1.ok || !afterRevokeStage2.ok) return;
    expect(afterRevokeStage1.value).toEqual(baselineStage1.value);
    expect(afterRevokeStage2.value).toEqual(baselineStage2.value);
  });

  it('migrates legacy memory_items without fts_doc_tokens cleanly and computes isolated BM25 scores', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'mb-legacy-fts-tokens-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'index.sqlite');

    const require = createRequire(import.meta.url);
    const DatabaseConstructor = require('better-sqlite3') as typeof BetterSqlite3;
    const rawDb = new DatabaseConstructor(dbPath);
    const legacyItem = makeItem({
      scope: 'personal',
      tenant_id: null,
      project_id: 'repo-legacy',
      title: 'Migracao limpa de indice FTS5',
      summary: 'Banco legado sem coluna fts_doc_tokens.',
      body_md: 'Deve preencher fts_doc_tokens automaticamente na abertura.',
    });
    rawDb.exec(`
      CREATE TABLE memory_items (
        id TEXT PRIMARY KEY,
        tenant_id TEXT,
        project_id TEXT,
        scope TEXT NOT NULL CHECK (scope IN ('personal', 'project', 'org')),
        epistemic_type TEXT NOT NULL CHECK (epistemic_type IN ('observation', 'proposal', 'decision', 'constraint', 'gotcha')),
        lifecycle TEXT NOT NULL CHECK (lifecycle IN ('proposed', 'active', 'superseded', 'expired', 'contested', 'rejected')),
        origin TEXT NOT NULL CHECK (origin IN ('human', 'agent')),
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        body_md TEXT NOT NULL,
        valid_from TEXT NOT NULL,
        valid_to TEXT,
        replaces_id TEXT,
        related_paths_json TEXT NOT NULL DEFAULT '[]',
        commit_sha TEXT,
        provenance_json TEXT NOT NULL,
        file_path TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        content_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE memory_items_fts USING fts5(
        id UNINDEXED,
        title,
        summary,
        body_md,
        related_paths_json,
        content='memory_items',
        content_rowid='rowid',
        tokenize='unicode61 remove_diacritics 2'
      );
      CREATE TRIGGER memory_items_ai AFTER INSERT ON memory_items BEGIN
        INSERT INTO memory_items_fts(rowid, id, title, summary, body_md, related_paths_json)
        VALUES (new.rowid, new.id, new.title, new.summary, new.body_md, new.related_paths_json);
      END;
    `);
    rawDb
      .prepare(
        `INSERT INTO memory_items (
          id, tenant_id, project_id, scope, epistemic_type, lifecycle, origin,
          title, summary, body_md, valid_from, valid_to, replaces_id,
          related_paths_json, commit_sha, provenance_json, file_path,
          version, content_hash, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        legacyItem.id,
        legacyItem.tenant_id,
        legacyItem.project_id,
        legacyItem.scope,
        legacyItem.epistemic_type,
        legacyItem.lifecycle,
        legacyItem.origin,
        legacyItem.title,
        legacyItem.summary,
        legacyItem.body_md,
        legacyItem.valid_from,
        legacyItem.valid_to,
        legacyItem.replaces_id,
        JSON.stringify(legacyItem.related_paths),
        legacyItem.commit_sha,
        JSON.stringify(legacyItem.provenance),
        null,
        legacyItem.version,
        legacyItem.content_hash,
        legacyItem.updated_at,
      );
    rawDb.close();

    const opened = LocalDatabase.open(dbPath);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    openDbs.push(opened.value);

    expect(opened.value.getTableColumns('memory_items')).toContain('fts_doc_tokens');
    const searchRes = opened.value.searchMemoryCardsWithScores({
      query: 'migracao indice FTS5',
      scopes: ['personal'],
      projectId: 'repo-legacy',
    });
    expect(searchRes.ok).toBe(true);
    if (!searchRes.ok) return;
    expect(searchRes.value).toHaveLength(1);
    expect(searchRes.value[0]?.card.id).toBe(legacyItem.id);
    expect(searchRes.value[0]?.score).toBeGreaterThan(0);
  });
});
