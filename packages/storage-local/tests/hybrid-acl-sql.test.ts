import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { computeMemoryContentHash, generateUlid, type MemoryItem } from '@memorybox/core';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalDatabase } from '../src/index.js';

const tempDirs: string[] = [];
const openDbs: LocalDatabase[] = [];
const AS_OF = '2026-12-21T12:30:00.000Z';

async function openTempDb(): Promise<LocalDatabase> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'memorybox-acl-sql-'));
  tempDirs.push(dir);
  const res = LocalDatabase.open(path.join(dir, 'index.sqlite'));
  if (!res.ok) {
    throw res.error;
  }
  openDbs.push(res.value);
  return res.value;
}

function makeItem(overrides: Partial<MemoryItem> & { token: string }): MemoryItem {
  const { token, ...rest } = overrides;
  const title = rest.title ?? `Regra sobre ${token}`;
  const summary = rest.summary ?? `Resumo com ${token}`;
  const bodyMd = rest.body_md ?? `Corpo detalhado ${token}`;
  return {
    id: rest.id ?? generateUlid(),
    tenant_id: rest.tenant_id !== undefined ? rest.tenant_id : null,
    project_id: rest.project_id !== undefined ? rest.project_id : 'repo_acl',
    scope: rest.scope ?? 'project',
    epistemic_type: rest.epistemic_type ?? 'observation',
    lifecycle: rest.lifecycle ?? 'active',
    origin: rest.origin ?? 'human',
    title,
    summary,
    body_md: bodyMd,
    valid_from: rest.valid_from ?? '2026-01-01T00:00:00.000Z',
    valid_to: rest.valid_to !== undefined ? rest.valid_to : null,
    replaces_id: null,
    related_paths: rest.related_paths ?? [],
    commit_sha: null,
    provenance: { author_id: 'renan', source_ref: 'test' },
    version: 1,
    content_hash: computeMemoryContentHash({ title, summary, body_md: bodyMd }),
    updated_at: rest.updated_at ?? '2026-12-20T12:00:00.000Z',
    ...(rest.audience !== undefined ? { audience: rest.audience } : {}),
  } as MemoryItem;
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

describe('SEC-009 ACL enforced in SQL for FTS5 search (searchMemoryCardsWithScores)', () => {
  it('never returns a project item outside allowedProjectIds, even with a perfect BM25 match', async () => {
    const db = await openTempDb();
    const inAllowed = makeItem({ token: 'faturamentoxyz', project_id: 'repo_ok' });
    const outOfAllowed = makeItem({ token: 'faturamentoxyz', project_id: 'repo_forbidden' });
    expect(db.upsertMemoryItem(inAllowed).ok).toBe(true);
    expect(db.upsertMemoryItem(outOfAllowed).ok).toBe(true);

    const res = db.searchMemoryCardsWithScores({
      query: 'faturamentoxyz',
      scopes: ['project'],
      allowedProjectIds: ['repo_ok'],
      asOf: AS_OF,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const ids = res.value.map((entry) => entry.card.id);
    expect(ids).toContain(inAllowed.id);
    expect(ids).not.toContain(outOfAllowed.id);
  });

  it('empty allowedProjectIds admits only project-less items', async () => {
    const db = await openTempDb();
    const projectless = makeItem({ token: 'calendariozeta', project_id: null, scope: 'org' });
    const projectBound = makeItem({ token: 'calendariozeta', project_id: 'repo_ok' });
    expect(db.upsertMemoryItem(projectless).ok).toBe(true);
    expect(db.upsertMemoryItem(projectBound).ok).toBe(true);

    const res = db.searchMemoryCardsWithScores({
      query: 'calendariozeta',
      scopes: ['project', 'org'],
      allowedProjectIds: [],
      asOf: AS_OF,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const ids = res.value.map((entry) => entry.card.id);
    expect(ids).toEqual([projectless.id]);
  });

  it('excludes superseded, expired and contested items in SQL (lifecycle active + valid_to)', async () => {
    const db = await openTempDb();
    const active = makeItem({ token: 'vigenciaomega' });
    const superseded = makeItem({ token: 'vigenciaomega', lifecycle: 'superseded' });
    const expired = makeItem({ token: 'vigenciaomega', valid_to: '2026-12-01T00:00:00.000Z' });
    const contested = makeItem({ token: 'vigenciaomega', lifecycle: 'contested' });
    for (const item of [active, superseded, expired, contested]) {
      expect(db.upsertMemoryItem(item).ok).toBe(true);
    }

    const res = db.searchMemoryCardsWithScores({
      query: 'vigenciaomega',
      scopes: ['project'],
      asOf: AS_OF,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.map((entry) => entry.card.id)).toEqual([active.id]);
  });

  it('excludes personal scope when the caller does not request it', async () => {
    const db = await openTempDb();
    const personal = makeItem({ token: 'diariosecreto', scope: 'personal', project_id: null });
    const project = makeItem({ token: 'diariosecreto', scope: 'project' });
    expect(db.upsertMemoryItem(personal).ok).toBe(true);
    expect(db.upsertMemoryItem(project).ok).toBe(true);

    const res = db.searchMemoryCardsWithScores({
      query: 'diariosecreto',
      scopes: ['project', 'org'],
      asOf: AS_OF,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.map((entry) => entry.card.id)).toEqual([project.id]);
  });

  it('excludes restricted-audience items in SQL when excludeAudienceTags is provided (case-insensitive)', async () => {
    const db = await openTempDb();
    const restricted = makeItem({ token: 'regraintern', audience: ['Restricted'] });
    const open = makeItem({ token: 'regraintern', audience: ['orchestrator'] });
    const untagged = makeItem({ token: 'regraintern' });
    for (const item of [restricted, open, untagged]) {
      expect(db.upsertMemoryItem(item).ok).toBe(true);
    }

    const filtered = db.searchMemoryCardsWithScores({
      query: 'regraintern',
      scopes: ['project'],
      excludeAudienceTags: ['restricted', 'human-only'],
      asOf: AS_OF,
    });
    expect(filtered.ok).toBe(true);
    if (!filtered.ok) return;
    const filteredIds = filtered.value.map((entry) => entry.card.id);
    expect(filteredIds).not.toContain(restricted.id);
    expect(filteredIds).toContain(open.id);
    expect(filteredIds).toContain(untagged.id);

    const unfiltered = db.searchMemoryCardsWithScores({
      query: 'regraintern',
      scopes: ['project'],
      asOf: AS_OF,
    });
    expect(unfiltered.ok && unfiltered.value.map((e) => e.card.id)).toContain(restricted.id);
  });

  it('includeOrgScope admits org items with any project_id while keeping project isolation', async () => {
    const db = await openTempDb();
    const orgAny = makeItem({ token: 'politicaorg', scope: 'org', project_id: 'repo_other' });
    const projectOther = makeItem({
      token: 'politicaorg',
      scope: 'project',
      project_id: 'repo_other',
    });
    const projectMine = makeItem({
      token: 'politicaorg',
      scope: 'project',
      project_id: 'repo_mine',
    });
    for (const item of [orgAny, projectOther, projectMine]) {
      expect(db.upsertMemoryItem(item).ok).toBe(true);
    }

    const res = db.searchMemoryCardsWithScores({
      query: 'politicaorg',
      scopes: ['project', 'org'],
      projectId: 'repo_mine',
      includeOrgScope: true,
      asOf: AS_OF,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const ids = res.value.map((entry) => entry.card.id);
    expect(ids).toContain(orgAny.id);
    expect(ids).toContain(projectMine.id);
    expect(ids).not.toContain(projectOther.id);
  });
});

describe('SEC-009 ACL enforced in SQL for compile listing (listActiveItemsForCompile)', () => {
  it('hydrates only requested ids and still applies every ACL clause', async () => {
    const db = await openTempDb();
    const allowed = makeItem({ token: 'hidratacao', project_id: 'repo_ok' });
    const forbidden = makeItem({ token: 'hidratacao', project_id: 'repo_forbidden' });
    const restricted = makeItem({
      token: 'hidratacao',
      project_id: 'repo_ok',
      audience: ['restricted'],
    });
    for (const item of [allowed, forbidden, restricted]) {
      expect(db.upsertMemoryItem(item).ok).toBe(true);
    }

    const res = db.listActiveItemsForCompile({
      scopes: ['project'],
      tenantId: null,
      projectId: 'repo_ok',
      allowedProjectIds: ['repo_ok'],
      asOf: AS_OF,
      ids: [allowed.id, forbidden.id, restricted.id],
      excludeAudienceTags: ['restricted'],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.map((item) => item.id)).toEqual([allowed.id]);

    const empty = db.listActiveItemsForCompile({
      scopes: ['project'],
      tenantId: null,
      projectId: 'repo_ok',
      asOf: AS_OF,
      ids: [],
    });
    expect(empty.ok && empty.value).toEqual([]);
  });
});

describe('row validation memo (mapRowToMemoryItem)', () => {
  it('returns equal items for repeated reads, with independent copies that never alias the cache', async () => {
    const db = await openTempDb();
    const item = makeItem({
      token: 'memoriaxyz',
      related_paths: ['packages/a.ts'],
      audience: ['orchestrator'],
    });
    expect(db.upsertMemoryItem(item).ok).toBe(true);
    const access = { scopes: ['project'] as const, tenantId: null };

    const first = db.getMemoryItemById(item.id, access);
    expect(first.ok).toBe(true);
    if (!first.ok || first.value === null) return;
    // Mutate the first copy aggressively; the next read must be unaffected.
    first.value.related_paths.push('mutated.ts');
    first.value.provenance.author_id = 'mutated';
    first.value.audience?.push('mutated');

    const second = db.getMemoryItemById(item.id, access);
    expect(second.ok).toBe(true);
    if (!second.ok || second.value === null) return;
    expect(second.value.related_paths).toEqual(['packages/a.ts']);
    expect(second.value.provenance.author_id).toBe('renan');
    expect(second.value.audience).toEqual(['orchestrator']);
    expect(second.value).not.toBe(first.value);
  });

  it('reflects a changed row immediately (cache key covers every mapped column)', async () => {
    const db = await openTempDb();
    const item = makeItem({ token: 'mudancaxyz' });
    expect(db.upsertMemoryItem(item).ok).toBe(true);
    const access = { scopes: ['project'] as const, tenantId: null };

    const before = db.getMemoryItemById(item.id, access);
    expect(before.ok && before.value?.title).toBe(item.title);

    const changed = { ...item, title: 'Titulo novo sem cache velho', version: item.version + 1 };
    expect(db.upsertMemoryItem(changed).ok).toBe(true);
    const after = db.getMemoryItemById(item.id, access);
    expect(after.ok && after.value?.title).toBe('Titulo novo sem cache velho');
  });
});

describe('vector search (memory_item_embeddings) — SQL ACL before cosine', () => {
  const DIMS = 384;
  const unit = (axis: number): Float32Array => {
    const v = new Float32Array(DIMS);
    v[axis] = 1;
    return v;
  };

  it('a forbidden item with similarity 1.0 never leaks (ACL is applied in SQL, not post-filtered)', async () => {
    const db = await openTempDb();
    const query = unit(0);
    const allowed = makeItem({
      token: 'vetorok',
      project_id: 'repo_acl',
      updated_at: '2026-12-20T12:00:00.000Z',
    });
    const otherProject = makeItem({ token: 'vetorok', project_id: 'repo_other' });
    const superseded = makeItem({
      token: 'vetorok',
      project_id: 'repo_acl',
      lifecycle: 'superseded',
    });
    const restricted = makeItem({
      token: 'vetorok',
      project_id: 'repo_acl',
      audience: ['Restricted'],
    });
    for (const item of [allowed, otherProject, superseded, restricted]) {
      expect(db.upsertMemoryItem(item).ok).toBe(true);
    }
    expect(
      db.upsertMemoryItemEmbeddings(
        [allowed, otherProject, superseded, restricted].map((item) => ({
          item_id: item.id,
          model_id: 'test-model',
          content_hash: item.content_hash,
          vector: query,
          updated_at: AS_OF,
        })),
      ).ok,
    ).toBe(true);

    const res = db.searchEmbeddingsForCompile({
      scopes: ['project', 'org'],
      tenantId: null,
      projectId: 'repo_acl',
      allowedProjectIds: ['repo_acl'],
      includeGlobalPersonal: false,
      excludeAudienceTags: ['restricted'],
      asOf: AS_OF,
      modelId: 'test-model',
      queryVector: query,
      minCosine: 0.5,
      limit: 20,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.map((entry) => entry.id)).toEqual([allowed.id]);
    expect(res.value[0]?.score).toBeCloseTo(1, 5);
  });

  it('empty allowedProjectIds yields no vector hits for project items', async () => {
    const db = await openTempDb();
    const item = makeItem({ token: 'vetorvazio', project_id: 'repo_acl' });
    expect(db.upsertMemoryItem(item).ok).toBe(true);
    expect(
      db.upsertMemoryItemEmbeddings([
        {
          item_id: item.id,
          model_id: 'test-model',
          content_hash: item.content_hash,
          vector: unit(1),
          updated_at: AS_OF,
        },
      ]).ok,
    ).toBe(true);
    const res = db.searchEmbeddingsForCompile({
      scopes: ['project'],
      tenantId: null,
      projectId: 'repo_acl',
      allowedProjectIds: [],
      includeGlobalPersonal: false,
      asOf: AS_OF,
      modelId: 'test-model',
      queryVector: unit(1),
      minCosine: 0.5,
      limit: 20,
    });
    expect(res.ok && res.value.length).toBe(0);
  });

  it('applies minCosine, ranks by score desc, and ignores other models', async () => {
    const db = await openTempDb();
    const near = makeItem({ token: 'limiarperto', project_id: 'repo_acl' });
    const far = makeItem({ token: 'limiarlonge', project_id: 'repo_acl' });
    const otherModel = makeItem({ token: 'limiarmodelo', project_id: 'repo_acl' });
    for (const item of [near, far, otherModel]) {
      expect(db.upsertMemoryItem(item).ok).toBe(true);
    }
    const nearVec = new Float32Array(DIMS);
    nearVec[0] = 0.9;
    nearVec[1] = 0.1;
    const farVec = new Float32Array(DIMS);
    farVec[0] = 0.5;
    farVec[1] = 0.866;
    expect(
      db.upsertMemoryItemEmbeddings([
        {
          item_id: near.id,
          model_id: 'test-model',
          content_hash: near.content_hash,
          vector: nearVec,
          updated_at: AS_OF,
        },
        {
          item_id: far.id,
          model_id: 'test-model',
          content_hash: far.content_hash,
          vector: farVec,
          updated_at: AS_OF,
        },
        {
          item_id: otherModel.id,
          model_id: 'other-model',
          content_hash: otherModel.content_hash,
          vector: unit(0),
          updated_at: AS_OF,
        },
      ]).ok,
    ).toBe(true);
    const res = db.searchEmbeddingsForCompile({
      scopes: ['project'],
      tenantId: null,
      projectId: 'repo_acl',
      allowedProjectIds: ['repo_acl'],
      includeGlobalPersonal: false,
      asOf: AS_OF,
      modelId: 'test-model',
      queryVector: unit(0),
      minCosine: 0.88,
      limit: 20,
    });
    expect(res.ok && res.value.map((entry) => entry.id)).toEqual([near.id]);
  });

  it('lists only active items missing an embedding or whose content_hash changed', async () => {
    const db = await openTempDb();
    const active = makeItem({ token: 'incrementalum', project_id: 'repo_acl' });
    const inactive = makeItem({
      token: 'incrementaldois',
      project_id: 'repo_acl',
      lifecycle: 'superseded',
    });
    expect(db.upsertMemoryItem(active).ok).toBe(true);
    expect(db.upsertMemoryItem(inactive).ok).toBe(true);

    const before = db.listEmbeddingCandidates('test-model', 50);
    expect(before.ok && before.value.map((c) => c.id)).toEqual([active.id]);

    expect(
      db.upsertMemoryItemEmbeddings([
        {
          item_id: active.id,
          model_id: 'test-model',
          content_hash: active.content_hash,
          vector: unit(2),
          updated_at: AS_OF,
        },
      ]).ok,
    ).toBe(true);
    const settled = db.listEmbeddingCandidates('test-model', 50);
    expect(settled.ok && settled.value.length).toBe(0);

    const edited = makeItem({
      id: active.id,
      token: 'incrementalum-editado',
      project_id: 'repo_acl',
    });
    expect(db.upsertMemoryItem(edited).ok).toBe(true);
    const stale = db.listEmbeddingCandidates('test-model', 50);
    expect(stale.ok && stale.value.map((c) => c.id)).toEqual([active.id]);
  });
});
