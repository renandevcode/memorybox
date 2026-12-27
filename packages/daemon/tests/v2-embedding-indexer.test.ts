import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { computeMemoryContentHash, generateUlid, type MemoryItem } from '@memorybox/core';
import { LocalStorage } from '@memorybox/storage-local';
import { afterEach, describe, expect, it } from 'vitest';
import { EMBEDDING_DIMS } from '../src/v2/embeddings/model-manifest.js';
import type { EmbeddingProvider } from '../src/v2/embeddings/local-embedder.js';
import { EmbeddingIndexer } from '../src/v2/embeddings/embedding-indexer.js';

const AS_OF = '2026-12-21T12:30:00.000Z';
const REPO = 'repo_idx';
const MODEL = 'fake-model';
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/** Deterministic fake: a text containing "zebrafish" points to axis 7, anything else to axis 9. */
function axisVector(text: string): Float32Array {
  const v = new Float32Array(EMBEDDING_DIMS);
  v[text.toLowerCase().includes('zebrafish') ? 7 : 9] = 1;
  return v;
}

function makeProvider(calls: { passages: number }): EmbeddingProvider {
  return {
    modelId: MODEL,
    embedQuery: async (text) => axisVector(text),
    embedPassage: async (text) => {
      calls.passages += 1;
      return axisVector(text);
    },
  };
}

function makeItem(overrides: Partial<MemoryItem> & { title: string }): MemoryItem {
  const summary = overrides.summary ?? `Resumo ${overrides.title}`;
  const bodyMd = overrides.body_md ?? `Corpo ${overrides.title}`;
  return {
    id: overrides.id ?? generateUlid(),
    tenant_id: null,
    project_id: REPO,
    scope: 'project',
    epistemic_type: 'observation',
    lifecycle: overrides.lifecycle ?? 'active',
    origin: 'human',
    title: overrides.title,
    summary,
    body_md: bodyMd,
    valid_from: '2026-01-01T00:00:00.000Z',
    valid_to: null,
    replaces_id: null,
    related_paths: [],
    commit_sha: null,
    provenance: { author_id: 'renan', source_ref: 'test' },
    version: 1,
    content_hash: computeMemoryContentHash({ title: overrides.title, summary, body_md: bodyMd }),
    updated_at: '2026-12-20T12:00:00.000Z',
  } as MemoryItem;
}

function openStorage(): LocalStorage {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-indexer-'));
  tempDirs.push(dir);
  const res = LocalStorage.open({
    vaultDir: path.join(dir, 'personal'),
    dbPath: path.join(dir, 'index.sqlite'),
  });
  if (!res.ok) throw res.error;
  return res.value;
}

function wire(storage: LocalStorage, calls: { passages: number }) {
  const indexer = new EmbeddingIndexer({
    storage,
    embedder: makeProvider(calls),
    nowIso: () => AS_OF,
    debounceMs: 0,
  });
  storage.onActiveItemWritten(() => indexer.schedule());
  return indexer;
}

function vectorHitIds(storage: LocalStorage, query: string): string[] {
  const res = storage.searchEmbeddingsForCompile({
    scopes: ['project'],
    tenantId: null,
    projectId: REPO,
    allowedProjectIds: [REPO],
    includeGlobalPersonal: false,
    asOf: AS_OF,
    modelId: MODEL,
    queryVector: axisVector(query),
    minCosine: 0.3,
    limit: 20,
  });
  if (!res.ok) throw res.error;
  return res.value.map((entry) => entry.id);
}

describe('background embedding indexing on active writes (Etapa 1b)', () => {
  it('indexes an item saved as active and finds it in vector search without any manual script', async () => {
    const storage = openStorage();
    const calls = { passages: 0 };
    const indexer = wire(storage, calls);
    indexer.enable();

    const item = makeItem({ title: 'Peixe zebrafish em testes de regressão' });
    expect(storage.upsertIndexedItem(item).ok).toBe(true);
    await indexer.whenIdle();

    expect(calls.passages).toBe(1);
    expect(vectorHitIds(storage, 'zebrafish')).toEqual([item.id]);
    storage.close();
  });

  it('indexes an item when it is promoted to active, but not while it is only proposed', async () => {
    const storage = openStorage();
    const calls = { passages: 0 };
    const indexer = wire(storage, calls);
    indexer.enable();

    const id = generateUlid();
    const proposed = makeItem({
      id,
      title: 'Peixe zebrafish proposto',
      lifecycle: 'proposed' as MemoryItem['lifecycle'],
    });
    expect(storage.upsertIndexedItem(proposed).ok).toBe(true);
    await indexer.whenIdle();
    expect(calls.passages).toBe(0);
    expect(vectorHitIds(storage, 'zebrafish')).toEqual([]);

    const promoted = makeItem({ id, title: 'Peixe zebrafish proposto', lifecycle: 'active' });
    expect(storage.upsertIndexedItem(promoted).ok).toBe(true);
    await indexer.whenIdle();
    expect(calls.passages).toBe(1);
    expect(vectorHitIds(storage, 'zebrafish')).toEqual([id]);
    storage.close();
  });

  it('does nothing before the model is enabled (missing model never triggers indexing errors)', async () => {
    const storage = openStorage();
    const calls = { passages: 0 };
    const indexer = wire(storage, calls);
    expect(storage.upsertIndexedItem(makeItem({ title: 'zebrafish antes do warmup' })).ok).toBe(
      true,
    );
    await indexer.whenIdle();
    expect(calls.passages).toBe(0);
    storage.close();
  });

  it('reports embedder failures through onError instead of swallowing them', async () => {
    const storage = openStorage();
    const errors: string[] = [];
    const indexer = new EmbeddingIndexer({
      storage,
      embedder: {
        modelId: MODEL,
        embedQuery: async () => axisVector('q'),
        embedPassage: async () => {
          throw new Error('inference exploded');
        },
      },
      nowIso: () => AS_OF,
      debounceMs: 0,
      onError: (message) => errors.push(message),
    });
    storage.onActiveItemWritten(() => indexer.schedule());
    indexer.enable();
    expect(storage.upsertIndexedItem(makeItem({ title: 'zebrafish com falha' })).ok).toBe(true);
    await indexer.whenIdle();
    expect(errors).toEqual(['inference exploded']);
    storage.close();
  });
});
