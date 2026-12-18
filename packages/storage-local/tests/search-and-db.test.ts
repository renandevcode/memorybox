import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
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
});
