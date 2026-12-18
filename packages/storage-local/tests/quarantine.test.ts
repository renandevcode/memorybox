import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  computeMemoryContentHash,
  generateUlid,
  type EpistemicType,
  type Lifecycle,
  type MemoryItem,
  type Origin,
  type Scope,
} from '@memorybox/core';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalStorage } from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeItem(overrides: {
  id?: string;
  scope?: Scope;
  tenant_id?: string | null;
  project_id?: string | null;
  epistemic_type?: EpistemicType;
  lifecycle?: Lifecycle;
  origin?: Origin;
  title: string;
  body_md: string;
  replaces_id?: string | null;
}): MemoryItem {
  const now = new Date().toISOString();
  const scope = overrides.scope ?? 'project';
  const summary = overrides.title;
  return {
    id: overrides.id ?? generateUlid(),
    tenant_id: scope === 'personal' ? null : (overrides.tenant_id ?? null),
    project_id: overrides.project_id === undefined ? 'repo_alpha' : overrides.project_id,
    scope,
    epistemic_type: overrides.epistemic_type ?? 'decision',
    lifecycle: overrides.lifecycle ?? (scope === 'personal' ? 'active' : 'proposed'),
    origin: overrides.origin ?? 'agent',
    title: overrides.title,
    summary,
    body_md: overrides.body_md,
    valid_from: now,
    valid_to: null,
    replaces_id: overrides.replaces_id ?? null,
    related_paths: ['packages/storage-local/src/db.ts'],
    commit_sha: null,
    provenance: {
      author_id: 'usr_tester',
      source_ref: 'mcp:claude-code',
      session_id: 'tok_test',
    },
    version: 1,
    content_hash: computeMemoryContentHash({
      title: overrides.title,
      summary,
      body_md: overrides.body_md,
    }),
    updated_at: now,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('LocalStorage quarantine review, replaces_id conflict, and audit ledger', () => {
  it('promotes proposed -> active with audit entry and makes item immediately searchable via FTS5', async () => {
    const dir = await makeTempDir('mb-q-store-');
    const opened = LocalStorage.open({
      vaultDir: path.join(dir, 'personal'),
      dbPath: path.join(dir, 'index.sqlite'),
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    try {
      const proposed = makeItem({
        title: 'Usar transacoes explicitas no SQLite WAL',
        body_md: 'Toda aprovacao de quarentena executa transacao atomica no better-sqlite3.',
      });
      expect(opened.value.upsertIndexedItem(proposed).ok).toBe(true);

      // Proposed item must be invisible in FTS5 search and active getById
      const searchBefore = opened.value.search({
        query: 'quarentena atomica',
        scopes: ['project'],
        projectId: 'repo_alpha',
      });
      expect(searchBefore.ok).toBe(true);
      if (searchBefore.ok) {
        expect(searchBefore.value).toHaveLength(0);
      }

      const queueBefore = opened.value.listReviewQueue({
        scopes: ['personal', 'project', 'org'],
        projectId: 'repo_alpha',
      });
      expect(queueBefore.ok).toBe(true);
      if (queueBefore.ok) {
        expect(queueBefore.value).toHaveLength(1);
        expect(queueBefore.value[0]?.id).toBe(proposed.id);
        expect(queueBefore.value[0]?.lifecycle).toBe('proposed');
      }

      const approved = opened.value.approveMemoryItem({
        id: proposed.id,
        actorId: 'usr_reviewer',
        scopes: ['personal', 'project'],
        reason: 'Revisado e aprovado',
      });
      expect(approved.ok).toBe(true);
      if (!approved.ok) return;

      expect(approved.value.outcome).toBe('approved');
      expect(approved.value.item.lifecycle).toBe('active');
      expect(approved.value.item.version).toBe(2);
      expect(approved.value.supersededItem).toBeNull();
      expect(approved.value.conflictReason).toBeNull();
      expect(approved.value.auditEvent.action).toBe('approve');
      expect(approved.value.auditEvent.actor_id).toBe('usr_reviewer');
      expect(approved.value.auditEvent.actor_kind).toBe('human');
      expect(approved.value.auditEvent.previous_lifecycle).toBe('proposed');
      expect(approved.value.auditEvent.new_lifecycle).toBe('active');
      expect(approved.value.auditEvent.reason).toBe('Revisado e aprovado');

      // Now searchable via FTS5 and absent from review queue
      const searchAfter = opened.value.search({
        query: 'quarentena atomica',
        scopes: ['project'],
        projectId: 'repo_alpha',
      });
      expect(searchAfter.ok).toBe(true);
      if (searchAfter.ok) {
        expect(searchAfter.value.map((c) => c.id)).toEqual([proposed.id]);
      }

      const queueAfter = opened.value.listReviewQueue({ scopes: ['project'] });
      expect(queueAfter.ok).toBe(true);
      if (queueAfter.ok) {
        expect(queueAfter.value).toHaveLength(0);
      }

      const auditEvents = opened.value.listReviewAuditEvents(proposed.id);
      expect(auditEvents.ok).toBe(true);
      if (auditEvents.ok) {
        expect(auditEvents.value).toHaveLength(1);
        expect(auditEvents.value[0]?.id).toBe(approved.value.auditEvent.id);
      }
    } finally {
      opened.value.close();
    }
  });

  it('atomically supersedes active replaces_id target and marks concurrent replacement as contested without overwriting', async () => {
    const dir = await makeTempDir('mb-q-replace-');
    const opened = LocalStorage.open({
      vaultDir: path.join(dir, 'personal'),
      dbPath: path.join(dir, 'index.sqlite'),
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    try {
      const original = makeItem({
        lifecycle: 'active',
        origin: 'human',
        title: 'Decisao v1 timeout HTTP 30s',
        body_md: 'Configurar timeout HTTP legado em 30 segundos para clientes internos.',
      });
      const replacementA = makeItem({
        title: 'Decisao v2 timeout HTTP 10s',
        body_md: 'Reduzir timeout HTTP para 10 segundos com retry exponencial.',
        replaces_id: original.id,
      });
      const replacementB = makeItem({
        title: 'Decisao v2 alternativa timeout HTTP 5s',
        body_md: 'Reduzir timeout HTTP para 5 segundos sem retry.',
        replaces_id: original.id,
      });

      expect(opened.value.upsertIndexedItem(original).ok).toBe(true);
      expect(opened.value.upsertIndexedItem(replacementA).ok).toBe(true);
      expect(opened.value.upsertIndexedItem(replacementB).ok).toBe(true);

      // Approve replacementA -> original becomes superseded, replacementA becomes active
      const approveA = opened.value.approveMemoryItem({
        id: replacementA.id,
        actorId: 'usr_reviewer',
        scopes: ['project'],
      });
      expect(approveA.ok).toBe(true);
      if (!approveA.ok) return;

      expect(approveA.value.outcome).toBe('approved');
      expect(approveA.value.item.lifecycle).toBe('active');
      expect(approveA.value.supersededItem?.id).toBe(original.id);
      expect(approveA.value.supersededItem?.lifecycle).toBe('superseded');
      expect(approveA.value.supersededItem?.valid_to).not.toBeNull();

      // Search excludes superseded original and returns replacementA
      const searchAfterA = opened.value.search({
        query: 'timeout HTTP',
        scopes: ['project'],
        projectId: 'repo_alpha',
      });
      expect(searchAfterA.ok).toBe(true);
      if (searchAfterA.ok) {
        expect(searchAfterA.value.map((c) => c.id)).toEqual([replacementA.id]);
      }

      // Approve replacementB -> original is already superseded -> MUST become contested
      const approveB = opened.value.approveMemoryItem({
        id: replacementB.id,
        actorId: 'usr_reviewer',
        scopes: ['project'],
      });
      expect(approveB.ok).toBe(true);
      if (!approveB.ok) return;

      expect(approveB.value.outcome).toBe('contested');
      expect(approveB.value.item.lifecycle).toBe('contested');
      expect(approveB.value.supersededItem).toBeNull();
      expect(approveB.value.conflictReason).toContain('superseded');
      expect(approveB.value.auditEvent.action).toBe('conflict_contested');
      expect(approveB.value.auditEvent.actor_kind).toBe('system');

      // Contested item is excluded from search and listed in review queue & listContested
      const searchAfterB = opened.value.search({
        query: 'timeout HTTP',
        scopes: ['project'],
        projectId: 'repo_alpha',
      });
      expect(searchAfterB.ok).toBe(true);
      if (searchAfterB.ok) {
        expect(searchAfterB.value.map((c) => c.id)).toEqual([replacementA.id]);
      }

      const contested = opened.value.listContested({
        scopes: ['project'],
        projectId: 'repo_alpha',
      });
      expect(contested.ok).toBe(true);
      if (contested.ok) {
        expect(contested.value.map((c) => c.id)).toEqual([replacementB.id]);
      }

      // Approving contested without resolveConflict fails with CONFLICT_RESOLUTION_REQUIRED
      const retryNoFlag = opened.value.approveMemoryItem({
        id: replacementB.id,
        actorId: 'usr_reviewer',
        scopes: ['project'],
      });
      expect(retryNoFlag.ok).toBe(false);
      if (!retryNoFlag.ok) {
        expect(retryNoFlag.error.code).toBe('CONFLICT_RESOLUTION_REQUIRED');
      }

      // Explicit conflict resolution promotes contested -> active and appends resolve_contested audit
      const resolved = opened.value.approveMemoryItem({
        id: replacementB.id,
        actorId: 'usr_reviewer',
        scopes: ['project'],
        resolveConflict: true,
        reason: 'Validado manualmente com o time',
      });
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.value.outcome).toBe('approved');
        expect(resolved.value.item.lifecycle).toBe('active');
        expect(resolved.value.auditEvent.action).toBe('resolve_contested');
      }

      const auditTrail = opened.value.listReviewAuditEvents(replacementB.id);
      expect(auditTrail.ok).toBe(true);
      if (auditTrail.ok) {
        expect(auditTrail.value).toHaveLength(2);
        const actions = new Set(auditTrail.value.map((e) => e.action));
        expect(actions).toEqual(new Set(['conflict_contested', 'resolve_contested']));
      }
    } finally {
      opened.value.close();
    }
  });

  it('aborts with SCOPE_VIOLATION without mutation if replaces_id crosses personal or project boundary', async () => {
    const dir = await makeTempDir('mb-q-scope-');
    const opened = LocalStorage.open({
      vaultDir: path.join(dir, 'personal'),
      dbPath: path.join(dir, 'index.sqlite'),
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    try {
      const personalItem = makeItem({
        scope: 'personal',
        project_id: 'repo_alpha',
        lifecycle: 'active',
        origin: 'human',
        title: 'Nota pessoal imutavel por projeto',
        body_md: 'Anotacao pessoal local.',
      });
      const otherProjectItem = makeItem({
        scope: 'project',
        project_id: 'repo_beta',
        lifecycle: 'active',
        origin: 'human',
        title: 'Decisao do repo_beta',
        body_md: 'Decisao exclusiva do projeto beta.',
      });
      expect((await opened.value.savePersonalItem(personalItem)).ok).toBe(true);
      expect(opened.value.upsertIndexedItem(otherProjectItem).ok).toBe(true);

      const badPersonalReplace = makeItem({
        scope: 'project',
        project_id: 'repo_alpha',
        title: 'Tentativa de substituir item pessoal',
        body_md: 'Nao deve substituir cofre pessoal.',
        replaces_id: personalItem.id,
      });
      const badCrossProjectReplace = makeItem({
        scope: 'project',
        project_id: 'repo_alpha',
        title: 'Tentativa de substituir item de outro projeto',
        body_md: 'Nao deve cruzar fronteira de projeto.',
        replaces_id: otherProjectItem.id,
      });

      expect(opened.value.upsertIndexedItem(badPersonalReplace).ok).toBe(true);
      expect(opened.value.upsertIndexedItem(badCrossProjectReplace).ok).toBe(true);

      const res1 = opened.value.approveMemoryItem({
        id: badPersonalReplace.id,
        actorId: 'usr_reviewer',
        scopes: ['personal', 'project'],
      });
      expect(res1.ok).toBe(false);
      if (!res1.ok) {
        expect(res1.error.code).toBe('SCOPE_VIOLATION');
      }

      const res2 = opened.value.approveMemoryItem({
        id: badCrossProjectReplace.id,
        actorId: 'usr_reviewer',
        scopes: ['personal', 'project'],
      });
      expect(res2.ok).toBe(false);
      if (!res2.ok) {
        expect(res2.error.code).toBe('SCOPE_VIOLATION');
      }

      // Neither proposal nor targets were mutated
      const checkProposal1 = opened.value.getById(badPersonalReplace.id, {
        scopes: ['project'],
        includeInactive: true,
      });
      expect(checkProposal1.ok && checkProposal1.value?.lifecycle).toBe('proposed');

      const checkPersonal = opened.value.getById(personalItem.id, {
        scopes: ['personal'],
        includeInactive: true,
      });
      expect(checkPersonal.ok && checkPersonal.value?.lifecycle).toBe('active');
    } finally {
      opened.value.close();
    }
  });

  it('rejects proposed and contested items with reason, recording audit and keeping them unsearchable', async () => {
    const dir = await makeTempDir('mb-q-reject-');
    const opened = LocalStorage.open({
      vaultDir: path.join(dir, 'personal'),
      dbPath: path.join(dir, 'index.sqlite'),
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    try {
      const proposed = makeItem({
        title: 'Palpite incorreto de cache',
        body_md: 'Armazenar tokens sem criptografia em texto plano.',
      });
      const contestedItem = makeItem({
        lifecycle: 'contested',
        title: 'Proposta conflitante descartavel',
        body_md: 'Conflito antigo ja resolvido por outra ADR.',
      });
      expect(opened.value.upsertIndexedItem(proposed).ok).toBe(true);
      expect(opened.value.upsertIndexedItem(contestedItem).ok).toBe(true);

      const rejected1 = opened.value.rejectMemoryItem({
        id: proposed.id,
        actorId: 'usr_reviewer',
        scopes: ['project'],
        reason: 'Viola Invariante 9',
      });
      expect(rejected1.ok).toBe(true);
      if (rejected1.ok) {
        expect(rejected1.value.item.lifecycle).toBe('rejected');
        expect(rejected1.value.auditEvent.action).toBe('reject');
        expect(rejected1.value.auditEvent.reason).toBe('Viola Invariante 9');
      }

      const rejected2 = opened.value.rejectMemoryItem({
        id: contestedItem.id,
        actorId: 'usr_reviewer',
        scopes: ['project'],
        reason: 'Substituida manualmente',
      });
      expect(rejected2.ok).toBe(true);
      if (rejected2.ok) {
        expect(rejected2.value.item.lifecycle).toBe('rejected');
        expect(rejected2.value.auditEvent.previous_lifecycle).toBe('contested');
      }

      const searchRes = opened.value.search({
        query: 'criptografia OR conflitante',
        scopes: ['project'],
        projectId: 'repo_alpha',
      });
      expect(searchRes.ok).toBe(true);
      if (searchRes.ok) {
        expect(searchRes.value).toHaveLength(0);
      }
    } finally {
      opened.value.close();
    }
  });
});
