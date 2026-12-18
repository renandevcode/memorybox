import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  BOOTSTRAP_MAX_TOKENS,
  ContextBootstrapOutputSchema,
  DaemonResponseSchema,
  MemoryGetOutputSchema,
  MemoryProposeOutputSchema,
  MemorySearchOutputSchema,
  computeMemoryContentHash,
  generateUlid,
  type DaemonResponse,
  type MemoryItem,
} from '@memorybox/core';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryBoxDaemon, deriveRepoId, estimateJsonTokens } from '../src/index.js';

const cleanupDirs: string[] = [];
const activeDaemons: MemoryBoxDaemon[] = [];

function sendUdsRequest(
  socketPath: string,
  payload: Record<string, unknown>,
): Promise<DaemonResponse> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buf = Buffer.alloc(0);
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.write(`${JSON.stringify(payload)}\n`, 'utf8');
    });
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf(0x0a);
      if (idx !== -1) {
        const line = buf.subarray(0, idx).toString('utf8');
        socket.destroy();
        try {
          resolve(DaemonResponseSchema.parse(JSON.parse(line) as unknown));
        } catch (error) {
          reject(error);
        }
      }
    });
  });
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const daemon = activeDaemons.pop();
    if (daemon !== undefined) {
      await daemon.stop();
    }
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Quarantine enforcement and context_bootstrap hard budget', () => {
  it('quarantines agent memory_propose in project scope as proposed (hidden from search/get) while keeping personal active in Markdown vault', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-q-'));
    cleanupDirs.push(dir);
    const repoDir = path.join(dir, 'repo');
    await fs.mkdir(repoDir, { recursive: true });

    const daemon = new MemoryBoxDaemon({
      vaultDir: path.join(dir, 'personal'),
      dbPath: path.join(dir, 'index.sqlite'),
      socketPath: path.join(dir, 'run', 'd.sock'),
      tokenStorePath: path.join(dir, 'run', 'tokens.json'),
    });
    activeDaemons.push(daemon);
    const started = await daemon.start();
    expect(started.ok).toBe(true);

    const issued = await daemon.tokenStore.issueToken({
      client_kind: 'claude-code',
      user_id: 'dev-quarantine',
      allowed_scopes: ['personal', 'project'],
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;
    const token = issued.value.rawToken;

    // 1. Agent proposes in project scope -> MUST be lifecycle='proposed' & requires_human_approval=true
    const projectProposeRes = await sendUdsRequest(daemon.socketPath, {
      id: 'prop-proj',
      token,
      method: 'memory_propose',
      params: {
        scope: 'project',
        epistemic_type: 'decision',
        title: 'Decisao compartilhada quarentenada',
        body_md: 'Nunca usar ORM magico na camada de sincronizacao multi-tenant.',
        repo_path: repoDir,
      },
    });
    expect(projectProposeRes.ok).toBe(true);
    if (!projectProposeRes.ok) return;
    const projectPropose = MemoryProposeOutputSchema.parse(projectProposeRes.result);
    expect(projectPropose.lifecycle).toBe('proposed');
    expect(projectPropose.requires_human_approval).toBe(true);

    // Quarantined project item MUST NOT appear in memory_search
    const searchProjectRes = await sendUdsRequest(daemon.socketPath, {
      id: 'search-proj',
      token,
      method: 'memory_search',
      params: { query: 'quarentenada', scope: 'all', repo_path: repoDir },
    });
    expect(searchProjectRes.ok).toBe(true);
    if (!searchProjectRes.ok) return;
    const searchProject = MemorySearchOutputSchema.parse(searchProjectRes.result);
    expect(searchProject.cards).toHaveLength(0);

    // Quarantined project item MUST NOT be readable via memory_get (returns NOT_FOUND)
    const getQuarantinedRes = await sendUdsRequest(daemon.socketPath, {
      id: 'get-proj',
      token,
      method: 'memory_get',
      params: { id: projectPropose.id },
    });
    expect(getQuarantinedRes.ok).toBe(false);
    if (!getQuarantinedRes.ok) {
      expect(getQuarantinedRes.error.code).toBe('NOT_FOUND');
    }

    // Personal vault must still have ZERO markdown files (project proposal did not touch personal vault)
    const vaultFilesBefore = await daemon.getStorage()!.vault.listMarkdownFiles();
    expect(vaultFilesBefore.ok).toBe(true);
    if (vaultFilesBefore.ok) {
      expect(vaultFilesBefore.value).toHaveLength(0);
    }

    // 2. Agent proposes in personal scope -> MUST be lifecycle='active', written to Markdown vault, and searchable
    const personalProposeRes = await sendUdsRequest(daemon.socketPath, {
      id: 'prop-pers',
      token,
      method: 'memory_propose',
      params: {
        scope: 'personal',
        epistemic_type: 'gotcha',
        title: 'Atencao com acentuacao FTS5',
        body_md: '# Nota rapida\nSempre usar unicode61 remove_diacritics 2 nas buscas locais.',
        repo_path: repoDir,
      },
    });
    expect(personalProposeRes.ok).toBe(true);
    if (!personalProposeRes.ok) return;
    const personalPropose = MemoryProposeOutputSchema.parse(personalProposeRes.result);
    expect(personalPropose.lifecycle).toBe('active');
    expect(personalPropose.requires_human_approval).toBe(false);

    // Markdown file exists in personal vault
    const vaultFilesAfter = await daemon.getStorage()!.vault.listMarkdownFiles();
    expect(vaultFilesAfter.ok).toBe(true);
    if (vaultFilesAfter.ok) {
      expect(vaultFilesAfter.value).toHaveLength(1);
    }

    // Searchable via memory_search & expandable via memory_get with provenance
    const searchPersonalRes = await sendUdsRequest(daemon.socketPath, {
      id: 'search-pers',
      token,
      method: 'memory_search',
      params: { query: 'acentuacao', scope: 'personal', repo_path: repoDir },
    });
    expect(searchPersonalRes.ok).toBe(true);
    if (!searchPersonalRes.ok) return;
    const searchPersonal = MemorySearchOutputSchema.parse(searchPersonalRes.result);
    expect(searchPersonal.cards).toHaveLength(1);
    expect(searchPersonal.cards[0]?.id).toBe(personalPropose.id);
    expect(searchPersonal.cards[0]?.origin).toBe('agent');

    const getPersonalRes = await sendUdsRequest(daemon.socketPath, {
      id: 'get-pers',
      token,
      method: 'memory_get',
      params: { id: personalPropose.id },
    });
    expect(getPersonalRes.ok).toBe(true);
    if (!getPersonalRes.ok) return;
    const gotPersonal = MemoryGetOutputSchema.parse(getPersonalRes.result);
    expect(gotPersonal.item.origin).toBe('agent');
    expect(gotPersonal.item.provenance.author_id).toBe('dev-quarantine');
    expect(gotPersonal.item.summary).toBe('Nota rapida');
  });

  it('enforces <= 1500 token hard budget in context_bootstrap, includes contested alerts & handoff, persists MemoryReceipt, and supports temporal delta', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-b-'));
    cleanupDirs.push(dir);
    const repoDir = path.join(dir, 'my-repo');
    await fs.mkdir(repoDir, { recursive: true });
    await fs.writeFile(path.join(repoDir, 'AGENTS.md'), '# Repo Rules\nAlways test.\n', 'utf8');

    const daemon = new MemoryBoxDaemon({
      vaultDir: path.join(dir, 'personal'),
      dbPath: path.join(dir, 'index.sqlite'),
      socketPath: path.join(dir, 'run', 'd.sock'),
      tokenStorePath: path.join(dir, 'run', 'tokens.json'),
    });
    activeDaemons.push(daemon);
    const started = await daemon.start();
    expect(started.ok).toBe(true);

    const issued = await daemon.tokenStore.issueToken({
      client_kind: 'claude-code',
      user_id: 'dev-budget',
      allowed_scopes: ['personal', 'project'],
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;
    const token = issued.value.rawToken;

    const storage = daemon.getStorage()!;
    const repoId = deriveRepoId(repoDir);

    // Seed 35 large active items directly in storage so naive injection would exceed 5,000+ tokens
    const baseTimeMs = Date.now() - 60_000;
    for (let i = 0; i < 35; i++) {
      const ts = new Date(baseTimeMs + i * 100).toISOString();
      const title = `Regra arquitetural critica numero ${i} para governanca de memoria local`;
      const summary = `Resumo detalhado numero ${i}: `.padEnd(240, 'detalhe ');
      const bodyMd = `Corpo completo do item ${i} com explicacoes extensas.\n`.repeat(10);
      const item: MemoryItem = {
        id: generateUlid(),
        tenant_id: null,
        project_id: repoId,
        scope: 'personal',
        epistemic_type: i % 3 === 0 ? 'constraint' : i % 3 === 1 ? 'decision' : 'gotcha',
        lifecycle: 'active',
        origin: 'human',
        title,
        summary,
        body_md: bodyMd,
        valid_from: ts,
        valid_to: null,
        replaces_id: null,
        related_paths: [`packages/mod-${i}/src/index.ts`],
        commit_sha: null,
        provenance: { author_id: 'dev-budget', source_ref: 'seed', session_id: null },
        version: 1,
        content_hash: computeMemoryContentHash({ title, summary, body_md: bodyMd }),
        updated_at: ts,
      };
      const saved = await storage.savePersonalItem(item);
      expect(saved.ok).toBe(true);
    }

    // Seed 1 contested item in project scope -> must produce 1-line contested_alert (and NOT enter delta_items)
    const contestedTs = new Date(baseTimeMs + 5000).toISOString();
    const contestedTitle = 'Conflito concorrente na politica de timeout SQLite';
    const contestedSummary = 'Duas alteracoes simultaneas no timeout SQLite precisam de revisao';
    const contestedBody = 'Detalhes do conflito.';
    const contestedItem: MemoryItem = {
      id: generateUlid(),
      tenant_id: null,
      project_id: repoId,
      scope: 'project',
      epistemic_type: 'decision',
      lifecycle: 'contested',
      origin: 'human',
      title: contestedTitle,
      summary: contestedSummary,
      body_md: contestedBody,
      valid_from: contestedTs,
      valid_to: null,
      replaces_id: null,
      related_paths: [],
      commit_sha: null,
      provenance: { author_id: 'dev-budget', source_ref: 'sync-conflict', session_id: null },
      version: 2,
      content_hash: computeMemoryContentHash({
        title: contestedTitle,
        summary: contestedSummary,
        body_md: contestedBody,
      }),
      updated_at: contestedTs,
    };
    expect(storage.upsertIndexedItem(contestedItem, null).ok).toBe(true);

    // Record a large handoff via memory_handoff
    const handoffRes = await sendUdsRequest(daemon.socketPath, {
      id: 'handoff-1',
      token,
      method: 'memory_handoff',
      params: {
        repo_path: repoDir,
        summary: 'Finalizei implementacao do servidor UDS e testes de autenticacao. '.repeat(20),
        next_steps: Array.from({ length: 10 }, (_, idx) => `Proximo passo detalhado ${idx + 1}`),
        open_questions: ['Validar permissao em macOS', 'Testar timeout em carga'],
        blockers: ['Nenhum bloqueio critico'],
      },
    });
    expect(handoffRes.ok).toBe(true);

    // Execute context_bootstrap
    const bootRes = await sendUdsRequest(daemon.socketPath, {
      id: 'boot-1',
      token,
      method: 'context_bootstrap',
      params: {
        repo_path: repoDir,
        agent: 'claude-code',
      },
    });
    expect(bootRes.ok).toBe(true);
    if (!bootRes.ok) return;

    const boot = ContextBootstrapOutputSchema.parse(bootRes.result);
    expect(boot.token_estimate).toBeLessThanOrEqual(BOOTSTRAP_MAX_TOKENS);
    expect(estimateJsonTokens(boot)).toBeLessThanOrEqual(BOOTSTRAP_MAX_TOKENS);
    expect(boot.contested_alerts).toHaveLength(1);
    expect(boot.contested_alerts[0]).toContain('[CONTESTED]');
    expect(boot.handoff).toBeDefined();
    expect(boot.handoff?.agent_from).toBe('claude-code');
    expect(boot.delta_items.length).toBeGreaterThan(0);
    expect(boot.delta_items.length).toBeLessThan(35);
    expect(boot.delta_items.every((c) => c.lifecycle === 'active')).toBe(true);

    // Verify MemoryReceipt was truly persisted in SQLite
    const receiptResult = storage.getMemoryReceiptById(boot.receipt_id);
    expect(receiptResult.ok).toBe(true);
    if (!receiptResult.ok || receiptResult.value === null) {
      throw new Error('Expected persisted MemoryReceipt');
    }
    expect(receiptResult.value.id).toBe(boot.receipt_id);
    expect(receiptResult.value.agent).toBe('claude-code');
    expect(receiptResult.value.repo_id).toBe(repoId);
    expect(receiptResult.value.token_count).toBe(boot.token_estimate);
    expect(receiptResult.value.token_count).toBeLessThanOrEqual(BOOTSTRAP_MAX_TOKENS);
    expect(receiptResult.value.injected_item_ids).toEqual(boot.delta_items.map((c) => c.id));

    // Add 1 brand-new item AFTER the first receipt and verify temporal delta via since_receipt_id
    await new Promise((resolve) => setTimeout(resolve, 15));
    const newItemRes = await sendUdsRequest(daemon.socketPath, {
      id: 'prop-delta',
      token,
      method: 'memory_propose',
      params: {
        scope: 'personal',
        epistemic_type: 'decision',
        title: 'Item criado apos primeiro recibo',
        body_md: 'Deve aparecer sozinho no delta temporal.',
        repo_path: repoDir,
      },
    });
    expect(newItemRes.ok).toBe(true);
    if (!newItemRes.ok) return;
    const newItem = MemoryProposeOutputSchema.parse(newItemRes.result);

    const deltaBootRes = await sendUdsRequest(daemon.socketPath, {
      id: 'boot-2',
      token,
      method: 'context_bootstrap',
      params: {
        repo_path: repoDir,
        agent: 'claude-code',
        since_receipt_id: boot.receipt_id,
      },
    });
    expect(deltaBootRes.ok).toBe(true);
    if (!deltaBootRes.ok) return;
    const deltaBoot = ContextBootstrapOutputSchema.parse(deltaBootRes.result);
    expect(deltaBoot.token_estimate).toBeLessThanOrEqual(BOOTSTRAP_MAX_TOKENS);
    expect(deltaBoot.delta_items.map((c) => c.id)).toEqual([newItem.id]);
  });
});
