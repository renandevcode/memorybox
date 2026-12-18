import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { computeMemoryContentHash, generateUlid, type MemoryItem } from '@memorybox/core';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalStorage } from '../src/index.js';

const tempDirs: string[] = [];
const openStorages: LocalStorage[] = [];

async function createWorkspace(): Promise<{ root: string; vaultDir: string; dbPath: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'memorybox-reindex-test-'));
  tempDirs.push(root);
  return {
    root,
    vaultDir: path.join(root, 'personal'),
    dbPath: path.join(root, 'index.sqlite'),
  };
}

function makePersonalItem(overrides: Partial<MemoryItem> = {}): MemoryItem {
  const title = overrides.title ?? 'Decisão sobre índice reconstruível';
  const summary = overrides.summary ?? 'SQLite é índice derivado e pode ser apagado.';
  const bodyMd = overrides.body_md ?? 'Todo arquivo Markdown no cofre pessoal é canônico.';

  return {
    id: overrides.id ?? generateUlid(),
    tenant_id: null,
    project_id: overrides.project_id !== undefined ? overrides.project_id : 'memorybox',
    scope: 'personal',
    epistemic_type: overrides.epistemic_type ?? 'decision',
    lifecycle: overrides.lifecycle ?? 'active',
    origin: overrides.origin ?? 'human',
    title,
    summary,
    body_md: bodyMd,
    valid_from: overrides.valid_from ?? '2026-12-18T03:00:00Z',
    valid_to: null,
    replaces_id: null,
    related_paths: overrides.related_paths ?? ['packages/storage-local/src/local-storage.ts'],
    commit_sha: overrides.commit_sha !== undefined ? overrides.commit_sha : '12fd751',
    provenance: {
      author_id: 'usr_local',
      source_ref: 'session:test',
    },
    version: overrides.version ?? 1,
    content_hash: computeMemoryContentHash({ title, summary, body_md: bodyMd }),
    updated_at: overrides.updated_at ?? '2026-12-18T03:00:00Z',
  };
}

afterEach(async () => {
  while (openStorages.length > 0) {
    openStorages.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('LocalStorage reindex() disaster recovery proof', () => {
  it('deletes index.sqlite (+ WAL/SHM) from disk and restores 100% of FTS5 search and items via reindex()', async () => {
    const { vaultDir, dbPath } = await createWorkspace();

    const firstOpen = LocalStorage.open({ vaultDir, dbPath });
    expect(firstOpen.ok).toBe(true);
    if (!firstOpen.ok) return;
    const storage1 = firstOpen.value;
    openStorages.push(storage1);

    const item1 = makePersonalItem({
      epistemic_type: 'gotcha',
      project_id: 'memorybox',
      title: 'Atenção à configuração WAL do SQLite',
      summary: 'Sempre habilitar journal_mode WAL e busy_timeout 5000.',
      body_md: 'Sem WAL e busy_timeout, leituras concorrentes podem falhar com SQLITE_BUSY.',
      related_paths: ['packages/storage-local/src/db.ts'],
    });
    const item2 = makePersonalItem({
      epistemic_type: 'decision',
      project_id: 'memorybox',
      title: 'Frontmatter YAML canônico para migração',
      summary: 'Arquivos Markdown no cofre pessoal são a fonte da verdade.',
      body_md: 'A reconstrução do índice SQLite lê recursivamente todos os arquivos .md.',
      related_paths: ['packages/storage-local/src/markdown.ts'],
    });
    const item3 = makePersonalItem({
      epistemic_type: 'constraint',
      project_id: 'other-repo',
      title: 'Orçamento de bootstrap',
      summary: 'Nunca ultrapassar 1500 tokens no context_bootstrap.',
      body_md: 'Retornar cartões compactos na busca e expandir sob demanda com memory_get.',
    });

    for (const item of [item1, item2, item3]) {
      const saved = await storage1.savePersonalItem(item);
      expect(saved.ok).toBe(true);
    }

    // Confirm search works before disaster
    const preSearch = storage1.search({
      query: 'configuracao WAL',
      scopes: ['personal'],
      projectId: 'memorybox',
    });
    expect(preSearch.ok).toBe(true);
    if (!preSearch.ok) return;
    expect(preSearch.value.map((c) => c.id)).toEqual([item1.id]);

    // Close and physically delete the SQLite database + WAL/SHM files
    storage1.close();
    for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      if (existsSync(file)) {
        await unlink(file);
      }
    }
    expect(existsSync(dbPath)).toBe(false);

    // Reopen fresh empty SQLite against the same Markdown vault
    const secondOpen = LocalStorage.open({ vaultDir, dbPath });
    expect(secondOpen.ok).toBe(true);
    if (!secondOpen.ok) return;
    const storage2 = secondOpen.value;
    openStorages.push(storage2);

    // Before reindex, SQLite is empty
    const emptySearch = storage2.search({ query: 'configuracao', scopes: ['personal'] });
    expect(emptySearch.ok).toBe(true);
    if (emptySearch.ok) {
      expect(emptySearch.value).toHaveLength(0);
    }

    // Rebuild 100% from Markdown files
    const reportRes = await storage2.reindex();
    expect(reportRes.ok).toBe(true);
    if (!reportRes.ok) return;
    expect(reportRes.value.indexedCount).toBe(3);
    expect(reportRes.value.skippedCount).toBe(0);
    expect(reportRes.value.hashDriftFiles).toEqual([]);
    expect(reportRes.value.errors).toEqual([]);

    // Verify FTS5 search with PT-BR diacritics folding is 100% restored
    const restoredWal = storage2.search({
      query: 'configuracao WAL',
      scopes: ['personal'],
      projectId: 'memorybox',
    });
    expect(restoredWal.ok).toBe(true);
    if (!restoredWal.ok) return;
    expect(restoredWal.value.map((c) => c.id)).toEqual([item1.id]);

    const restoredMigration = storage2.search({
      query: 'migracao canonico',
      scopes: ['personal'],
      projectId: 'memorybox',
    });
    expect(restoredMigration.ok).toBe(true);
    if (!restoredMigration.ok) return;
    expect(restoredMigration.value.map((c) => c.id)).toEqual([item2.id]);

    const restoredOtherRepo = storage2.search({
      query: '1500 tokens',
      scopes: ['personal'],
      projectId: 'other-repo',
    });
    expect(restoredOtherRepo.ok).toBe(true);
    if (!restoredOtherRepo.ok) return;
    expect(restoredOtherRepo.value.map((c) => c.id)).toEqual([item3.id]);

    // Full item expansion via getById matches original Markdown content
    const fullItem1 = storage2.getById(item1.id, { scopes: ['personal'] });
    expect(fullItem1.ok).toBe(true);
    if (fullItem1.ok) {
      expect(fullItem1.value).toEqual(item1);
    }
  });

  it('recomputes drifted content_hash on manual edits, removes deleted files, and preserves non-personal rows', async () => {
    const { vaultDir, dbPath } = await createWorkspace();

    const opened = LocalStorage.open({ vaultDir, dbPath });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const storage = opened.value;
    openStorages.push(storage);

    const editable = makePersonalItem({
      title: 'Nota para edição manual',
      body_md: 'Conteúdo inicial da nota.',
    });
    const toDelete = makePersonalItem({
      title: 'Nota temporária removível',
      body_md: 'Palavra exclusiva efemera.',
    });

    const w1 = await storage.savePersonalItem(editable);
    const w2 = await storage.savePersonalItem(toDelete);
    expect(w1.ok && w2.ok).toBe(true);
    if (!w1.ok || !w2.ok) return;

    // Also index a project-scoped item (not in personal vault) to ensure reindex preserves it
    const projectItem: MemoryItem = {
      ...makePersonalItem({
        title: 'Decisão compartilhada do projeto',
        body_md: 'Deve permanecer no índice durante reindex pessoal.',
      }),
      scope: 'project',
      tenant_id: 'ten_a',
    };
    expect(storage.upsertIndexedItem(projectItem).ok).toBe(true);

    // Manually edit the Markdown file on disk without updating content_hash
    const editableFullPath = path.join(vaultDir, w1.value.relativePath);
    const raw = await readFile(editableFullPath, 'utf8');
    await writeFile(
      editableFullPath,
      raw.replace('Conteúdo inicial da nota.', 'Conteúdo revisado manualmente com termo xpto99.'),
      'utf8',
    );

    // Manually delete the second Markdown file from disk
    await unlink(path.join(vaultDir, w2.value.relativePath));

    // Reindex in default mode: recomputes hash and records hashDriftFiles
    const reportRes = await storage.reindex();
    expect(reportRes.ok).toBe(true);
    if (!reportRes.ok) return;
    expect(reportRes.value.indexedCount).toBe(1);
    expect(reportRes.value.hashDriftFiles).toEqual([w1.value.relativePath]);
    expect(reportRes.value.errors).toEqual([]);

    // New manually edited term is searchable
    const editedSearch = storage.search({ query: 'xpto99', scopes: ['personal'] });
    expect(editedSearch.ok).toBe(true);
    if (editedSearch.ok) {
      expect(editedSearch.value.map((c) => c.id)).toEqual([editable.id]);
    }

    // Deleted file is no longer in SQLite/FTS5
    const deletedSearch = storage.search({ query: 'efemera', scopes: ['personal'] });
    expect(deletedSearch.ok).toBe(true);
    if (deletedSearch.ok) {
      expect(deletedSearch.value).toHaveLength(0);
    }

    // Non-personal project item remained intact
    const projectSearch = storage.search({
      query: 'compartilhada',
      scopes: ['project'],
      tenantId: 'ten_a',
    });
    expect(projectSearch.ok).toBe(true);
    if (projectSearch.ok) {
      expect(projectSearch.value.map((c) => c.id)).toEqual([projectItem.id]);
    }

    // Reindex with strictHash: true reports CONTENT_HASH_MISMATCH
    const strictReport = await storage.reindex({ strictHash: true });
    expect(strictReport.ok).toBe(true);
    if (strictReport.ok) {
      expect(strictReport.value.indexedCount).toBe(0);
      expect(strictReport.value.skippedCount).toBe(1);
      expect(strictReport.value.errors[0]?.code).toBe('CONTENT_HASH_MISMATCH');
    }
  });
});
