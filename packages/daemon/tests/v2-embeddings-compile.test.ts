import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PrepareContextRequest } from '@memorybox/contracts';
import { computeMemoryContentHash, generateUlid, type MemoryItem } from '@memorybox/core';
import { LocalStorage } from '@memorybox/storage-local';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionRecord } from '../src/auth/token-store.js';
import { ToolRouter } from '../src/tool-router.js';
import { ContextCompileEngine } from '../src/v2/context-compile.js';
import { EMBEDDING_DIMS } from '../src/v2/embeddings/model-manifest.js';

const AS_OF = '2026-12-21T12:30:00.000Z';
const REPO = 'repo_hyb';
const OTHER_REPO = 'repo_outro';
const TOUCHES = ['packages/billing/src/invoice.ts'];
const MODEL = 'test-model';
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function unit(axis: number): Float32Array {
  const v = new Float32Array(EMBEDDING_DIMS);
  v[axis] = 1;
  return v;
}

function createItem(overrides: Partial<MemoryItem> & { token?: string } = {}): MemoryItem {
  const { token, ...rest } = overrides;
  const title = rest.title ?? `Regra de faturamento ${token ?? 'padrao'}`;
  const summary = rest.summary ?? `Resumo sobre ${token ?? 'padrao'}`;
  const bodyMd = rest.body_md ?? `Corpo ${token ?? 'padrao'} detalhado.`;
  return {
    id: rest.id ?? generateUlid(),
    tenant_id: rest.tenant_id !== undefined ? rest.tenant_id : null,
    project_id: rest.project_id !== undefined ? rest.project_id : REPO,
    scope: rest.scope ?? 'project',
    epistemic_type: rest.epistemic_type ?? 'observation',
    lifecycle: rest.lifecycle ?? 'active',
    origin: rest.origin ?? 'human',
    title,
    summary,
    body_md: bodyMd,
    valid_from: '2026-01-01T00:00:00.000Z',
    valid_to: rest.valid_to !== undefined ? rest.valid_to : null,
    replaces_id: null,
    related_paths: rest.related_paths ?? [],
    commit_sha: null,
    provenance: { author_id: 'renan', source_ref: 'test' },
    version: 1,
    content_hash: computeMemoryContentHash({ title, summary, body_md: bodyMd }),
    updated_at: rest.updated_at ?? '2026-12-20T12:00:00.000Z',
    ...(rest.audience !== undefined ? { audience: rest.audience } : {}),
    ...(rest.anchor !== undefined ? { anchor: rest.anchor } : {}),
  } as MemoryItem;
}

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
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

function makeRequest(
  role: 'maker' | 'interactive',
  overrides: Partial<PrepareContextRequest> = {},
): PrepareContextRequest {
  const execution =
    role === 'interactive'
      ? {
          run_id: `mcp_${generateUlid()}`,
          attempt_id: `att_${generateUlid()}`,
          execution_id: `exec_${generateUlid()}`,
          role,
          provider: 'claude-code',
        }
      : {
          orchestrator_id: 'orch-1',
          plan_id: 'plan_1',
          task_id: 'task_1',
          run_id: 'run_1',
          attempt_id: 'att_1',
          execution_id: 'exec_1',
          role,
          provider: 'claude-code',
          model: 'claude-sonnet-4-5',
        };
  return {
    schema_version: 1,
    principal:
      role === 'interactive'
        ? { principal_type: 'human', principal_id: 'renan', workspace_id: 'local' }
        : { principal_type: 'orchestrator', principal_id: 'orch-1', workspace_id: 'local' },
    execution,
    work_item: {
      work_item_id: generateUlid(),
      workspace_id: 'local',
      repo_id: REPO,
      epoch: 0,
      title: 'Faturamento',
      touches_paths: TOUCHES,
    },
    objective: 'Ajustar arredondamento do faturamento',
    acceptance_criteria: [],
    repository: {
      base_sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      touches_paths: TOUCHES,
    },
    token_budget: 4000,
    deadline_ms: 300,
    processing_policy: {
      allowed_providers: ['claude-code'],
      local_only: false,
      external_transmission_allowed: true,
    },
    ...overrides,
  };
}

function setupEnv() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-vec-compile-'));
  tempDirs.push(baseDir);
  const storageRes = LocalStorage.open({
    vaultDir: path.join(baseDir, 'personal'),
    dbPath: path.join(baseDir, 'index.sqlite'),
  });
  if (!storageRes.ok) throw storageRes.error;
  const storage = storageRes.value;
  const engine = new ContextCompileEngine({ storage, codeIndex: null, now: () => new Date(AS_OF) });
  return { storage, baseDir, engine };
}

function seed(storage: LocalStorage, items: readonly MemoryItem[], vector: Float32Array | null) {
  for (const item of items) {
    const res = storage.upsertIndexedItem(item);
    if (!res.ok) throw res.error;
    if (vector !== null) {
      const emb = storage.upsertMemoryItemEmbeddings([
        {
          item_id: item.id,
          model_id: MODEL,
          content_hash: item.content_hash,
          vector,
          updated_at: AS_OF,
        },
      ]);
      if (!emb.ok) throw emb.error;
    }
  }
}

describe('vector candidates in context_compile (Etapa 1b)', () => {
  it('admits a vector-only hit (no lexical match) when the query embedding is supplied', () => {
    const env = setupEnv();
    const semantic = createItem({
      token: 'semantico',
      title: 'Política de arredondamento monetário',
      summary: 'Valores em centavos inteiros.',
      body_md: 'Nenhum termo do texto da consulta aparece aqui.',
    });
    seed(env.storage, [semantic], unit(7));

    const res = env.engine.compile(makeSession(), makeRequest('interactive'), {
      query: 'zzzsemtermocomum',
      queryEmbedding: { modelId: MODEL, vector: unit(7) },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.fact_ids).toContain(semantic.id);
  });

  it('never admits a forbidden-project item even with similarity 1.0 (SEC-009 in SQL)', () => {
    const env = setupEnv();
    const allowed = createItem({
      token: 'permitido',
      project_id: REPO,
      title: 'Regra permitida arredondamento',
    });
    const forbidden = createItem({
      token: 'proibido',
      project_id: OTHER_REPO,
      title: 'Regra alheia arredondamento',
    });
    seed(env.storage, [allowed, forbidden], unit(3));

    const session = makeSession({ allowed_project_ids: [REPO] });
    const res = env.engine.compile(session, makeRequest('interactive'), {
      query: 'zzzsemtermocomum',
      queryEmbedding: { modelId: MODEL, vector: unit(3) },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.fact_ids).toContain(allowed.id);
    expect(res.value.fact_ids).not.toContain(forbidden.id);
    expect(JSON.stringify(res.value)).not.toContain('Regra alheia');
  });

  it('keeps org > project > personal precedence for vector hits', () => {
    const env = setupEnv();
    const personal = createItem({
      token: 'pessoal',
      scope: 'personal',
      project_id: null,
      epistemic_type: 'decision',
      related_paths: TOUCHES,
      title: 'Preferência pessoal vetorial',
    });
    const project = createItem({
      token: 'projeto',
      scope: 'project',
      epistemic_type: 'decision',
      related_paths: TOUCHES,
      title: 'Decisão de projeto vetorial',
    });
    const org = createItem({
      token: 'org',
      scope: 'org',
      project_id: null,
      epistemic_type: 'decision',
      related_paths: TOUCHES,
      title: 'Política org vetorial',
    });
    seed(env.storage, [personal, project, org], unit(5));

    const res = env.engine.compile(makeSession(), makeRequest('interactive'), {
      query: 'zzzsemtermocomum',
      queryEmbedding: { modelId: MODEL, vector: unit(5) },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const order = [org.id, project.id, personal.id].map((id) => res.value.fact_ids.indexOf(id));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order[0]!).toBeLessThan(order[1]!);
    expect(order[1]!).toBeLessThan(order[2]!);
  });

  it('a checker gets no lexical or vector recall', () => {
    const env = setupEnv();
    const semantic = createItem({ token: 'checker', title: 'Regra vetorial para checker' });
    seed(env.storage, [semantic], unit(9));
    const checkerRequest = makeRequest('maker');
    const request = {
      ...checkerRequest,
      execution: { ...checkerRequest.execution, role: 'checker' },
    } as unknown as PrepareContextRequest;
    const res = env.engine.compile(makeSession(), request, {
      query: 'zzzsemtermocomum',
      queryEmbedding: { modelId: MODEL, vector: unit(9) },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.fact_ids).not.toContain(semantic.id);
  });

  it('an unavailable model is a warning, not a failure: lexical results still compile', () => {
    const env = setupEnv();
    const lexical = createItem({ token: 'lexicalok', title: 'Conciliacaolex precisa de chave' });
    seed(env.storage, [lexical], null);
    const res = env.engine.compile(makeSession(), makeRequest('interactive'), {
      query: 'conciliacaolex',
      embeddingUnavailableReason: 'MODEL_NOT_INSTALLED',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.fact_ids).toContain(lexical.id);
    expect(res.value.warnings.some((w) => w.includes('EMBEDDINGS_UNAVAILABLE'))).toBe(true);
  });

  it('the router computes the query embedding and forwards it; an embedder failure degrades cleanly', async () => {
    const env = setupEnv();
    const semantic = createItem({ token: 'roteado', title: 'Regra roteada vetorial' });
    seed(env.storage, [semantic], unit(11));
    const embedQuery = { calls: 0 };
    const router = new ToolRouter({
      storage: env.storage,
      socketPath: path.join(env.baseDir, 'daemon.sock'),
      startedAtMs: Date.now(),
      now: () => new Date(AS_OF),
      queryEmbedder: {
        modelId: MODEL,
        embedQuery: async () => {
          embedQuery.calls += 1;
          return unit(11);
        },
      },
    });
    const session = makeSession({ client_kind: 'claude-code' });
    const ok = await router.dispatch(session, 'context_compile', {
      repo_path: env.baseDir,
      project_id: REPO,
      task_summary: 'Resumo genérico sem relação lexical',
      query: 'zzzsemtermocomum',
    });
    expect(embedQuery.calls).toBe(1);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(JSON.stringify(ok.value)).toContain(semantic.id);
    }

    const failing = new ToolRouter({
      storage: env.storage,
      socketPath: path.join(env.baseDir, 'daemon2.sock'),
      startedAtMs: Date.now(),
      now: () => new Date(AS_OF),
      queryEmbedder: {
        modelId: MODEL,
        embedQuery: async () => {
          throw new Error('model offline');
        },
      },
    });
    const degraded = await failing.dispatch(session, 'context_compile', {
      repo_path: env.baseDir,
      project_id: REPO,
      task_summary: 'Resumo genérico sem relação lexical',
      query: 'zzzsemtermocomum',
    });
    expect(degraded.ok).toBe(true);
    if (degraded.ok) {
      expect(JSON.stringify(degraded.value)).toContain('EMBEDDINGS_UNAVAILABLE');
    }
  });
});
