import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PrepareContextRequest } from '@memorybox/contracts';
import {
  computeMemoryContentHash,
  generateUlid,
  type MemoryItem,
  type McpContextCompileOutput,
} from '@memorybox/core';
import { LocalStorage } from '@memorybox/storage-local';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionRecord } from '../src/auth/token-store.js';
import { estimateMarkdownTokens } from '../src/token-budget.js';
import { ToolRouter } from '../src/tool-router.js';
import { ContextCompileEngine } from '../src/v2/context-compile.js';

const AS_OF = '2026-12-21T12:30:00.000Z';
const REPO = 'repo_hyb';
const TOUCHES = ['packages/billing/src/invoice.ts'];
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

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

interface Env {
  readonly storage: LocalStorage;
  readonly baseDir: string;
  readonly repoDir: string;
  readonly engine: ContextCompileEngine;
}

function setupEnv(): Env {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-hybrid-compile-'));
  tempDirs.push(baseDir);
  const repoDir = path.join(baseDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const storageRes = LocalStorage.open({
    vaultDir: path.join(baseDir, 'personal'),
    dbPath: path.join(baseDir, 'index.sqlite'),
  });
  if (!storageRes.ok) throw storageRes.error;
  const storage = storageRes.value;
  const engine = new ContextCompileEngine({
    storage,
    codeIndex: null,
    now: () => new Date(AS_OF),
  });
  return { storage, baseDir, repoDir, engine };
}

function seed(env: Env, items: readonly MemoryItem[]): void {
  for (const item of items) {
    const res = env.storage.upsertIndexedItem(item);
    if (!res.ok) throw res.error;
  }
}

function compileOk(
  env: Env,
  session: SessionRecord,
  request: PrepareContextRequest,
  extras?: { query?: string },
) {
  const res = env.engine.compile(session, request, extras);
  if (!res.ok) throw res.error;
  return res.value;
}

describe('MCP context_compile forwards query to the compiler (Etapa 1a audit)', () => {
  it('uses request.query even when task_summary is present, and is a no-op without it', async () => {
    const env = setupEnv();
    const lexicalOnly = createItem({
      token: 'conciliacaoxq',
      title: 'Conciliacaoxq precisa de chave idempotente',
      summary: 'Conciliacaoxq deve ser idempotente.',
      body_md: 'Detalhes sobre conciliacaoxq.',
      related_paths: [],
    });
    seed(env, [lexicalOnly]);

    const router = new ToolRouter({
      storage: env.storage,
      socketPath: path.join(env.baseDir, 'daemon.sock'),
      startedAtMs: Date.now(),
      now: () => new Date(AS_OF),
    });
    const session = makeSession({ client_kind: 'claude-code' });

    const withQuery = await router.dispatch(session, 'context_compile', {
      repo_path: env.repoDir,
      project_id: REPO,
      task_summary: 'Resumo genérico sem relação lexical',
      query: 'conciliacaoxq',
    });
    expect(withQuery.ok).toBe(true);
    if (!withQuery.ok) return;
    const withQueryOut = withQuery.value as McpContextCompileOutput;
    expect(withQueryOut.fact_ids).toContain(lexicalOnly.id);

    const withoutQuery = await router.dispatch(session, 'context_compile', {
      repo_path: env.repoDir,
      project_id: REPO,
      task_summary: 'Resumo genérico sem relação lexical',
    });
    expect(withoutQuery.ok).toBe(true);
    if (!withoutQuery.ok) return;
    const withoutQueryOut = withoutQuery.value as McpContextCompileOutput;
    expect(withoutQueryOut.fact_ids).not.toContain(lexicalOnly.id);
  });
});

describe('deterministic behaviour for empty vs specific queries', () => {
  it('blank and stopword-only queries behave exactly like no query (no degradation, no error)', () => {
    const env = setupEnv();
    seed(env, [
      createItem({ token: 'arredondamento', related_paths: TOUCHES, epistemic_type: 'gotcha' }),
      createItem({ token: 'conciliacaoxq', related_paths: [] }),
    ]);
    const session = makeSession();
    const request = makeRequest('maker');

    const base = compileOk(env, session, request);
    const blank = compileOk(env, session, request, { query: '   ' });
    const stopwords = compileOk(env, session, request, { query: 'de a o' });

    for (const variant of [blank, stopwords]) {
      expect(variant.briefing).toBe(base.briefing);
      expect(variant.briefing_hash).toBe(base.briefing_hash);
      expect(variant.fact_ids).toEqual(base.fact_ids);
      expect(variant.degradation_reasons).toEqual(base.degradation_reasons);
      expect(variant.warnings).toEqual(base.warnings);
      expect(variant.abstained).toBe(base.abstained);
    }
  });

  it('a specific query adds lexical candidates and is deterministic across repeated runs', () => {
    const env = setupEnv();
    const lexical = createItem({ token: 'conciliacaoxq', related_paths: [] });
    seed(env, [lexical, createItem({ token: 'outra', related_paths: [] })]);
    const session = makeSession();
    const request = makeRequest('maker');

    const first = compileOk(env, session, request, { query: 'conciliacaoxq' });
    const second = compileOk(env, session, request, { query: 'conciliacaoxq' });
    expect(first.fact_ids).toEqual([lexical.id]);
    expect(first.abstained).toBe(false);
    expect(second.briefing_hash).toBe(first.briefing_hash);
    expect(second.fact_ids).toEqual(first.fact_ids);
  });

  it('dedupes an item that is both structurally applicable and lexically matched', () => {
    const env = setupEnv();
    const both = createItem({
      token: 'arredondamento',
      epistemic_type: 'decision',
      related_paths: TOUCHES,
    });
    seed(env, [both]);

    const result = compileOk(env, makeSession(), makeRequest('maker'), {
      query: 'arredondamento',
    });
    expect(result.fact_ids.filter((id) => id === both.id)).toHaveLength(1);
  });
});

describe('precedence org > project > personal', () => {
  it('orders equal-affinity binding decisions by layer for an interactive session', () => {
    const env = setupEnv();
    const personal = createItem({
      token: 'pessoal',
      scope: 'personal',
      project_id: null,
      epistemic_type: 'decision',
      related_paths: TOUCHES,
      title: 'Preferência pessoal de arredondamento',
    });
    const project = createItem({
      token: 'projeto',
      scope: 'project',
      epistemic_type: 'decision',
      related_paths: TOUCHES,
      title: 'Decisão de projeto de arredondamento',
    });
    const org = createItem({
      token: 'org',
      scope: 'org',
      project_id: null,
      epistemic_type: 'decision',
      related_paths: TOUCHES,
      title: 'Política org de arredondamento',
    });
    // Insert in the reverse of the expected order so insertion order cannot explain the result.
    seed(env, [personal, project, org]);

    const result = compileOk(env, makeSession(), makeRequest('interactive'), {
      query: 'arredondamento',
    });
    const order = [org.id, project.id, personal.id].map((id) => result.fact_ids.indexOf(id));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order[0]!).toBeLessThan(order[1]!);
    expect(order[1]!).toBeLessThan(order[2]!);
  });
});

describe('SEC-009 isolation with perfect BM25 matches (orchestrated profile)', () => {
  it('never surfaces other-project, personal or restricted items, while allowed items still do', () => {
    const env = setupEnv();
    const allowed = createItem({ token: 'faturamentoabc', title: 'Faturamento abc permitido' });
    const otherProject = createItem({
      token: 'faturamentoabc',
      project_id: 'repo_other',
      title: 'Faturamento abc de outro projeto',
      body_md: 'CANARY_OTHER_PROJECT',
    });
    const personal = createItem({
      token: 'faturamentoabc',
      scope: 'personal',
      project_id: null,
      title: 'Faturamento abc pessoal',
      body_md: 'CANARY_PERSONAL',
    });
    const restricted = createItem({
      token: 'faturamentoabc',
      audience: ['restricted'],
      title: 'Faturamento abc restrito',
      body_md: 'CANARY_RESTRICTED',
    });
    seed(env, [allowed, otherProject, personal, restricted]);

    const result = compileOk(env, makeSession(), makeRequest('maker'), {
      query: 'faturamentoabc',
    });
    expect(result.fact_ids).toContain(allowed.id);
    expect(result.fact_ids).not.toContain(otherProject.id);
    expect(result.fact_ids).not.toContain(personal.id);
    expect(result.fact_ids).not.toContain(restricted.id);
    expect(result.briefing).not.toContain('CANARY_OTHER_PROJECT');
    expect(result.briefing).not.toContain('CANARY_PERSONAL');
    expect(result.briefing).not.toContain('CANARY_RESTRICTED');
  });

  it('fails closed when the session is not allowed to access the compiled project (lexical path included)', () => {
    const env = setupEnv();
    const inProject = createItem({ token: 'limitexyz', title: 'Limite xyz do projeto' });
    seed(env, [inProject]);

    const denied = env.engine.compile(
      makeSession({ allowed_project_ids: ['repo_elsewhere'] }),
      makeRequest('maker'),
      { query: 'limitexyz' },
    );
    expect(denied.ok).toBe(false);
  });
});

describe('tokenBudget is respected with lexical candidates', () => {
  it('keeps the briefing within token_budget and flags trimming explicitly', () => {
    const env = setupEnv();
    const items = Array.from({ length: 15 }, (_, i) =>
      createItem({
        token: 'orcamento',
        title: `Observação ${String(i)} sobre orcamento`,
        body_md: `Texto longo sobre orcamento número ${String(i)}. `.repeat(12),
        related_paths: [],
      }),
    );
    seed(env, items);

    const budget = 260;
    const result = compileOk(env, makeSession(), makeRequest('maker', { token_budget: budget }), {
      query: 'orcamento',
    });
    expect(estimateMarkdownTokens(result.briefing)).toBeLessThanOrEqual(budget);
    expect(result.degradation_reasons).toContain('TOKEN_BUDGET_EXCEEDED');
    expect(result.fact_ids.length).toBeLessThan(items.length);
  });
});
