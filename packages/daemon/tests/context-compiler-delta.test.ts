import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  BOOTSTRAP_MAX_TOKENS,
  ContextBootstrapOutputSchema,
  DaemonResponseSchema,
  MemoryProposeOutputSchema,
  ReviewApproveOutputSchema,
  computeHandoffChecksum,
  computeMemoryContentHash,
  generateUlid,
  getEpistemicPriorityTier,
  type DaemonResponse,
  type EpistemicType,
  type HandoffPacket,
  type Lifecycle,
  type MemoryItem,
  type Scope,
  type TeamNotificationCard,
} from '@memorybox/core';
import { LocalStorage } from '@memorybox/storage-local';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ContextCompiler,
  DEFAULT_BOOTSTRAP_SECTION_BUDGETS,
  MemoryBoxDaemon,
  PLACEHOLDER_HEAD_SHA,
  deriveRepoId,
  estimateJsonTokens,
  type SessionRecord,
} from '../src/index.js';

const cleanupDirs: string[] = [];
const activeDaemons: MemoryBoxDaemon[] = [];
const activeStorages: LocalStorage[] = [];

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

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeItem(input: {
  readonly id?: string;
  readonly scope: Scope;
  readonly tenantId?: string | null;
  readonly projectId: string | null;
  readonly epistemicType: EpistemicType;
  readonly lifecycle: Lifecycle;
  readonly title: string;
  readonly summary: string;
  readonly bodyMd?: string;
  readonly replacesId?: string | null;
  readonly updatedAt: string;
  readonly validFrom?: string;
  readonly validTo?: string | null;
  readonly version?: number;
}): MemoryItem {
  const bodyMd = input.bodyMd ?? `${input.summary}\nDetailed body for ${input.title}.`;
  return {
    id: input.id ?? generateUlid(),
    tenant_id: input.scope === 'personal' ? null : (input.tenantId ?? null),
    project_id: input.projectId,
    scope: input.scope,
    epistemic_type: input.epistemicType,
    lifecycle: input.lifecycle,
    origin: 'human',
    title: input.title,
    summary: input.summary,
    body_md: bodyMd,
    valid_from: input.validFrom ?? input.updatedAt,
    valid_to: input.validTo ?? null,
    replaces_id: input.replacesId ?? null,
    related_paths: [],
    commit_sha: null,
    provenance: {
      author_id: 'dev-delta',
      source_ref: 'test-seed',
      session_id: null,
    },
    version: input.version ?? 1,
    content_hash: computeMemoryContentHash({
      title: input.title,
      summary: input.summary,
      body_md: bodyMd,
    }),
    updated_at: input.updatedAt,
  };
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const daemon = activeDaemons.pop();
    if (daemon !== undefined) {
      await daemon.stop();
    }
  }
  while (activeStorages.length > 0) {
    const storage = activeStorages.pop();
    if (storage !== undefined) {
      storage.close();
    }
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('ContextCompiler temporal delta, invalidation alerts, and section budgets', () => {
  it('returns delta_items: [] and omits unchanged handoff for minimal tokens when nothing changed since receipt_1, and re-includes handoff when updated', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-delta-empty-'));
    cleanupDirs.push(dir);
    const repoDir = path.join(dir, 'repo-a');
    await fs.mkdir(repoDir, { recursive: true });
    await fs.writeFile(
      path.join(repoDir, 'AGENTS.md'),
      '# Rules\nKeep it deterministic.\n',
      'utf8',
    );

    const daemon = new MemoryBoxDaemon({
      vaultDir: path.join(dir, 'personal'),
      dbPath: path.join(dir, 'index.sqlite'),
      socketPath: path.join(dir, 'run', 'd.sock'),
      tokenStorePath: path.join(dir, 'run', 'tokens.json'),
    });
    activeDaemons.push(daemon);
    expect((await daemon.start()).ok).toBe(true);

    const issued = await daemon.tokenStore.issueToken({
      client_kind: 'claude-code',
      user_id: 'dev-empty',
      allowed_scopes: ['personal', 'project'],
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;
    const token = issued.value.rawToken;

    // Seed 3 active personal memories and 1 explicit handoff
    for (let i = 0; i < 3; i++) {
      const proposeRes = await sendUdsRequest(daemon.socketPath, {
        id: `seed-${i}`,
        token,
        method: 'memory_propose',
        params: {
          scope: 'personal',
          epistemic_type: i === 0 ? 'constraint' : 'decision',
          title: `Memoria inicial ${i}`,
          body_md: `Conteudo detalhado da memoria inicial numero ${i} para bootstrap completo.`,
          repo_path: repoDir,
        },
      });
      expect(proposeRes.ok).toBe(true);
    }

    const handoffRes = await sendUdsRequest(daemon.socketPath, {
      id: 'handoff-initial',
      token,
      method: 'memory_handoff',
      params: {
        repo_path: repoDir,
        summary: 'Implementei toda a camada inicial de cache e testes unitarios.',
        next_steps: ['Conferir delta temporal', 'Rodar eval set'],
        open_questions: ['Validar orçamento de notificacoes'],
        blockers: [],
      },
    });
    expect(handoffRes.ok).toBe(true);

    // 1. Full bootstrap -> returns items + handoff
    const boot1Res = await sendUdsRequest(daemon.socketPath, {
      id: 'boot-1',
      token,
      method: 'context_bootstrap',
      params: { repo_path: repoDir, agent: 'claude-code' },
    });
    expect(boot1Res.ok).toBe(true);
    if (!boot1Res.ok) return;
    const boot1 = ContextBootstrapOutputSchema.parse(boot1Res.result);
    expect(boot1.delta_items).toHaveLength(3);
    expect(boot1.handoff).toBeDefined();
    expect(boot1.token_estimate).toBeGreaterThan(200);
    expect(boot1.token_estimate).toBeLessThanOrEqual(BOOTSTRAP_MAX_TOKENS);

    // 2. Second bootstrap with since_receipt_id: boot1.receipt_id and ZERO changes
    const boot2Res = await sendUdsRequest(daemon.socketPath, {
      id: 'boot-2',
      token,
      method: 'context_bootstrap',
      params: {
        repo_path: repoDir,
        agent: 'claude-code',
        since_receipt_id: boot1.receipt_id,
      },
    });
    expect(boot2Res.ok).toBe(true);
    if (!boot2Res.ok) return;
    const boot2 = ContextBootstrapOutputSchema.parse(boot2Res.result);
    expect(boot2.delta_items).toEqual([]);
    expect(boot2.contested_alerts).toEqual([]);
    expect(boot2.pending_notifications).toEqual([]);
    expect(boot2.handoff).toBeUndefined();
    expect(boot2.token_estimate).toBeLessThan(120);
    expect(boot2.token_estimate).toBeLessThan(boot1.token_estimate);

    const receipt2Res = daemon.getStorage()!.getMemoryReceiptById(boot2.receipt_id);
    expect(receipt2Res.ok).toBe(true);
    if (receipt2Res.ok && receipt2Res.value !== null) {
      expect(receipt2Res.value.injected_item_ids).toEqual([]);
    }

    // 3. Record a NEW explicit handoff -> next delta MUST include the updated handoff
    await sleepMs(10);
    const handoff2Res = await sendUdsRequest(daemon.socketPath, {
      id: 'handoff-updated',
      token,
      method: 'memory_handoff',
      params: {
        repo_path: repoDir,
        summary: 'Novo handoff criado apos delta vazio.',
        next_steps: ['Finalizar revisao'],
      },
    });
    expect(handoff2Res.ok).toBe(true);

    const boot3Res = await sendUdsRequest(daemon.socketPath, {
      id: 'boot-3',
      token,
      method: 'context_bootstrap',
      params: {
        repo_path: repoDir,
        agent: 'claude-code',
        since_receipt_id: boot2.receipt_id,
      },
    });
    expect(boot3Res.ok).toBe(true);
    if (!boot3Res.ok) return;
    const boot3 = ContextBootstrapOutputSchema.parse(boot3Res.result);
    expect(boot3.delta_items).toEqual([]);
    expect(boot3.handoff).toBeDefined();
    expect(boot3.handoff?.summary).toContain('Novo handoff criado apos delta vazio.');
  });

  it('returns new gotcha + lifecycle invalidation alerts (superseded/expired/rejected/contested deduplicated) and preserves supersession detection across intermediate empty deltas', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-delta-impact-'));
    cleanupDirs.push(dir);
    const repoDir = path.join(dir, 'repo-impact');
    await fs.mkdir(repoDir, { recursive: true });

    const daemon = new MemoryBoxDaemon({
      vaultDir: path.join(dir, 'personal'),
      dbPath: path.join(dir, 'index.sqlite'),
      socketPath: path.join(dir, 'run', 'd.sock'),
      tokenStorePath: path.join(dir, 'run', 'tokens.json'),
    });
    activeDaemons.push(daemon);
    expect((await daemon.start()).ok).toBe(true);

    const agentIssued = await daemon.tokenStore.issueToken({
      client_kind: 'claude-code',
      user_id: 'dev-impact',
      allowed_scopes: ['personal', 'project'],
    });
    const cliIssued = await daemon.tokenStore.issueToken({
      client_kind: 'cli',
      user_id: 'dev-impact',
      allowed_scopes: ['personal', 'project'],
    });
    expect(agentIssued.ok && cliIssued.ok).toBe(true);
    if (!agentIssued.ok || !cliIssued.ok) return;

    const agentToken = agentIssued.value.rawToken;
    const cliToken = cliIssued.value.rawToken;
    const storage = daemon.getStorage()!;
    const repoId = deriveRepoId(repoDir);

    const t0 = new Date(Date.now() - 30_000).toISOString();
    const itemToSupersede = makeItem({
      scope: 'project',
      projectId: repoId,
      epistemicType: 'decision',
      lifecycle: 'active',
      title: 'Usar polling de 30s no sync',
      summary: 'Polling fixo de 30s antes da migracao para cursor incremental.',
      updatedAt: t0,
    });
    const itemToExpire = makeItem({
      scope: 'project',
      projectId: repoId,
      epistemicType: 'observation',
      lifecycle: 'active',
      title: 'Feature flag temporaria de migracao',
      summary: 'Flag ativa apenas durante janela de rollout.',
      updatedAt: t0,
    });
    const itemToReject = makeItem({
      scope: 'project',
      projectId: repoId,
      epistemicType: 'proposal',
      lifecycle: 'active',
      title: 'Cache em memoria sem limite',
      summary: 'Proposta descontinuada apos revisao.',
      updatedAt: t0,
    });
    const itemToContest = makeItem({
      scope: 'project',
      projectId: repoId,
      epistemicType: 'decision',
      lifecycle: 'active',
      title: 'Politica de retry HTTP',
      summary: 'Decisao que entrara em conflito concorrente.',
      updatedAt: t0,
    });
    const itemChainedSupersede = makeItem({
      scope: 'project',
      projectId: repoId,
      epistemicType: 'decision',
      lifecycle: 'active',
      title: 'Timeout padrao do worker local',
      summary: 'Sera substituido depois de um delta vazio intermediario.',
      updatedAt: t0,
    });
    const stableItem = makeItem({
      scope: 'personal',
      projectId: repoId,
      epistemicType: 'constraint',
      lifecycle: 'active',
      title: 'Nunca abrir SQLite fora do Daemon',
      summary: 'Invariante estavel que nao muda entre sessoes.',
      updatedAt: t0,
    });

    for (const item of [
      itemToSupersede,
      itemToExpire,
      itemToReject,
      itemToContest,
      itemChainedSupersede,
    ]) {
      expect(storage.upsertIndexedItem(item, null).ok).toBe(true);
    }
    expect((await storage.savePersonalItem(stableItem)).ok).toBe(true);

    // 1. Initial full bootstrap (receipt_1) injects all 6 active items
    const boot1Res = await sendUdsRequest(daemon.socketPath, {
      id: 'impact-boot-1',
      token: agentToken,
      method: 'context_bootstrap',
      params: { repo_path: repoDir, agent: 'claude-code' },
    });
    expect(boot1Res.ok).toBe(true);
    if (!boot1Res.ok) return;
    const boot1 = ContextBootstrapOutputSchema.parse(boot1Res.result);
    expect(boot1.delta_items).toHaveLength(6);

    await sleepMs(15);

    // 2. Propose replacement for itemToSupersede and approve via CLI -> marks old item superseded
    const replacementPropRes = await sendUdsRequest(daemon.socketPath, {
      id: 'prop-replace',
      token: agentToken,
      method: 'memory_propose',
      params: {
        scope: 'project',
        epistemic_type: 'decision',
        title: 'Usar cursor incremental no sync',
        body_md: 'Substitui polling de 30s por cursor monotono server_seq.',
        replaces_id: itemToSupersede.id,
        repo_path: repoDir,
      },
    });
    expect(replacementPropRes.ok).toBe(true);
    if (!replacementPropRes.ok) return;
    const replacementProp = MemoryProposeOutputSchema.parse(replacementPropRes.result);

    const approveRes = await sendUdsRequest(daemon.socketPath, {
      id: 'approve-replace',
      token: cliToken,
      method: 'review_approve',
      params: { id: replacementProp.id, reason: 'Aprovado para substituir polling' },
    });
    expect(approveRes.ok).toBe(true);
    if (!approveRes.ok) return;
    const approved = ReviewApproveOutputSchema.parse(approveRes.result);
    expect(approved.outcome).toBe('approved');
    expect(approved.superseded_item?.id).toBe(itemToSupersede.id);

    // Create a brand-new active gotcha in personal scope
    const newGotchaRes = await sendUdsRequest(daemon.socketPath, {
      id: 'prop-gotcha',
      token: agentToken,
      method: 'memory_propose',
      params: {
        scope: 'personal',
        epistemic_type: 'gotcha',
        title: 'Evitar FTS5 sem normalizacao de acentos',
        body_md: 'Sempre usar unicode61 remove_diacritics 2 para buscas PT-BR.',
        repo_path: repoDir,
      },
    });
    expect(newGotchaRes.ok).toBe(true);
    if (!newGotchaRes.ok) return;
    const newGotcha = MemoryProposeOutputSchema.parse(newGotchaRes.result);

    // Transition the other injected items to expired, rejected, and contested
    const tAfter = new Date().toISOString();
    expect(
      storage.upsertIndexedItem(
        { ...itemToExpire, lifecycle: 'expired', valid_to: tAfter, version: 2, updated_at: tAfter },
        null,
      ).ok,
    ).toBe(true);
    expect(
      storage.upsertIndexedItem(
        { ...itemToReject, lifecycle: 'rejected', version: 2, updated_at: tAfter },
        null,
      ).ok,
    ).toBe(true);
    expect(
      storage.upsertIndexedItem(
        { ...itemToContest, lifecycle: 'contested', version: 2, updated_at: tAfter },
        null,
      ).ok,
    ).toBe(true);

    // 3. Delta bootstrap since receipt_1
    const boot2Res = await sendUdsRequest(daemon.socketPath, {
      id: 'impact-boot-2',
      token: agentToken,
      method: 'context_bootstrap',
      params: {
        repo_path: repoDir,
        agent: 'claude-code',
        since_receipt_id: boot1.receipt_id,
      },
    });
    expect(boot2Res.ok).toBe(true);
    if (!boot2Res.ok) return;
    const boot2 = ContextBootstrapOutputSchema.parse(boot2Res.result);

    // Delta items: ONLY the new gotcha (Tier 1 first) + the approved replacement decision (Tier 2)
    expect(boot2.delta_items.map((c) => c.id)).toEqual([newGotcha.id, replacementProp.id]);
    expect(boot2.delta_items.some((c) => c.id === stableItem.id)).toBe(false);

    // Impact alerts: contested (once, deduplicated with listContested), superseded (with replaced_by), expired, rejected
    expect(boot2.contested_alerts).toHaveLength(4);
    expect(boot2.contested_alerts[0]).toContain(`[CONTESTED] ${itemToContest.id}:`);
    expect(boot2.contested_alerts[1]).toContain(`[SUPERSEDED] ${itemToSupersede.id}:`);
    expect(boot2.contested_alerts[1]).toContain(`replaced by ${replacementProp.id}`);
    expect(boot2.contested_alerts[2]).toContain(`[EXPIRED] ${itemToExpire.id}:`);
    expect(boot2.contested_alerts[3]).toContain(`[REJECTED] ${itemToReject.id}:`);

    // 4. Intermediate EMPTY delta (boot_3 since boot_2) -> delta_items: [], receipt_3.injected_item_ids: []
    await sleepMs(15);
    // Resolve contested item out-of-band so alerts are clean for the chained-empty-delta assertion
    expect(
      storage.upsertIndexedItem(
        {
          ...itemToContest,
          lifecycle: 'expired',
          valid_to: new Date().toISOString(),
          version: 3,
          updated_at: tAfter,
        },
        null,
      ).ok,
    ).toBe(true);

    const boot3Res = await sendUdsRequest(daemon.socketPath, {
      id: 'impact-boot-3',
      token: agentToken,
      method: 'context_bootstrap',
      params: {
        repo_path: repoDir,
        agent: 'claude-code',
        since_receipt_id: boot2.receipt_id,
      },
    });
    expect(boot3Res.ok).toBe(true);
    if (!boot3Res.ok) return;
    const boot3 = ContextBootstrapOutputSchema.parse(boot3Res.result);
    expect(boot3.delta_items).toEqual([]);
    expect(boot3.contested_alerts).toEqual([]);

    const receipt3 = storage.getMemoryReceiptById(boot3.receipt_id);
    expect(receipt3.ok).toBe(true);
    if (receipt3.ok && receipt3.value !== null) {
      expect(receipt3.value.injected_item_ids).toEqual([]);
    }

    // 5. AFTER the empty delta (boot_3), supersede itemChainedSupersede (which was injected in boot_1!)
    await sleepMs(15);
    const chainedPropRes = await sendUdsRequest(daemon.socketPath, {
      id: 'prop-chained-replace',
      token: agentToken,
      method: 'memory_propose',
      params: {
        scope: 'project',
        epistemic_type: 'decision',
        title: 'Timeout dinamico do worker local',
        body_md: 'Ajusta timeout por operacao em vez de valor fixo.',
        replaces_id: itemChainedSupersede.id,
        repo_path: repoDir,
      },
    });
    expect(chainedPropRes.ok).toBe(true);
    if (!chainedPropRes.ok) return;
    const chainedProp = MemoryProposeOutputSchema.parse(chainedPropRes.result);

    const chainedApproveRes = await sendUdsRequest(daemon.socketPath, {
      id: 'approve-chained',
      token: cliToken,
      method: 'review_approve',
      params: { id: chainedProp.id, reason: 'Substituindo timeout antigo' },
    });
    expect(chainedApproveRes.ok).toBe(true);

    // 6. boot_4(since_receipt_id: boot_3) MUST still detect [SUPERSEDED] for itemChainedSupersede
    //    AND MUST NOT re-spam old superseded/expired/rejected alerts from before boot_3
    const boot4Res = await sendUdsRequest(daemon.socketPath, {
      id: 'impact-boot-4',
      token: agentToken,
      method: 'context_bootstrap',
      params: {
        repo_path: repoDir,
        agent: 'claude-code',
        since_receipt_id: boot3.receipt_id,
      },
    });
    expect(boot4Res.ok).toBe(true);
    if (!boot4Res.ok) return;
    const boot4 = ContextBootstrapOutputSchema.parse(boot4Res.result);
    expect(boot4.delta_items.map((c) => c.id)).toEqual([chainedProp.id]);
    expect(boot4.contested_alerts).toHaveLength(1);
    expect(boot4.contested_alerts[0]).toContain(`[SUPERSEDED] ${itemChainedSupersede.id}:`);
    expect(boot4.contested_alerts[0]).toContain(`replaced by ${chainedProp.id}`);

    // 7. boot_5(since_receipt_id: boot_4) with no further changes emits zero alerts & zero items
    const boot5Res = await sendUdsRequest(daemon.socketPath, {
      id: 'impact-boot-5',
      token: agentToken,
      method: 'context_bootstrap',
      params: {
        repo_path: repoDir,
        agent: 'claude-code',
        since_receipt_id: boot4.receipt_id,
      },
    });
    expect(boot5Res.ok).toBe(true);
    if (!boot5Res.ok) return;
    const boot5 = ContextBootstrapOutputSchema.parse(boot5Res.result);
    expect(boot5.delta_items).toEqual([]);
    expect(boot5.contested_alerts).toEqual([]);
  });

  it('enforces <= 1500 tokens, per-section budgets, epistemic priority ordering, deduplication, and deterministic bootstrap_hash under heavy load', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-delta-stress-'));
    cleanupDirs.push(dir);
    const repoDir = path.join(dir, 'repo-stress');
    await fs.mkdir(repoDir, { recursive: true });
    await fs.writeFile(path.join(repoDir, 'AGENTS.md'), '# Constitution\nStress test.\n', 'utf8');

    const storageResult = LocalStorage.open({
      vaultDir: path.join(dir, 'personal'),
      dbPath: path.join(dir, 'index.sqlite'),
    });
    expect(storageResult.ok).toBe(true);
    if (!storageResult.ok) return;
    const storage = storageResult.value;
    activeStorages.push(storage);

    const repoId = deriveRepoId(repoDir);
    const baseMs = Date.now() - 120_000;

    // Seed 65 active items: observations/proposals are NEWEST, decisions middle, constraints/gotchas mixed
    // to prove epistemic priority beats raw recency across tiers, while recency orders within the same tier.
    const typesOrder: EpistemicType[] = [
      'observation',
      'proposal',
      'decision',
      'gotcha',
      'constraint',
    ];
    for (let i = 0; i < 65; i++) {
      const epistemicType = typesOrder[i % typesOrder.length]!;
      // Make observations/proposals have the newest timestamps and constraints/gotchas slightly older
      const tierOffset =
        epistemicType === 'observation' || epistemicType === 'proposal'
          ? 80_000
          : epistemicType === 'decision'
            ? 40_000
            : 0;
      const updatedAt = new Date(baseMs + tierOffset + i * 250).toISOString();
      const item = makeItem({
        scope: 'project',
        projectId: repoId,
        epistemicType,
        lifecycle: 'active',
        title: `Item ${epistemicType} #${i}`,
        summary: `Resumo compacto do item ${epistemicType} numero ${i} para validar prioridade e teto.`,
        updatedAt,
      });
      expect(storage.upsertIndexedItem(item, null).ok).toBe(true);
    }

    // Seed 12 contested items to stress the alerts section budget (200 tokens)
    for (let i = 0; i < 12; i++) {
      const ts = new Date(baseMs + i * 100).toISOString();
      const contested = makeItem({
        scope: 'project',
        projectId: repoId,
        epistemicType: 'decision',
        lifecycle: 'contested',
        title: `Conflito concorrente numero ${i} com titulo longo para pressionar orcamento de alertas`,
        summary: 'Conflito aguardando resolucao humana.',
        updatedAt: ts,
      });
      expect(storage.upsertIndexedItem(contested, null).ok).toBe(true);
    }

    // Seed a very large HandoffPacket to stress the handoff section budget (450 tokens)
    const handoffNow = new Date(baseMs + 95_000).toISOString();
    const handoffBase = {
      repo_id: repoId,
      agent_from: 'claude-code' as const,
      branch: 'feat/context-compiler-stress-test-branch-name',
      head_sha: PLACEHOLDER_HEAD_SHA,
      diff_stat: ' 24 files changed, 1450 insertions(+), 320 deletions(-)\n'.repeat(12),
      modified_files: Array.from({ length: 20 }, (_, i) => `packages/mod-${i}/src/file-${i}.ts`),
      failing_checks: Array.from(
        { length: 8 },
        (_, i) => `pnpm test failed in suite ${i}: expected budget <= 1500`,
      ),
      summary: 'Resumo extenso de sessao de trabalho com varios detalhes tecnicos. '.repeat(25),
      next_steps: Array.from({ length: 12 }, (_, i) => `Passo detalhado numero ${i} da entrega`),
      open_questions: Array.from({ length: 8 }, (_, i) => `Questao aberta ${i} para revisao`),
      blockers: Array.from({ length: 6 }, (_, i) => `Bloqueio tecnico ${i}`),
    };
    const bigPacket: HandoffPacket = {
      id: generateUlid(),
      ...handoffBase,
      checksum: computeHandoffChecksum(handoffBase),
      created_at: handoffNow,
    };
    expect(storage.saveHandoffPacket(bigPacket).ok).toBe(true);

    // Provide duplicate + urgent + normal pending notifications to stress Section 4 (150 tokens)
    const urgentNotifId = generateUlid();
    const olderNormalId = generateUlid();
    const newerNormalId = generateUlid();
    const extraNotifs: TeamNotificationCard[] = [
      {
        id: olderNormalId,
        from: '@ana',
        summary: 'Normal mais antiga sobre revisao de schema.',
        urgent: false,
        created_at: new Date(baseMs + 10_000).toISOString(),
      },
      {
        id: urgentNotifId,
        from: '@renan',
        summary: 'Urgente: migracao RLS precisa ser validada antes do merge.',
        urgent: true,
        created_at: new Date(baseMs + 5_000).toISOString(),
      },
      {
        // Intentional duplicate ID to prove deduplication
        id: urgentNotifId,
        from: '@renan',
        summary: 'Duplicada que nao deve entrar duas vezes.',
        urgent: true,
        created_at: new Date(baseMs + 5_000).toISOString(),
      },
      {
        id: newerNormalId,
        from: '@carlos',
        summary: 'Normal mais recente sobre pipeline CI.',
        urgent: false,
        created_at: new Date(baseMs + 20_000).toISOString(),
      },
      ...Array.from({ length: 8 }, (_, idx) => ({
        id: generateUlid(),
        from: `@dev${idx}`,
        summary: `Notificacao adicional numero ${idx} para estourar o teto de 150 tokens da secao 4.`,
        urgent: false,
        created_at: new Date(baseMs + 1_000 + idx * 10).toISOString(),
      })),
    ];

    const compiler = new ContextCompiler({
      storage,
      pendingNotificationsProvider: {
        listPending: () => extraNotifs,
      },
    });

    const session: SessionRecord = {
      token_id: generateUlid(),
      client_kind: 'claude-code',
      user_id: 'dev-stress',
      allowed_scopes: ['personal', 'project'],
      tenant_id: null,
      allowed_project_ids: null,
      created_at: new Date(baseMs).toISOString(),
      revoked_at: null,
    };

    const res1 = await compiler.compile(session, 'claude-code', {
      repo_path: repoDir,
      agent: 'claude-code',
    });
    expect(res1.ok).toBe(true);
    if (!res1.ok) return;
    const out1 = res1.value;

    // Hard total token ceiling
    expect(out1.token_estimate).toBeLessThanOrEqual(BOOTSTRAP_MAX_TOKENS);
    expect(estimateJsonTokens(out1)).toBeLessThanOrEqual(BOOTSTRAP_MAX_TOKENS);

    // Every section populated and bounded by its fixed section budget
    expect(out1.contested_alerts.length).toBeGreaterThan(0);
    expect(out1.contested_alerts.length).toBeLessThan(12);
    expect(estimateJsonTokens(out1.contested_alerts)).toBeLessThanOrEqual(
      DEFAULT_BOOTSTRAP_SECTION_BUDGETS.alerts + 5,
    );

    expect(out1.handoff).toBeDefined();
    expect(estimateJsonTokens(out1.handoff)).toBeLessThanOrEqual(
      DEFAULT_BOOTSTRAP_SECTION_BUDGETS.handoff,
    );

    expect(out1.delta_items.length).toBeGreaterThan(0);
    expect(out1.delta_items.length).toBeLessThan(65);
    expect(estimateJsonTokens(out1.delta_items)).toBeLessThanOrEqual(
      DEFAULT_BOOTSTRAP_SECTION_BUDGETS.delta_items + 5,
    );

    expect(out1.pending_notifications.length).toBeGreaterThan(0);
    expect(out1.pending_notifications.length).toBeLessThan(extraNotifs.length);
    expect(out1.pending_notifications[0]?.id).toBe(urgentNotifId);
    expect(estimateJsonTokens(out1.pending_notifications)).toBeLessThanOrEqual(
      DEFAULT_BOOTSTRAP_SECTION_BUDGETS.pending_notifications + 5,
    );

    // Deduplication across all sections
    expect(new Set(out1.delta_items.map((c) => c.id)).size).toBe(out1.delta_items.length);
    expect(new Set(out1.contested_alerts).size).toBe(out1.contested_alerts.length);
    expect(new Set(out1.pending_notifications.map((n) => n.id)).size).toBe(
      out1.pending_notifications.length,
    );

    // Strict epistemic priority monotonicity: constraint/gotcha (tier 1) > decision (tier 2) > proposal/observation (tier 3)
    const tiers = out1.delta_items.map((card) => getEpistemicPriorityTier(card.epistemic_type));
    for (let i = 1; i < tiers.length; i++) {
      expect(tiers[i]!).toBeGreaterThanOrEqual(tiers[i - 1]!);
    }
    // Because there are 26 Tier-1 items (13 constraints + 13 gotchas), all selected items under 630 tokens must be Tier 1
    expect(tiers.every((tier) => tier === 1)).toBe(true);
    // Within Tier 1, most recent items (highest valid_from/updated_at) come first
    for (let i = 1; i < out1.delta_items.length; i++) {
      expect(out1.delta_items[i - 1]!.valid_from >= out1.delta_items[i]!.valid_from).toBe(true);
    }

    // Deterministic bootstrap_hash: second compile on unchanged state produces different receipt_id/as_of, SAME bootstrap_hash
    await sleepMs(10);
    const res2 = await compiler.compile(session, 'claude-code', {
      repo_path: repoDir,
      agent: 'claude-code',
    });
    expect(res2.ok).toBe(true);
    if (!res2.ok) return;
    expect(res2.value.receipt_id).not.toBe(out1.receipt_id);
    expect(res2.value.as_of).not.toBe(out1.as_of);

    const rec1 = storage.getMemoryReceiptById(out1.receipt_id);
    const rec2 = storage.getMemoryReceiptById(res2.value.receipt_id);
    expect(rec1.ok && rec2.ok).toBe(true);
    if (rec1.ok && rec2.ok && rec1.value !== null && rec2.value !== null) {
      expect(rec1.value.bootstrap_hash).toBe(rec2.value.bootstrap_hash);
    }

    // Changing state (adding a newer constraint) MUST change bootstrap_hash
    const newestConstraint = makeItem({
      scope: 'project',
      projectId: repoId,
      epistemicType: 'constraint',
      lifecycle: 'active',
      title: 'Nova restricao mais recente que todas',
      summary: 'Altera o conjunto de topo e muda o bootstrap_hash.',
      updatedAt: new Date(Date.now() + 1_000).toISOString(),
    });
    expect(storage.upsertIndexedItem(newestConstraint, null).ok).toBe(true);

    const res3 = await compiler.compile(session, 'claude-code', {
      repo_path: repoDir,
      agent: 'claude-code',
    });
    expect(res3.ok).toBe(true);
    if (!res3.ok) return;
    const rec3 = storage.getMemoryReceiptById(res3.value.receipt_id);
    expect(rec3.ok).toBe(true);
    if (rec1.ok && rec3.ok && rec1.value !== null && rec3.value !== null) {
      expect(rec3.value.bootstrap_hash).not.toBe(rec1.value.bootstrap_hash);
    }
  });

  it('falls back cleanly to full bootstrap without leaking data when since_receipt_id is unknown, from another repo_id, or from an incompatible session/scope', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-delta-fallback-'));
    cleanupDirs.push(dir);
    const repoA = path.join(dir, 'repo-alpha');
    const repoB = path.join(dir, 'repo-beta');
    await fs.mkdir(repoA, { recursive: true });
    await fs.mkdir(repoB, { recursive: true });

    const daemon = new MemoryBoxDaemon({
      vaultDir: path.join(dir, 'personal'),
      dbPath: path.join(dir, 'index.sqlite'),
      socketPath: path.join(dir, 'run', 'd.sock'),
      tokenStorePath: path.join(dir, 'run', 'tokens.json'),
    });
    activeDaemons.push(daemon);
    expect((await daemon.start()).ok).toBe(true);

    const fullUserTokenRes = await daemon.tokenStore.issueToken({
      client_kind: 'claude-code',
      user_id: 'alice',
      allowed_scopes: ['personal', 'project'],
    });
    const personalOnlyTokenRes = await daemon.tokenStore.issueToken({
      client_kind: 'codex',
      user_id: 'alice',
      allowed_scopes: ['personal'],
    });
    const otherUserTokenRes = await daemon.tokenStore.issueToken({
      client_kind: 'claude-code',
      user_id: 'bob',
      allowed_scopes: ['personal', 'project'],
    });
    expect(fullUserTokenRes.ok && personalOnlyTokenRes.ok && otherUserTokenRes.ok).toBe(true);
    if (!fullUserTokenRes.ok || !personalOnlyTokenRes.ok || !otherUserTokenRes.ok) return;

    const fullToken = fullUserTokenRes.value.rawToken;
    const personalOnlyToken = personalOnlyTokenRes.value.rawToken;
    const otherUserToken = otherUserTokenRes.value.rawToken;

    const storage = daemon.getStorage()!;
    const repoAId = deriveRepoId(repoA);
    const repoBId = deriveRepoId(repoB);
    const t0 = new Date(Date.now() - 20_000).toISOString();

    const itemRepoA = makeItem({
      scope: 'project',
      projectId: repoAId,
      epistemicType: 'decision',
      lifecycle: 'active',
      title: 'Decisao exclusiva do repo Alpha',
      summary: 'Nunca deve vazar para repo Beta.',
      updatedAt: t0,
    });
    const itemRepoBProject = makeItem({
      scope: 'project',
      projectId: repoBId,
      epistemicType: 'constraint',
      lifecycle: 'active',
      title: 'Restricao exclusiva do repo Beta',
      summary: 'Deve voltar no fallback completo do repo Beta.',
      updatedAt: t0,
    });
    const itemRepoBPersonal = makeItem({
      scope: 'personal',
      projectId: repoBId,
      epistemicType: 'gotcha',
      lifecycle: 'active',
      title: 'Nota pessoal do repo Beta',
      summary: 'Visivel tambem para sessao personal-only.',
      updatedAt: t0,
    });

    expect(storage.upsertIndexedItem(itemRepoA, null).ok).toBe(true);
    expect(storage.upsertIndexedItem(itemRepoBProject, null).ok).toBe(true);
    expect((await storage.savePersonalItem(itemRepoBPersonal)).ok).toBe(true);

    // 1. Unknown since_receipt_id -> clean fallback to full bootstrap for repo B
    const unknownRes = await sendUdsRequest(daemon.socketPath, {
      id: 'fb-unknown',
      token: fullToken,
      method: 'context_bootstrap',
      params: {
        repo_path: repoB,
        agent: 'claude-code',
        since_receipt_id: generateUlid(),
      },
    });
    expect(unknownRes.ok).toBe(true);
    if (!unknownRes.ok) return;
    const unknownBoot = ContextBootstrapOutputSchema.parse(unknownRes.result);
    expect(new Set(unknownBoot.delta_items.map((c) => c.id))).toEqual(
      new Set([itemRepoBProject.id, itemRepoBPersonal.id]),
    );

    // 2. Receipt from repo A (and mark itemRepoA superseded) passed to repo B -> full fallback, ZERO leakage of repo A
    const repoABootRes = await sendUdsRequest(daemon.socketPath, {
      id: 'fb-repo-a',
      token: fullToken,
      method: 'context_bootstrap',
      params: { repo_path: repoA, agent: 'claude-code' },
    });
    expect(repoABootRes.ok).toBe(true);
    if (!repoABootRes.ok) return;
    const repoABoot = ContextBootstrapOutputSchema.parse(repoABootRes.result);
    expect(repoABoot.delta_items.map((c) => c.id)).toEqual([itemRepoA.id]);

    expect(
      storage.upsertIndexedItem(
        {
          ...itemRepoA,
          lifecycle: 'superseded',
          valid_to: new Date().toISOString(),
          version: 2,
          updated_at: new Date().toISOString(),
        },
        null,
      ).ok,
    ).toBe(true);

    const crossRepoRes = await sendUdsRequest(daemon.socketPath, {
      id: 'fb-cross-repo',
      token: fullToken,
      method: 'context_bootstrap',
      params: {
        repo_path: repoB,
        agent: 'claude-code',
        since_receipt_id: repoABoot.receipt_id,
      },
    });
    expect(crossRepoRes.ok).toBe(true);
    if (!crossRepoRes.ok) return;
    const crossRepoBoot = ContextBootstrapOutputSchema.parse(crossRepoRes.result);
    expect(new Set(crossRepoBoot.delta_items.map((c) => c.id))).toEqual(
      new Set([itemRepoBProject.id, itemRepoBPersonal.id]),
    );
    expect(crossRepoBoot.contested_alerts).toEqual([]);

    // 3. Receipt from personal-only session passed to wider ['personal', 'project'] session -> full fallback (project item not missed!)
    const personalReceiptRes = await sendUdsRequest(daemon.socketPath, {
      id: 'fb-personal-only',
      token: personalOnlyToken,
      method: 'context_bootstrap',
      params: { repo_path: repoB, agent: 'codex' },
    });
    expect(personalReceiptRes.ok).toBe(true);
    if (!personalReceiptRes.ok) return;
    const personalReceiptBoot = ContextBootstrapOutputSchema.parse(personalReceiptRes.result);
    expect(personalReceiptBoot.delta_items.map((c) => c.id)).toEqual([itemRepoBPersonal.id]);

    const widerScopeRes = await sendUdsRequest(daemon.socketPath, {
      id: 'fb-wider-scope',
      token: fullToken,
      method: 'context_bootstrap',
      params: {
        repo_path: repoB,
        agent: 'claude-code',
        since_receipt_id: personalReceiptBoot.receipt_id,
      },
    });
    expect(widerScopeRes.ok).toBe(true);
    if (!widerScopeRes.ok) return;
    const widerScopeBoot = ContextBootstrapOutputSchema.parse(widerScopeRes.result);
    expect(new Set(widerScopeBoot.delta_items.map((c) => c.id))).toEqual(
      new Set([itemRepoBProject.id, itemRepoBPersonal.id]),
    );

    // 4. Receipt from alice passed by bob (different user_id) -> clean fallback to full bootstrap (not empty delta)
    const crossUserRes = await sendUdsRequest(daemon.socketPath, {
      id: 'fb-cross-user',
      token: otherUserToken,
      method: 'context_bootstrap',
      params: {
        repo_path: repoB,
        agent: 'claude-code',
        since_receipt_id: unknownBoot.receipt_id,
      },
    });
    expect(crossUserRes.ok).toBe(true);
    if (!crossUserRes.ok) return;
    const crossUserBoot = ContextBootstrapOutputSchema.parse(crossUserRes.result);
    expect(new Set(crossUserBoot.delta_items.map((c) => c.id))).toEqual(
      new Set([itemRepoBProject.id, itemRepoBPersonal.id]),
    );
  });
});
