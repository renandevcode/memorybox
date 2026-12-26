import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { computeMemoryContentHash, generateUlid, type MemoryItem } from '@memorybox/core';
import { LocalStorage } from '@memorybox/storage-local';
import { afterEach, describe, expect, it } from 'vitest';
import { FileTokenStore, type SessionRecord } from '../src/auth/token-store.js';
import { ToolRouter } from '../src/tool-router.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeSession(
  clientKind: SessionRecord['client_kind'],
  overrides?: Partial<SessionRecord>,
): SessionRecord {
  return {
    token_id: generateUlid(),
    client_kind: clientKind,
    user_id: clientKind === 'telegram_hitl' ? 'telegram-hitl-bridge' : 'renan',
    allowed_scopes: ['personal', 'project', 'org'],
    ...(clientKind === 'orchestrator'
      ? { capabilities: ['context:compile', 'events:append'] }
      : {}),
    tenant_id: null,
    allowed_project_ids: null,
    created_at: '2026-12-26T12:00:00.000Z',
    revoked_at: null,
    ...overrides,
  };
}

function makeQuarantinedItem(overrides: Partial<MemoryItem>): MemoryItem {
  const title = overrides.title ?? 'Politica de quarentena';
  const summary = overrides.summary ?? 'Usar delimitador pipe em exportacoes CSV.';
  const bodyMd = overrides.body_md ?? 'Regra proposta por agente aguardando revisao humana.';
  return {
    id: generateUlid(),
    tenant_id: null,
    project_id: 'repo_demo',
    scope: 'project',
    epistemic_type: 'decision',
    lifecycle: 'proposed',
    origin: 'agent',
    title,
    summary,
    body_md: bodyMd,
    valid_from: '2026-12-26T10:00:00.000Z',
    valid_to: null,
    replaces_id: null,
    authority: 'decision',
    related_paths: ['src/exporter.ts'],
    commit_sha: null,
    provenance: { author_id: 'claude-code', source_ref: 'mcp:propose' },
    version: 1,
    content_hash: computeMemoryContentHash({ title, summary, body_md: bodyMd }),
    updated_at: '2026-12-26T10:00:00.000Z',
    ...overrides,
  };
}

describe('v2.2.9 telegram_hitl quarantine review authority (SEC-002 / SEC-003)', () => {
  it('blocks claude-code, codex, antigravity, and orchestrator from review_list, review_approve, and review_reject', async () => {
    const baseDir = createTempDir('mb-tg-hitl-block-');
    const storageRes = LocalStorage.open({
      vaultDir: path.join(baseDir, 'vault'),
      dbPath: path.join(baseDir, 'index.sqlite'),
    });
    expect(storageRes.ok).toBe(true);
    if (!storageRes.ok) return;

    try {
      const item = makeQuarantinedItem({});
      expect(storageRes.value.upsertIndexedItem(item).ok).toBe(true);

      const router = new ToolRouter({
        storage: storageRes.value,
        socketPath: path.join(baseDir, 'daemon.sock'),
        startedAtMs: Date.now(),
      });

      const blockedKinds: ReadonlyArray<SessionRecord['client_kind']> = [
        'claude-code',
        'codex',
        'antigravity',
        'orchestrator',
      ];

      for (const kind of blockedKinds) {
        const session = makeSession(kind);
        const listRes = await router.dispatch(session, 'review_list', {});
        expect(listRes.ok).toBe(false);
        if (!listRes.ok) expect(listRes.error.code).toBe('FORBIDDEN');

        const approveRes = await router.dispatch(session, 'review_approve', {
          id: item.id,
          approved_by: 'telegram:12345',
          human_message_id: 'tg_99',
        });
        expect(approveRes.ok).toBe(false);
        if (!approveRes.ok) expect(approveRes.error.code).toBe('FORBIDDEN');

        const rejectRes = await router.dispatch(session, 'review_reject', {
          id: item.id,
          approved_by: 'telegram:12345',
          human_message_id: 'tg_99',
          reason: 'forged reject',
        });
        expect(rejectRes.ok).toBe(false);
        if (!rejectRes.ok) expect(rejectRes.error.code).toBe('FORBIDDEN');
      }

      // Item remained untouched in proposed lifecycle
      const stored = storageRes.value.getById(item.id, {
        scopes: ['project'],
        tenantId: null,
        includeInactive: true,
      });
      expect(stored.ok).toBe(true);
      if (stored.ok) {
        expect(stored.value?.lifecycle).toBe('proposed');
      }
    } finally {
      storageRes.value.close();
    }
  });

  it('confines telegram_hitl tokens strictly to review endpoints, enforces provenance fields, and records explicit audit metadata', async () => {
    const baseDir = createTempDir('mb-tg-hitl-allow-');
    const storageRes = LocalStorage.open({
      vaultDir: path.join(baseDir, 'vault'),
      dbPath: path.join(baseDir, 'index.sqlite'),
    });
    expect(storageRes.ok).toBe(true);
    if (!storageRes.ok) return;

    try {
      const tokenStore = new FileTokenStore(path.join(baseDir, 'tokens.json'));
      const issued = await tokenStore.issueToken({
        client_kind: 'telegram_hitl',
        user_id: 'renan',
        allowed_scopes: ['project', 'org'],
      });
      expect(issued.ok).toBe(true);
      if (!issued.ok) return;

      const verified = await tokenStore.verifyToken(issued.value.rawToken);
      expect(verified.ok).toBe(true);
      if (!verified.ok || verified.value === null) return;
      const tgSession = verified.value;
      expect(tgSession.client_kind).toBe('telegram_hitl');

      const proposedItem = makeQuarantinedItem({
        title: 'Decisao proposta via agente',
        lifecycle: 'proposed',
      });
      const contestedItem = makeQuarantinedItem({
        title: 'Decisao em conflito',
        lifecycle: 'contested',
      });
      const rejectTarget = makeQuarantinedItem({
        title: 'Decisao rejeitada via Telegram',
        lifecycle: 'proposed',
      });
      expect(storageRes.value.upsertIndexedItem(proposedItem).ok).toBe(true);
      expect(storageRes.value.upsertIndexedItem(contestedItem).ok).toBe(true);
      expect(storageRes.value.upsertIndexedItem(rejectTarget).ok).toBe(true);

      const router = new ToolRouter({
        storage: storageRes.value,
        tokenStore,
        socketPath: path.join(baseDir, 'daemon.sock'),
        startedAtMs: Date.now(),
      });

      // 1. telegram_hitl is FORBIDDEN on non-review endpoints
      for (const forbiddenMethod of [
        'memory_search',
        'memory_propose',
        'context.compile',
        'events.append',
        'notes.capture',
      ] as const) {
        const res = await router.dispatch(tgSession, forbiddenMethod, {});
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.error.code).toBe('FORBIDDEN');
      }

      // 2. review_list returns both proposed and contested items
      const listed = await router.dispatch(tgSession, 'review_list', { status: 'all' });
      expect(listed.ok).toBe(true);
      if (listed.ok) {
        const out = listed.value as { items: Array<{ id: string }> };
        const ids = out.items.map((i) => i.id);
        expect(ids).toContain(proposedItem.id);
        expect(ids).toContain(contestedItem.id);
        expect(ids).toContain(rejectTarget.id);
      }

      // 3. Fail-closed if approved_by or human_message_id is missing/forged
      const missingProv = await router.dispatch(tgSession, 'review_approve', {
        id: proposedItem.id,
      });
      expect(missingProv.ok).toBe(false);
      if (!missingProv.ok) expect(missingProv.error.code).toBe('INVALID_REQUEST');

      const badActor = await router.dispatch(tgSession, 'review_approve', {
        id: proposedItem.id,
        approved_by: 'agent:claude',
        human_message_id: '42',
      });
      expect(badActor.ok).toBe(false);
      if (!badActor.ok) expect(badActor.error.code).toBe('INVALID_REQUEST');

      // 4. Approve proposed item with valid Telegram provenance
      const approved = await router.dispatch(tgSession, 'review_approve', {
        id: proposedItem.id,
        approved_by: 'telegram:777888',
        human_message_id: '1001',
        reason: 'Approved by owner on Telegram',
      });
      expect(approved.ok).toBe(true);
      if (approved.ok) {
        const out = approved.value as {
          outcome: string;
          item: MemoryItem;
          audit_event: {
            channel?: string;
            approved_by?: string | null;
            human_message_id?: string | null;
            actor_id: string;
            actor_kind: string;
          };
        };
        expect(out.outcome).toBe('approved');
        expect(out.item.lifecycle).toBe('active');
        expect(out.audit_event.channel).toBe('telegram_hitl');
        expect(out.audit_event.approved_by).toBe('telegram:777888');
        expect(out.audit_event.human_message_id).toBe('1001');
        expect(out.audit_event.actor_id).toBe('telegram:777888');
        expect(out.audit_event.actor_kind).toBe('human');
      }

      // 5. Approve contested item with resolve_conflict=true
      const resolvedContested = await router.dispatch(tgSession, 'review_approve', {
        id: contestedItem.id,
        approved_by: 'telegram:777888',
        human_message_id: '1002',
        resolve_conflict: true,
      });
      expect(resolvedContested.ok).toBe(true);
      if (resolvedContested.ok) {
        const out = resolvedContested.value as {
          item: MemoryItem;
          audit_event: { action: string; channel?: string; human_message_id?: string | null };
        };
        expect(out.item.lifecycle).toBe('active');
        expect(out.audit_event.action).toBe('resolve_contested');
        expect(out.audit_event.channel).toBe('telegram_hitl');
        expect(out.audit_event.human_message_id).toBe('1002');
      }

      // 6. Reject item with explicit provenance
      const rejected = await router.dispatch(tgSession, 'review_reject', {
        id: rejectTarget.id,
        approved_by: 'telegram:777888',
        human_message_id: '1003',
        reason: 'Not applicable',
      });
      expect(rejected.ok).toBe(true);
      if (rejected.ok) {
        const out = rejected.value as {
          item: MemoryItem;
          audit_event: {
            action: string;
            channel?: string;
            approved_by?: string | null;
            human_message_id?: string | null;
          };
        };
        expect(out.item.lifecycle).toBe('rejected');
        expect(out.audit_event.action).toBe('reject');
        expect(out.audit_event.channel).toBe('telegram_hitl');
        expect(out.audit_event.approved_by).toBe('telegram:777888');
        expect(out.audit_event.human_message_id).toBe('1003');
      }

      // 7. Persisted audit log preserves telegram_hitl provenance
      const auditRows = storageRes.value.listReviewAuditEvents(proposedItem.id);
      expect(auditRows.ok).toBe(true);
      if (auditRows.ok) {
        expect(auditRows.value[0]?.channel).toBe('telegram_hitl');
        expect(auditRows.value[0]?.approved_by).toBe('telegram:777888');
        expect(auditRows.value[0]?.human_message_id).toBe('1001');
      }
    } finally {
      storageRes.value.close();
    }
  });
});
