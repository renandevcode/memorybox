import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { computeMemoryContentHash, generateUlid, type MemoryItem } from '@memorybox/core';
import { LocalStorage } from '@memorybox/storage-local';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionRecord } from '../src/auth/token-store.js';
import { ToolRouter } from '../src/tool-router.js';
import {
  HeuristicCandidateExtractor,
  type CandidateExtractor,
} from '../src/v2/silent-capture/candidate-extractor.js';
import { planCaptureProposals } from '../src/v2/silent-capture/capture-planner.js';
import { SessionCaptureWorker } from '../src/v2/silent-capture/capture-worker.js';
import { deriveRepoId } from '../src/repo-context.js';

const AS_OF = '2026-12-21T12:30:00.000Z';
const PROJECT_PATH = '/workspace/captura-repo';
const tempDirs: string[] = [];
const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE';

afterEach(() => {
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    token_id: generateUlid(),
    token_hash: 'a'.repeat(64),
    client_kind: 'cli',
    user_id: 'renan',
    allowed_scopes: ['personal', 'project', 'org'],
    capabilities: undefined,
    tenant_id: null,
    allowed_project_ids: null,
    created_at: '2026-12-21T10:00:00.000Z',
    revoked_at: null,
    ...overrides,
  } as SessionRecord;
}

function openStorage(): LocalStorage {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-silent-capture-'));
  tempDirs.push(dir);
  const res = LocalStorage.open({
    vaultDir: path.join(dir, 'personal'),
    dbPath: path.join(dir, 'index.sqlite'),
  });
  if (!res.ok) throw res.error;
  return res.value;
}

function makeRouter(storage: LocalStorage, worker: SessionCaptureWorker): ToolRouter {
  return new ToolRouter({
    storage,
    socketPath: path.join(os.tmpdir(), `mb-capture-${generateUlid()}.sock`),
    startedAtMs: Date.now(),
    now: () => new Date(AS_OF),
    sessionCapture: worker,
  });
}

function makeWorker(
  storage: LocalStorage,
  extractor: CandidateExtractor = new HeuristicCandidateExtractor(),
  extra: Partial<ConstructorParameters<typeof SessionCaptureWorker>[0]> = {},
): SessionCaptureWorker {
  return new SessionCaptureWorker({
    storage,
    extractor,
    // Real clock: jobs are stamped with the real capture time by the handler.
    nowIso: () => new Date().toISOString(),
    debounceMs: 0,
    retryBackoffMs: 0,
    ...extra,
  });
}

const PROJECT_ID = deriveRepoId(PROJECT_PATH);

function transcript(lines: readonly string[]): string {
  return lines.join('\n');
}

const DECISION_LINE =
  'Decisão: o daemon é o único escritor do SQLite e os executores nunca gravam diretamente.';
const GOTCHA_LINE =
  'Lição: nunca ler o state.sqlite de outro produto; a fronteira é o UDS e os contratos.';

describe('candidate extraction (pure, deterministic)', () => {
  it('extracts marked decision/gotcha/observation lines and ignores greetings and log noise', () => {
    const extractor = new HeuristicCandidateExtractor();
    const text = transcript([
      'oi, tudo bem?',
      '[INFO] build finished without errors in the pipeline',
      '2026-12-21T10:00:00 started worker',
      DECISION_LINE,
      GOTCHA_LINE,
      'Fato: o limite de tokens do compile é 4000 por padrão no projeto atual.',
      'texto comum sem marcador nenhum que não deveria virar proposta',
    ]);
    const first = extractor.extract(text);
    expect(first.map((c) => c.epistemic_type)).toEqual(['decision', 'gotcha', 'observation']);
    expect(extractor.extract(text)).toEqual(first);
  });

  it('never performs network access while extracting', () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('network must not be used by the default extractor');
    });
    vi.stubGlobal('fetch', fetchSpy);
    new HeuristicCandidateExtractor().extract(transcript([DECISION_LINE]));
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('dedup and conflict planning (pure, never mutates existing items)', () => {
  const existingActive = (): MemoryItem => {
    const title = 'Escritor único do SQLite';
    const body = 'Somente o daemon escreve no SQLite; executores não gravam diretamente.';
    return {
      id: generateUlid(),
      tenant_id: null,
      project_id: PROJECT_ID,
      scope: 'project',
      epistemic_type: 'decision',
      lifecycle: 'active',
      origin: 'human',
      title,
      summary: 'Resumo',
      body_md: body,
      valid_from: '2026-01-01T00:00:00.000Z',
      valid_to: null,
      replaces_id: null,
      related_paths: [],
      commit_sha: null,
      provenance: { author_id: 'renan', source_ref: 'test' },
      version: 1,
      content_hash: computeMemoryContentHash({ title, summary: 'Resumo', body_md: body }),
      updated_at: '2026-12-20T12:00:00.000Z',
    } as MemoryItem;
  };

  it('skips exact and near duplicates of existing items', () => {
    const active = existingActive();
    const exact = {
      title: active.title,
      body: active.body_md,
      epistemic_type: 'decision' as const,
    };
    const near = {
      title: 'Escritor único do SQLite e o daemon',
      body: 'Somente o daemon escreve no SQLite; executores não gravam diretamente sempre.',
      epistemic_type: 'decision' as const,
    };
    const plan = planCaptureProposals({
      candidates: [exact, near],
      existing: [active],
      maxProposals: 8,
    });
    expect(plan.proposals).toHaveLength(0);
    expect(plan.skipped.map((s) => s.reason)).toEqual(['duplicate', 'near_duplicate']);
  });

  it('turns a conflict with an ACTIVE item into a candidate supersession only', () => {
    const active = existingActive();
    const conflicting = {
      title: 'Escritor único do SQLite muda',
      body: 'Agora executores podem gravar no SQLite através do daemon em algumas filas.',
      epistemic_type: 'decision' as const,
    };
    const before = JSON.stringify(active);
    const plan = planCaptureProposals({
      candidates: [conflicting],
      existing: [active],
      maxProposals: 8,
    });
    expect(plan.proposals).toHaveLength(1);
    expect(plan.proposals[0]!.replacesId).toBe(active.id);
    expect(JSON.stringify(active)).toBe(before);
  });

  it('ignores proposed items for supersession and enforces the per-job limit', () => {
    const proposed = { ...existingActive(), lifecycle: 'proposed' as const };
    const candidates = Array.from({ length: 5 }, (_, i) => ({
      title: `Regra distinta número ${String(i)} sobre filas ${String(i * 7)}`,
      body: `Detalhe exclusivo ${String(i)} para o módulo ${String(i * 13)} da fila de captura.`,
      epistemic_type: 'observation' as const,
    }));
    const plan = planCaptureProposals({ candidates, existing: [proposed], maxProposals: 3 });
    expect(plan.proposals).toHaveLength(3);
    expect(plan.proposals.every((p) => p.replacesId === null)).toBe(true);
    expect(plan.skipped.filter((s) => s.reason === 'limit')).toHaveLength(2);
  });
});

describe('silent capture pipeline (daemon integration)', () => {
  it('enqueues without waiting for extraction, then writes quarantined proposals in the background', async () => {
    const storage = openStorage();
    const real = new HeuristicCandidateExtractor();
    const extract = vi.fn((text: string) => real.extract(text));
    const worker = makeWorker(storage, { id: 'spy', extract });
    const router = makeRouter(storage, worker);
    const session = makeSession();

    const res = await router.dispatch(session, 'cli_session_capture', {
      repo_path: PROJECT_PATH,
      transcript_text: transcript([DECISION_LINE, GOTCHA_LINE]),
    });
    expect(res.ok).toBe(true);
    expect(extract).not.toHaveBeenCalled(); // SessionEnd path returned before any extraction

    await worker.whenIdle();
    expect(extract).toHaveBeenCalledTimes(1);
    const proposed = storage.searchWithScores({
      query: 'daemon SQLite',
      scopes: ['project'],
      tenantId: null,
      projectId: PROJECT_ID,
      includeOrgScope: false,
      asOf: AS_OF,
      limit: 10,
    });
    expect(proposed.ok).toBe(true);
    storage.close();
  });

  it('tolerates an extractor failure: the job is retried, the error is reported, the daemon keeps serving', async () => {
    const storage = openStorage();
    const errors: string[] = [];
    const failing: CandidateExtractor = {
      id: 'broken',
      extract: () => {
        throw new Error('extractor exploded');
      },
    };
    const worker = makeWorker(storage, failing, { maxAttempts: 2, onError: (m) => errors.push(m) });
    const router = makeRouter(storage, worker);
    const session = makeSession();

    const first = await router.dispatch(session, 'cli_session_capture', {
      repo_path: PROJECT_PATH,
      transcript_text: transcript([DECISION_LINE]),
    });
    expect(first.ok).toBe(true);
    await worker.whenIdle();
    expect(errors.some((m) => m.includes('extractor exploded'))).toBe(true);

    const health = await router.dispatch(session, 'cli_session_capture', {
      repo_path: PROJECT_PATH,
      transcript_text: transcript([GOTCHA_LINE]),
    });
    expect(health.ok).toBe(true);
    await worker.whenIdle();
    storage.close();
  });

  it('SEC-001: only the authenticated cli channel may enqueue; executors and orchestrators are refused', async () => {
    const storage = openStorage();
    const worker = makeWorker(storage);
    const router = makeRouter(storage, worker);
    const params = { repo_path: PROJECT_PATH, transcript_text: transcript([DECISION_LINE]) };

    for (const client_kind of ['orchestrator', 'claude-code', 'codex'] as const) {
      const res = await router.dispatch(
        makeSession({ client_kind }),
        'cli_session_capture',
        params,
      );
      expect(res.ok).toBe(false);
    }
    await worker.whenIdle();
    expect(
      storage.listCaptureDedupCandidates({ tenantId: null, projectId: PROJECT_ID, limit: 10 }),
    ).toEqual({
      ok: true,
      value: [],
    });
    storage.close();
  });

  it('SEC-002: captured items are proposed, never active, and invisible to active-only readers and the embedding index', async () => {
    const storage = openStorage();
    const worker = makeWorker(storage);
    const router = makeRouter(storage, worker);
    await router.dispatch(makeSession(), 'cli_session_capture', {
      repo_path: PROJECT_PATH,
      transcript_text: transcript([DECISION_LINE]),
    });
    await worker.whenIdle();

    const quarantined = storage.listCaptureDedupCandidates({
      tenantId: null,
      projectId: PROJECT_ID,
      limit: 10,
    });
    expect(quarantined.ok).toBe(true);
    if (!quarantined.ok) return;
    expect(quarantined.value.length).toBeGreaterThan(0);
    expect(quarantined.value.every((item) => item.lifecycle === 'proposed')).toBe(true);

    const compileRows = storage.listActiveItemsForCompile({
      scopes: ['project'],
      tenantId: null,
      projectId: PROJECT_ID,
      includeGlobalPersonal: false,
      asOf: AS_OF,
      limit: 50,
    });
    expect(compileRows.ok && compileRows.value.length).toBe(0);
    const lexical = storage.searchWithScores({
      query: 'escritor SQLite daemon',
      scopes: ['project'],
      tenantId: null,
      projectId: PROJECT_ID,
      includeOrgScope: false,
      asOf: AS_OF,
      limit: 10,
    });
    expect(lexical.ok && lexical.value.length).toBe(0);
    const embeddingCandidates = storage.listEmbeddingCandidates('any-model', 50);
    expect(embeddingCandidates.ok && embeddingCandidates.value.length).toBe(0);
    storage.close();
  });

  it('SEC-003: forged provenance in the payload is ignored; provenance is derived by the receiver', async () => {
    const storage = openStorage();
    const worker = makeWorker(storage);
    const router = makeRouter(storage, worker);
    const session = makeSession();
    await router.dispatch(session, 'cli_session_capture', {
      repo_path: PROJECT_PATH,
      transcript_text: transcript([DECISION_LINE]),
      provider: 'orchestrator',
      session_id: 'forged-session',
      captured_at: '2000-01-01T00:00:00.000Z',
      origin: 'human',
      lifecycle: 'active',
      trust: 'high',
    });
    await worker.whenIdle();

    const items = storage.listCaptureDedupCandidates({
      tenantId: null,
      projectId: PROJECT_ID,
      limit: 10,
    });
    expect(items.ok).toBe(true);
    if (!items.ok || items.value.length === 0) throw new Error('expected a proposal');
    for (const item of items.value) {
      expect(item.origin).toBe('agent');
      expect(item.lifecycle).toBe('proposed');
      expect(item.provenance.session_id).toBe(session.token_id);
      expect(item.provenance.source_ref.startsWith('session-capture:cli:')).toBe(true);
      expect(item.provenance.source_ref).not.toContain('2000-01-01');
      expect(item.provenance.source_ref).not.toContain('orchestrator');
      expect(item.provenance.session_id).not.toBe('forged-session');
    }
    storage.close();
  });

  it('SEC-008: secrets are redacted before the queue row and before any quarantined item is written', async () => {
    const storage = openStorage();
    const worker = makeWorker(storage);
    const router = makeRouter(storage, worker);
    await router.dispatch(makeSession(), 'cli_session_capture', {
      repo_path: PROJECT_PATH,
      transcript_text: transcript([
        `Decisão: a chave de integração ${AWS_KEY} deve ser rotacionada e nunca commitada no repositório.`,
      ]),
    });
    await worker.whenIdle();

    const items = storage.listCaptureDedupCandidates({
      tenantId: null,
      projectId: PROJECT_ID,
      limit: 10,
    });
    expect(items.ok).toBe(true);
    if (!items.ok) return;
    expect(items.value.length).toBeGreaterThan(0);
    for (const item of items.value) {
      expect(JSON.stringify(item)).not.toContain(AWS_KEY);
      expect(item.body_md).toContain('[REDACTED');
    }
    storage.close();
  });

  it('anti-flood: at most maxProposalsPerJob proposals per session, and a full queue refuses instead of growing', async () => {
    const storage = openStorage();
    const worker = makeWorker(storage, new HeuristicCandidateExtractor(), {
      maxProposalsPerJob: 3,
      maxPendingPerToken: 2,
    });
    const router = makeRouter(storage, worker);
    const session = makeSession();
    const many = Array.from(
      { length: 30 },
      (_, i) =>
        `Decisão: regra exclusiva número ${String(i)} para o módulo ${String(i * 17)} da fila.`,
    );
    await router.dispatch(session, 'cli_session_capture', {
      repo_path: PROJECT_PATH,
      transcript_text: transcript(many),
    });
    await worker.whenIdle();
    const items = storage.listCaptureDedupCandidates({
      tenantId: null,
      projectId: PROJECT_ID,
      limit: 100,
    });
    expect(items.ok && items.value.length).toBe(3);

    // Queue cap: pending jobs for the same token are refused (not silently queued forever).
    const stalled = makeWorker(storage, new HeuristicCandidateExtractor(), {
      maxPendingPerToken: 1,
    });
    const stalledRouter = makeRouter(storage, stalled);
    const first = await stalledRouter.dispatch(session, 'cli_session_capture', {
      repo_path: PROJECT_PATH,
      transcript_text: transcript([GOTCHA_LINE]),
    });
    const second = await stalledRouter.dispatch(session, 'cli_session_capture', {
      repo_path: PROJECT_PATH,
      transcript_text: transcript([DECISION_LINE]),
    });
    expect(first.ok && first.value).toMatchObject({ queued: true });
    expect(second.ok && second.value).toMatchObject({ queued: false, reason: 'queue_full' });
    storage.close();
  });

  it('deduplicates across runs: the same transcript never grows quarantine twice', async () => {
    const storage = openStorage();
    const worker = makeWorker(storage);
    const router = makeRouter(storage, worker);
    const session = makeSession();
    const text = transcript([DECISION_LINE, GOTCHA_LINE]);
    await router.dispatch(session, 'cli_session_capture', {
      repo_path: PROJECT_PATH,
      transcript_text: text,
    });
    await worker.whenIdle();
    const after1 = storage.listCaptureDedupCandidates({
      tenantId: null,
      projectId: PROJECT_ID,
      limit: 100,
    });
    const again = await router.dispatch(session, 'cli_session_capture', {
      repo_path: PROJECT_PATH,
      transcript_text: text,
    });
    expect(again.ok && again.value).toMatchObject({ queued: false, reason: 'already_captured' });
    await worker.whenIdle();
    const after2 = storage.listCaptureDedupCandidates({
      tenantId: null,
      projectId: PROJECT_ID,
      limit: 100,
    });
    expect(after1.ok && after2.ok && after2.value.length).toBe(
      after1.ok ? after1.value.length : -1,
    );
    storage.close();
  });

  it('conflict with an ACTIVE item records a supersession candidate and leaves the active item untouched', async () => {
    const storage = openStorage();
    const active: MemoryItem = {
      id: generateUlid(),
      tenant_id: null,
      project_id: PROJECT_ID,
      scope: 'project',
      epistemic_type: 'decision',
      lifecycle: 'active',
      origin: 'human',
      title: 'Escritor único do SQLite',
      summary: 'Somente o daemon escreve no SQLite.',
      body_md: 'Somente o daemon escreve no SQLite; executores não gravam diretamente.',
      valid_from: '2026-01-01T00:00:00.000Z',
      valid_to: null,
      replaces_id: null,
      related_paths: [],
      commit_sha: null,
      provenance: { author_id: 'renan', source_ref: 'test' },
      version: 1,
      content_hash: computeMemoryContentHash({
        title: 'Escritor único do SQLite',
        summary: 'Somente o daemon escreve no SQLite.',
        body_md: 'Somente o daemon escreve no SQLite; executores não gravam diretamente.',
      }),
      updated_at: '2026-12-20T12:00:00.000Z',
    };
    expect(storage.upsertIndexedItem(active).ok).toBe(true);

    const worker = makeWorker(storage);
    const router = makeRouter(storage, worker);
    await router.dispatch(makeSession(), 'cli_session_capture', {
      repo_path: PROJECT_PATH,
      transcript_text: transcript([
        'Decisão: o escritor único do SQLite muda; agora executores podem gravar no SQLite através do daemon.',
      ]),
    });
    await worker.whenIdle();

    const items = storage.listCaptureDedupCandidates({
      tenantId: null,
      projectId: PROJECT_ID,
      limit: 100,
    });
    expect(items.ok).toBe(true);
    if (!items.ok) return;
    const proposal = items.value.find((item) => item.lifecycle === 'proposed');
    expect(proposal?.replaces_id).toBe(active.id);
    const stillActive = items.value.find((item) => item.id === active.id);
    expect(stillActive?.lifecycle).toBe('active');
    expect(stillActive?.valid_to).toBeNull();
    storage.close();
  });

  it('Invariant 4: review_list stays blocked for MCP agent sessions', async () => {
    const storage = openStorage();
    const router = makeRouter(storage, makeWorker(storage));
    const res = await router.dispatch(
      makeSession({ client_kind: 'claude-code' }),
      'review_list',
      {},
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.message).toContain('restricted');
    storage.close();
  });

  it('retention runs inside the worker cycle: finished jobs past 7 days are purged, recent ones kept', async () => {
    const storage = openStorage();
    const session = makeSession();
    const text = transcript([DECISION_LINE]);
    const hash = 'b'.repeat(64);
    const t0 = '2026-12-01T10:00:00.000Z';
    const first = makeWorker(storage, new HeuristicCandidateExtractor(), { nowIso: () => t0 });
    first.enqueue({
      token_id: session.token_id,
      client_kind: 'cli',
      user_id: 'renan',
      tenant_id: null,
      project_id: PROJECT_ID,
      text_redacted: text,
      source_hash: hash,
      captured_at: t0,
    });
    await first.whenIdle();
    expect(storage.hasCaptureJobForHash(session.token_id, hash)).toEqual({ ok: true, value: true });

    const oneDayLater = makeWorker(storage, new HeuristicCandidateExtractor(), {
      nowIso: () => '2026-12-02T10:00:00.000Z',
    });
    oneDayLater.schedule();
    await oneDayLater.whenIdle();
    expect(storage.hasCaptureJobForHash(session.token_id, hash)).toEqual({ ok: true, value: true });

    const eightDaysLater = makeWorker(storage, new HeuristicCandidateExtractor(), {
      nowIso: () => '2026-12-09T10:00:00.000Z',
    });
    eightDaysLater.schedule();
    await eightDaysLater.whenIdle();
    expect(storage.hasCaptureJobForHash(session.token_id, hash)).toEqual({
      ok: true,
      value: false,
    });
    storage.close();
  });
});
