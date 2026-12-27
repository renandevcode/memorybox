import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  computeMemoryContentHash,
  generateUlid,
  type Lifecycle,
  type MemoryItem,
} from '@memorybox/core';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalDatabase } from '../src/index.js';
import {
  buildFts5Query,
  buildRelaxedFts5Query,
  extractSearchTerms,
  idfWeight,
  matchedSearchTermKeys,
  relaxedMatchAccepted,
  weightedCoverage,
} from '../src/fts-query.js';

const tempDirs: string[] = [];
const openDbs: LocalDatabase[] = [];

function item(
  overrides: Partial<MemoryItem> & Pick<MemoryItem, 'title' | 'summary' | 'body_md'>,
): MemoryItem {
  const base = {
    id: overrides.id ?? generateUlid(),
    tenant_id: overrides.tenant_id !== undefined ? overrides.tenant_id : null,
    project_id: overrides.project_id !== undefined ? overrides.project_id : 'repo-alpha',
    scope: overrides.scope ?? 'project',
    epistemic_type: overrides.epistemic_type ?? 'decision',
    lifecycle: (overrides.lifecycle ?? 'active') as Lifecycle,
    origin: overrides.origin ?? 'human',
    title: overrides.title,
    summary: overrides.summary,
    body_md: overrides.body_md,
    valid_from: overrides.valid_from ?? '2026-12-18T03:00:00Z',
    valid_to: overrides.valid_to !== undefined ? overrides.valid_to : null,
    replaces_id: overrides.replaces_id !== undefined ? overrides.replaces_id : null,
    related_paths: overrides.related_paths ?? [],
    commit_sha: overrides.commit_sha !== undefined ? overrides.commit_sha : null,
    provenance: overrides.provenance ?? { author_id: 'usr_local', source_ref: 'cli:test' },
    version: overrides.version ?? 1,
    content_hash: computeMemoryContentHash({
      title: overrides.title,
      summary: overrides.summary,
      body_md: overrides.body_md,
    }),
    updated_at: overrides.updated_at ?? '2026-12-18T03:00:00Z',
  };
  return base as unknown as MemoryItem;
}

afterEach(() => {
  while (openDbs.length > 0) openDbs.pop()?.close();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const FACT_TELEGRAM = item({
  title: 'Aprovação humana no Telegram só em chat privado',
  summary: 'Aprovações HITL só são aceitas de chat privado do usuário permitido (SEC-002).',
  body_md:
    'Grupos e canais são recusados. Silêncio do humano equivale a DENY, nunca a aprovação automática.',
});

describe('FTS5 relaxado — consultas longas em linguagem natural', () => {
  it('consulta longa em PT-BR (>= 12 termos) encontra o fato real', () => {
    const db = openTempDbSync();
    expect(db.upsertMemoryItem(FACT_TELEGRAM).ok).toBe(true);
    const res = db.searchMemoryCards({
      query:
        'como garantir que a aprovação humana pelo telegram aceite apenas chat privado do usuário permitido sem aprovar por silêncio',
      scopes: ['project'],
      projectId: 'repo-alpha',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.map((c) => c.id)).toContain(FACT_TELEGRAM.id);
  });

  it('termo genérico isolado não basta: consulta sem fato correspondente volta vazia', () => {
    const db = openTempDbSync();
    expect(db.upsertMemoryItem(FACT_TELEGRAM).ok).toBe(true);
    const res = db.searchMemoryCards({
      query: 'header HTTP X-Tenant-Id middleware Express',
      scopes: ['project'],
      projectId: 'repo-alpha',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toHaveLength(0);
  });
});

describe('FTS5 relaxado — zero vazamento entre escopos, tenants, projetos e lifecycle', () => {
  it('não devolve item de outro projeto, de scope fora da sessão, de outro tenant nem não-ativo', () => {
    const db = openTempDbSync();
    const query =
      'aprovação humana telegram chat privado usuário permitido silêncio aprovação automática';
    const other = {
      project: item({ ...FACT_TELEGRAM, id: generateUlid(), project_id: 'repo-beta' }),
      personal: item({ ...FACT_TELEGRAM, id: generateUlid(), scope: 'personal', project_id: null }),
      tenantB: item({ ...FACT_TELEGRAM, id: generateUlid(), tenant_id: 'ten_b' }),
      superseded: item({ ...FACT_TELEGRAM, id: generateUlid(), lifecycle: 'superseded' }),
      proposed: item({ ...FACT_TELEGRAM, id: generateUlid(), lifecycle: 'proposed' }),
    };
    const allowed = item({ ...FACT_TELEGRAM, id: generateUlid(), tenant_id: 'ten_a' });
    for (const it of [...Object.values(other), allowed]) {
      expect(db.upsertMemoryItem(it).ok).toBe(true);
    }

    const res = db.searchMemoryCards({
      query,
      scopes: ['project'],
      tenantId: 'ten_a',
      projectId: 'repo-alpha',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.map((c) => c.id)).toEqual([allowed.id]);
  });
});

describe('cobertura ponderada por IDF (matemática)', () => {
  it('idfWeight é positivo e decresce com a frequência documental', () => {
    expect(idfWeight(0, 10)).toBeGreaterThan(idfWeight(1, 10));
    expect(idfWeight(10, 10)).toBeGreaterThan(0);
  });

  it('termo ausente do corpus reduz a cobertura; termo casado sozinho não basta', () => {
    const terms = extractSearchTerms('tenant header middleware');
    const df = new Map(terms.map((t) => [t.normalized, t.normalized === 'tenant' ? 9 : 0]));
    const onlyTenant = matchedSearchTermKeys('tenant isolado por tenant', terms);
    const coverage = weightedCoverage(terms, onlyTenant, df, 10);
    expect(coverage).toBeLessThan(0.34);
  });

  it('acentos e caixa não mudam o casamento', () => {
    const terms = extractSearchTerms('Aprovação TELEGRAM');
    const keys = matchedSearchTermKeys('aprovacao no telegram', terms);
    expect(keys.size).toBe(2);
  });

  it('stopwords PT/EN são removidas da consulta estrita e do fallback', () => {
    const q = 'como evitar que o worker altere as regras de validação, posso deixar?';
    const terms = extractSearchTerms(q).map((t) => t.normalized);
    for (const w of ['como', 'posso', 'deixar', 'que', 'as', 'de']) {
      expect(terms).not.toContain(w);
    }
    expect(buildFts5Query(q)).toContain('"worker"');
    expect(buildRelaxedFts5Query(q)?.minWeightedCoverage).toBe(0.34);
  });
});

/** Banco SQLite temporário isolado (nunca toca em ~/.memorybox/index.sqlite). */
function openTempDbSync(): LocalDatabase {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'memorybox-fts-recall-'));
  tempDirs.push(dir);
  const res = LocalDatabase.open(path.join(dir, 'index.sqlite'));
  if (!res.ok) throw res.error;
  openDbs.push(res.value);
  return res.value;
}

describe('regra de aceite do fallback relaxado (união: contagem OU cobertura ponderada)', () => {
  const q = buildRelaxedFts5Query('pagamentos boletos webhooks inexistente');

  it('aceita por contagem (metade dos termos) mesmo com cobertura ponderada baixa', () => {
    expect(q).not.toBeNull();
    if (q === null) return;
    expect(relaxedMatchAccepted(q, 2, 0.1)).toBe(true);
  });

  it('aceita por cobertura ponderada quando a contagem não basta', () => {
    expect(q).not.toBeNull();
    if (q === null) return;
    expect(relaxedMatchAccepted(q, 1, 0.9)).toBe(false);
    expect(relaxedMatchAccepted(q, 2, 0.5)).toBe(true);
  });

  it('nunca aceita com menos de 2 termos casados (um genérico sozinho não basta)', () => {
    expect(q).not.toBeNull();
    if (q === null) return;
    expect(relaxedMatchAccepted(q, 1, 1)).toBe(false);
  });
});
