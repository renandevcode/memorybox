import { generateKeyPairSync } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  computeMemoryContentHash,
  createLeasePayload,
  generateUlid,
  signLease,
  type ContextBootstrapOutput,
  type MemoryItem,
  type MemoryProposeOutput,
  type MemorySearchOutput,
  type SyncPullResponse,
  type SyncPushEnvelope,
  type SyncRunOutput,
} from '@memorybox/core';
import {
  CorporateCache,
  InMemoryDekKeyStore,
  LeaseGuard,
  LocalStorage,
} from '@memorybox/storage-local';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SyncClient,
  ToolRouter,
  validateSyncHubUrl,
  type SessionRecord,
  type SyncFetchFn,
} from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function generateHubKeypair(): { privatePem: string; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    token_id: overrides.token_id ?? generateUlid(),
    client_kind: overrides.client_kind ?? 'claude-code',
    user_id: overrides.user_id ?? 'usr_alice',
    allowed_scopes: overrides.allowed_scopes ?? ['personal', 'project', 'org'],
    tenant_id: overrides.tenant_id !== undefined ? overrides.tenant_id : 'ten_acme',
    allowed_project_ids: overrides.allowed_project_ids ?? null,
    created_at: '2026-12-18T00:00:00.000Z',
    revoked_at: null,
  };
}

function makeItem(overrides: Partial<MemoryItem> = {}): MemoryItem {
  const title = overrides.title ?? 'Memory Item';
  const summary = overrides.summary ?? 'Compact summary';
  const body_md = overrides.body_md ?? '# Body\n\nDetails here.';
  const now = overrides.updated_at ?? '2026-12-18T10:00:00.000Z';
  const scope = overrides.scope ?? 'project';
  return {
    id: overrides.id ?? generateUlid(),
    tenant_id: scope === 'personal' ? null : (overrides.tenant_id ?? 'ten_acme'),
    project_id:
      overrides.project_id !== undefined
        ? overrides.project_id
        : scope === 'org'
          ? null
          : 'repo_acme',
    scope,
    epistemic_type: overrides.epistemic_type ?? 'decision',
    lifecycle: overrides.lifecycle ?? 'active',
    origin: overrides.origin ?? 'human',
    title,
    summary,
    body_md,
    valid_from: overrides.valid_from ?? now,
    valid_to: overrides.valid_to ?? null,
    replaces_id: overrides.replaces_id ?? null,
    related_paths: overrides.related_paths ?? [],
    commit_sha: overrides.commit_sha ?? null,
    provenance: overrides.provenance ?? {
      author_id: 'usr_alice',
      source_ref: 'sync:test',
    },
    version: overrides.version ?? 1,
    content_hash: computeMemoryContentHash({ title, summary, body_md }),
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

describe('LeaseGuard enforcement & personal vault isolation in ToolRouter', () => {
  it('blocks corporate reads with stale:true + stale_reason when lease expires/revokes/rolls back while personal vault stays 100% operational', async () => {
    const baseDir = await makeTempDir('mb-lease-isolation-');
    const repoDir = path.join(baseDir, 'repo');
    await fs.mkdir(repoDir, { recursive: true });

    const storageRes = LocalStorage.open({
      vaultDir: path.join(baseDir, 'personal'),
      dbPath: path.join(baseDir, 'index.sqlite'),
    });
    expect(storageRes.ok).toBe(true);
    if (!storageRes.ok) return;
    const storage = storageRes.value;

    try {
      const { privatePem, publicPem } = generateHubKeypair();
      const keyStore = new InMemoryDekKeyStore();
      const cache = new CorporateCache({
        cacheRootDir: path.join(baseDir, 'cache'),
        keyStore,
      });

      let currentNow = new Date('2026-12-18T12:00:00.000Z');
      const leaseGuard = new LeaseGuard({
        repository: storage,
        hubPublicKey: publicPem,
        now: () => currentNow,
      });
      const router = new ToolRouter({
        storage,
        socketPath: path.join(baseDir, 'run', 'daemon.sock'),
        startedAtMs: Date.now(),
        corporateCache: cache,
        leaseGuard,
        now: () => currentNow,
      });

      const session = makeSession({ tenant_id: 'ten_acme', user_id: 'usr_alice' });

      // Seed 1 personal item and 1 corporate item (active) matching the same search keyword "postgres"
      const personalItem = makeItem({
        scope: 'personal',
        tenant_id: null,
        project_id: null,
        title: 'Personal Postgres Tip',
        summary: 'Local postgres debugging shortcut',
        body_md: '# Personal\n\nUse psql -U postgres locally.',
        updated_at: '2026-12-18T11:00:00.000Z',
      });
      expect((await storage.savePersonalItem(personalItem)).ok).toBe(true);

      const corpItem = makeItem({
        scope: 'org',
        tenant_id: 'ten_acme',
        project_id: null,
        title: 'Corporate Postgres Policy',
        summary: 'Acme postgres RLS policy',
        body_md: '# Acme Policy\n\nNever bypass postgres RLS in production.',
        updated_at: '2026-12-18T11:30:00.000Z',
      });
      expect((await cache.writeItem('ten_acme', corpItem)).ok).toBe(true);
      expect(storage.upsertIndexedItem(corpItem, null).ok).toBe(true);

      // Install valid 7-day Ed25519 lease
      const signed = signLease(
        createLeasePayload({
          tenant_id: 'ten_acme',
          user_id: 'usr_alice',
          device_id: 'dev_01',
          acl_version: 1,
          issued_at: new Date('2026-12-18T10:00:00.000Z'),
        }),
        privatePem,
      );
      storage.upsertLeaseState({
        tenant_id: 'ten_acme',
        user_id: 'usr_alice',
        device_id: 'dev_01',
        acl_version: 1,
        sync_cursor: 5,
        lease_issued_at: signed.issued_at,
        lease_expires_at: signed.expires_at,
        last_seen_utc: signed.issued_at,
        lease_signature: signed.signature,
        revoked: 0,
      });

      // A) Active lease -> both personal and corporate items are served with stale: false
      const searchValid = await router.dispatch(session, 'memory_search', { query: 'postgres' });
      expect(searchValid.ok).toBe(true);
      if (searchValid.ok) {
        const out = searchValid.value as MemorySearchOutput;
        expect(out.stale).toBe(false);
        expect(out.cards.map((c) => c.id)).toContain(corpItem.id);
        expect(out.cards.map((c) => c.id)).toContain(personalItem.id);
      }

      const getCorpValid = await router.dispatch(session, 'memory_get', { id: corpItem.id });
      expect(getCorpValid.ok).toBe(true);

      // B) Advance clock past 7 days -> lease_expired!
      currentNow = new Date('2026-12-26T00:00:00.000Z');

      const searchExpired = await router.dispatch(session, 'memory_search', { query: 'postgres' });
      expect(searchExpired.ok).toBe(true);
      if (searchExpired.ok) {
        const out = searchExpired.value as MemorySearchOutput;
        expect(out.stale).toBe(true);
        expect(out.stale_reason).toBe('lease_expired');
        expect(out.stale_message).toContain('mb sync');
        // Corporate item MUST be absent; personal item MUST still be returned!
        expect(out.cards.map((c) => c.id)).not.toContain(corpItem.id);
        expect(out.cards.map((c) => c.id)).toContain(personalItem.id);
      }

      // Explicit personal search does NOT depend on corporate lease -> stale: false
      const personalOnlySearch = await router.dispatch(session, 'memory_search', {
        query: 'postgres',
        scope: 'personal',
      });
      expect(personalOnlySearch.ok).toBe(true);
      if (personalOnlySearch.ok) {
        const out = personalOnlySearch.value as MemorySearchOutput;
        expect(out.stale).toBe(false);
        expect(out.cards.map((c) => c.id)).toEqual([personalItem.id]);
      }

      // context_bootstrap blocks corporate items, sets stale:true + lease_expired, keeps personal items
      const bootstrapExpired = await router.dispatch(session, 'context_bootstrap', {
        repo_path: repoDir,
        agent: 'claude-code',
      });
      expect(bootstrapExpired.ok).toBe(true);
      if (bootstrapExpired.ok) {
        const out = bootstrapExpired.value as ContextBootstrapOutput;
        expect(out.stale).toBe(true);
        expect(out.stale_reason).toBe('lease_expired');
        expect(out.stale_message).toContain('mb sync');
        expect(out.delta_items.map((c) => c.id)).not.toContain(corpItem.id);
        expect(out.delta_items.map((c) => c.id)).toContain(personalItem.id);
        expect(out.contested_alerts.some((line) => line.includes('mb sync'))).toBe(true);
      }

      // memory_get on personal item still succeeds (stale: false); on corporate item fails with LEASE_BLOCKED!
      const getPersonalExpired = await router.dispatch(session, 'memory_get', {
        id: personalItem.id,
      });
      expect(getPersonalExpired.ok).toBe(true);

      const getCorpExpired = await router.dispatch(session, 'memory_get', { id: corpItem.id });
      expect(getCorpExpired.ok).toBe(false);
      if (!getCorpExpired.ok) {
        expect(getCorpExpired.error.code).toBe('LEASE_BLOCKED');
        expect(getCorpExpired.error.details?.['stale']).toBe(true);
        expect(getCorpExpired.error.details?.['stale_reason']).toBe('lease_expired');
      }

      // C) Clock rollback -> clock_rollback!
      currentNow = new Date('2026-12-18T11:50:00.000Z'); // 10 min behind last_seen_utc (12:00Z)
      const searchRollback = await router.dispatch(session, 'memory_search', { query: 'postgres' });
      expect(searchRollback.ok).toBe(true);
      if (searchRollback.ok) {
        const out = searchRollback.value as MemorySearchOutput;
        expect(out.stale).toBe(true);
        expect(out.stale_reason).toBe('clock_rollback');
        expect(out.cards.map((c) => c.id)).toEqual([personalItem.id]);
      }

      // D) Revoked -> lease_revoked!
      currentNow = new Date('2026-12-18T13:00:00.000Z');
      storage.markLeaseRevoked('ten_acme');
      const searchRevoked = await router.dispatch(session, 'memory_search', { query: 'postgres' });
      expect(searchRevoked.ok).toBe(true);
      if (searchRevoked.ok) {
        const out = searchRevoked.value as MemorySearchOutput;
        expect(out.stale).toBe(true);
        expect(out.stale_reason).toBe('lease_revoked');
        expect(out.cards.map((c) => c.id)).toEqual([personalItem.id]);
      }
    } finally {
      storage.close();
    }
  });
});

describe('SyncClient (push + pull + 403 revocation crypto-shredding)', () => {
  it('validates Sync Hub URLs (requires https:// except loopback http://)', () => {
    expect(validateSyncHubUrl('https://hub.acme.example').ok).toBe(true);
    expect(validateSyncHubUrl('http://127.0.0.1:4100/').ok).toBe(true);
    expect(validateSyncHubUrl('http://localhost:4100').ok).toBe(true);
    expect(validateSyncHubUrl('http://hub.acme.example').ok).toBe(false);
    expect(validateSyncHubUrl('https://user:pass@hub.acme.example').ok).toBe(false);
  });

  it('drains sync_outbox (ACCEPTED, ALREADY_PROCESSED, CONFLICT_CONTESTED), pulls events into AES-256-GCM cache, and renews Ed25519 lease', async () => {
    const baseDir = await makeTempDir('mb-sync-flow-');
    const storageRes = LocalStorage.open({
      vaultDir: path.join(baseDir, 'personal'),
      dbPath: path.join(baseDir, 'index.sqlite'),
    });
    expect(storageRes.ok).toBe(true);
    if (!storageRes.ok) return;
    const storage = storageRes.value;

    try {
      const { privatePem, publicPem } = generateHubKeypair();
      const keyStore = new InMemoryDekKeyStore();
      const cache = new CorporateCache({
        cacheRootDir: path.join(baseDir, 'cache'),
        keyStore,
      });

      const now = new Date('2026-12-18T14:00:00.000Z');
      const pulledEntityId = generateUlid();
      const conflictEntityId = generateUlid();

      // Seed local item that will suffer 409 CONFLICT_CONTESTED during push
      const conflictItem = makeItem({
        id: conflictEntityId,
        scope: 'org',
        tenant_id: 'ten_acme',
        project_id: null,
        title: 'Contested Architecture Rule',
      });
      await cache.writeItem('ten_acme', conflictItem);
      storage.upsertIndexedItem(conflictItem, null);

      const pushedEnvelopes: SyncPushEnvelope[] = [];
      const mockFetch: SyncFetchFn = async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/v1/sync/push')) {
          const envelope = JSON.parse(String(init?.body)) as SyncPushEnvelope;
          pushedEnvelopes.push(envelope);

          if (envelope.entity_id === conflictEntityId) {
            return new Response(
              JSON.stringify({
                status: 'CONFLICT_CONTESTED',
                code: 'CONFLICT_CONTESTED',
                operation_id: envelope.operation_id,
                entity_id: envelope.entity_id,
                server_seq: 11,
                expected_version: envelope.expected_version,
                current_version: 2,
                lifecycle: 'contested',
                message: 'Version conflict detected; entity marked as contested.',
              }),
              { status: 409, headers: { 'content-type': 'application/json' } },
            );
          }

          return new Response(
            JSON.stringify({
              status: 'ACCEPTED',
              operation_id: envelope.operation_id,
              entity_id: envelope.entity_id,
              server_seq: 10,
              resulting_version: 1,
              lifecycle: 'proposed',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }

        if (url.includes('/v1/sync/pull')) {
          const lease = signLease(
            createLeasePayload({
              tenant_id: 'ten_acme',
              user_id: 'usr_alice',
              device_id: 'dev_01',
              acl_version: 4,
              issued_at: now,
            }),
            privatePem,
          );
          const pullResponse: SyncPullResponse = {
            events: [
              {
                server_seq: 12,
                operation_id: generateUlid(),
                tenant_id: 'ten_acme',
                project_id: null,
                entity_id: pulledEntityId,
                actor_id: 'usr_bob',
                device_id: 'dev_bob',
                operation_type: 'PROPOSE_ITEM',
                expected_version: 0,
                resulting_version: 1,
                payload: {
                  scope: 'org',
                  project_id: null,
                  epistemic_type: 'gotcha',
                  lifecycle: 'active',
                  origin: 'human',
                  title: 'Pulled Org Gotcha',
                  summary: 'Watch out for WAL checkpoint lock',
                  body_md: '# Gotcha\n\nAlways serialize SQLite writers via Daemon.',
                  valid_from: now.toISOString(),
                  valid_to: null,
                  related_paths: ['packages/daemon/src/daemon.ts'],
                  commit_sha: null,
                  source_ref: 'sync:hub',
                },
                provenance: {
                  author_id: 'usr_bob',
                  source_ref: 'sync:hub',
                },
                created_at: now.toISOString(),
              },
            ],
            next_cursor: 12,
            has_more: false,
            acl_version: 4,
            lease,
          };
          return new Response(JSON.stringify(pullResponse), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }

        return new Response('not found', { status: 404 });
      };

      const syncClient = new SyncClient({
        storage,
        corporateCache: cache,
        hubUrl: 'https://hub.acme.example',
        hubPublicKey: publicPem,
        fetchFn: mockFetch,
        now: () => now,
      });

      const router = new ToolRouter({
        storage,
        socketPath: path.join(baseDir, 'run', 'daemon.sock'),
        startedAtMs: Date.now(),
        corporateCache: cache,
        leaseGuard: new LeaseGuard({
          repository: storage,
          hubPublicKey: publicPem,
          now: () => now,
        }),
        syncClient,
        now: () => now,
      });

      // Propose a corporate item via ToolRouter -> should enqueue PROPOSE_ITEM in sync_outbox
      const agentSession = makeSession({ client_kind: 'claude-code', tenant_id: 'ten_acme' });
      const proposed = await router.dispatch(agentSession, 'memory_propose', {
        scope: 'org',
        epistemic_type: 'decision',
        title: 'Use Ed25519 Leases',
        body_md: '# Decision\n\nAll corporate leases are signed with Ed25519.',
      });
      expect(proposed.ok).toBe(true);
      const proposedId = proposed.ok ? (proposed.value as MemoryProposeOutput).id : '';

      // Enqueue a conflicting supersede op for conflictEntityId
      storage.enqueueOutboxOperation({
        tenant_id: 'ten_acme',
        entity_id: conflictEntityId,
        expected_version: 1,
        operation_type: 'SUPERSEDE_ITEM',
        payload: {
          replacement_id: generateUlid(),
          scope: 'org',
          project_id: null,
          epistemic_type: 'decision',
          origin: 'agent',
          title: 'Competing Edit',
          summary: 'Competing edit summary',
          body_md: '# Competing\n\nDetails.',
          valid_to: null,
          related_paths: [],
          commit_sha: null,
          source_ref: 'mcp:claude-code',
          session_id: null,
        },
        now: '2026-12-18T14:00:01.000Z',
      });

      // Run CLI-only sync_run
      const cliSession = makeSession({ client_kind: 'cli', tenant_id: 'ten_acme' });
      const syncRes = await router.dispatch(cliSession, 'sync_run', {
        hub_token: 'fake-hub-jwt',
        device_id: 'dev_01',
      });
      expect(syncRes.ok).toBe(true);
      if (!syncRes.ok) return;

      const report = syncRes.value as SyncRunOutput;
      expect(report.status).toBe('synced');
      expect(report.pushed_accepted).toBe(1);
      expect(report.pushed_conflicts).toBe(1);
      expect(report.pulled_events).toBe(1);
      expect(report.next_cursor).toBe(12);
      expect(report.acl_version).toBe(4);
      expect(report.purged).toBe(false);
      expect(pushedEnvelopes.some((e) => e.entity_id === proposedId)).toBe(true);

      // Verify outbox statuses
      const outbox = storage.listOutboxOperations('ten_acme');
      expect(outbox.ok).toBe(true);
      if (outbox.ok) {
        expect(outbox.value.find((o) => o.entity_id === proposedId)?.status).toBe('acked');
        expect(outbox.value.find((o) => o.entity_id === conflictEntityId)?.status).toBe(
          'failed_conflict',
        );
      }

      // Verify contested item marked in SQLite
      const contestedLocal = storage.getById(conflictEntityId, {
        scopes: ['org'],
        tenantId: 'ten_acme',
        includeInactive: true,
      });
      expect(contestedLocal.ok && contestedLocal.value?.lifecycle).toBe('contested');

      // Verify pulled item is stored encrypted in ~/.memorybox/cache/ten_acme/ AND readable via memory_get!
      const encryptedBack = await cache.readItem('ten_acme', pulledEntityId);
      expect(encryptedBack.ok && encryptedBack.value?.title).toBe('Pulled Org Gotcha');

      const getPulled = await router.dispatch(agentSession, 'memory_get', { id: pulledEntityId });
      expect(getPulled.ok).toBe(true);
    } finally {
      storage.close();
    }
  });

  it('immediately purges DEK and corporate cache on 403 LEASE_REVOKED (pull) and 403 UNAUTHORIZED_REVOKED (push), preserving personal vault', async () => {
    for (const scenario of ['pull_lease_revoked', 'push_unauthorized_revoked'] as const) {
      const baseDir = await makeTempDir(`mb-sync-revoke-${scenario}-`);
      const storageRes = LocalStorage.open({
        vaultDir: path.join(baseDir, 'personal'),
        dbPath: path.join(baseDir, 'index.sqlite'),
      });
      expect(storageRes.ok).toBe(true);
      if (!storageRes.ok) return;
      const storage = storageRes.value;

      try {
        const { publicPem } = generateHubKeypair();
        const keyStore = new InMemoryDekKeyStore();
        const cache = new CorporateCache({
          cacheRootDir: path.join(baseDir, 'cache'),
          keyStore,
        });

        // Seed personal item + corporate item + DEK
        const personalItem = makeItem({
          scope: 'personal',
          tenant_id: null,
          title: 'Untouchable Personal Note',
        });
        expect((await storage.savePersonalItem(personalItem)).ok).toBe(true);

        const corpItem = makeItem({
          scope: 'org',
          tenant_id: 'ten_acme',
          project_id: null,
          title: 'Sensitive Corp Secret',
        });
        expect((await cache.writeItem('ten_acme', corpItem)).ok).toBe(true);
        expect(storage.upsertIndexedItem(corpItem, null).ok).toBe(true);
        expect(keyStore.hasDek('ten_acme')).toBe(true);

        if (scenario === 'push_unauthorized_revoked') {
          storage.enqueueOutboxOperation({
            tenant_id: 'ten_acme',
            entity_id: generateUlid(),
            expected_version: 0,
            operation_type: 'PROPOSE_ITEM',
            payload: {
              scope: 'org',
              project_id: null,
              epistemic_type: 'observation',
              origin: 'agent',
              title: 'Write after revoke',
              summary: 'Write after revoke',
              body_md: 'Should trigger purge',
              valid_to: null,
              related_paths: [],
              commit_sha: null,
              source_ref: 'mcp:claude-code',
              session_id: null,
            },
          });
        }

        const mockFetch: SyncFetchFn = async (input) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (scenario === 'push_unauthorized_revoked' && url.endsWith('/v1/sync/push')) {
            return new Response(
              JSON.stringify({
                status: 'UNAUTHORIZED_REVOKED',
                code: 'UNAUTHORIZED_REVOKED',
                message: 'Membership revoked.',
              }),
              { status: 403, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(
            JSON.stringify({
              code: 'LEASE_REVOKED',
              message: 'Lease revoked by organization admin.',
            }),
            { status: 403, headers: { 'content-type': 'application/json' } },
          );
        };

        const syncClient = new SyncClient({
          storage,
          corporateCache: cache,
          hubUrl: 'https://hub.acme.example',
          hubPublicKey: publicPem,
          fetchFn: mockFetch,
        });

        const res = await syncClient.sync({
          tenantId: 'ten_acme',
          userId: 'usr_alice',
          deviceId: 'dev_01',
          authToken: 'hub-jwt-token',
        });

        expect(res.ok).toBe(true);
        if (!res.ok) return;

        expect(res.value.status).toBe('revoked');
        expect(res.value.purged).toBe(true);
        expect(res.value.revoked_code).toBe(
          scenario === 'push_unauthorized_revoked' ? 'UNAUTHORIZED_REVOKED' : 'LEASE_REVOKED',
        );

        // DEK purged, cache directory removed, SQLite corporate rows removed, lease marked revoked=1
        expect(keyStore.hasDek('ten_acme')).toBe(false);
        await expect(fs.stat(path.join(baseDir, 'cache', 'ten_acme'))).rejects.toThrow();
        const corpAfter = storage.getById(corpItem.id, {
          scopes: ['org'],
          tenantId: 'ten_acme',
          includeInactive: true,
        });
        expect(corpAfter).toEqual({ ok: true, value: null });
        const leaseAfter = storage.getLeaseState('ten_acme');
        expect(leaseAfter.ok && leaseAfter.value?.revoked).toBe(1);

        // Personal vault 100% intact!
        const personalAfter = storage.getById(personalItem.id, { scopes: ['personal'] });
        expect(personalAfter.ok && personalAfter.value?.title).toBe('Untouchable Personal Note');
        const vaultFiles = await storage.vault.listMarkdownFiles();
        expect(vaultFiles.ok && vaultFiles.value.length).toBe(1);
      } finally {
        storage.close();
      }
    }
  });

  it('applies pulled governance events (APPROVE_ITEM + superseded_item, RESOLVE_CONTESTED, REJECT_ITEM) into AES-256-GCM cache and SQLite projection', async () => {
    const baseDir = await makeTempDir('mb-sync-gov-');
    const repoDir = await makeTempDir('mb-sync-gov-repo-');
    const storageRes = LocalStorage.open({
      vaultDir: path.join(baseDir, 'personal'),
      dbPath: path.join(baseDir, 'index.sqlite'),
    });
    expect(storageRes.ok).toBe(true);
    if (!storageRes.ok) return;
    const storage = storageRes.value;

    try {
      const { privatePem, publicPem } = generateHubKeypair();
      const keyStore = new InMemoryDekKeyStore();
      const cache = new CorporateCache({
        cacheRootDir: path.join(baseDir, 'cache'),
        keyStore,
      });

      const now = new Date('2026-12-18T15:00:00.000Z');
      const originalActive = makeItem({
        scope: 'org',
        tenant_id: 'ten_acme',
        project_id: null,
        lifecycle: 'active',
        title: 'Legacy caching guideline v1',
        summary: 'Use in-memory LRU cache',
        body_md: 'Original caching guideline body.',
        version: 2,
      });
      const replacementProposed = makeItem({
        scope: 'org',
        tenant_id: 'ten_acme',
        project_id: null,
        lifecycle: 'proposed',
        replaces_id: originalActive.id,
        title: 'Modern caching guideline v2',
        summary: 'Use AES-256-GCM corporate cache',
        body_md: 'Updated caching guideline body.',
        version: 1,
      });
      const contestedItem = makeItem({
        scope: 'org',
        tenant_id: 'ten_acme',
        project_id: null,
        lifecycle: 'contested',
        title: 'Contested retry policy draft',
        summary: 'Draft before merge',
        body_md: 'Old contested body.',
        version: 2,
      });
      const rejectedItem = makeItem({
        scope: 'org',
        tenant_id: 'ten_acme',
        project_id: null,
        lifecycle: 'active',
        title: 'Unsafe bypass rule',
        summary: 'Previously active item to be rejected',
        body_md: 'Should be rejected and flagged in bootstrap delta.',
        version: 1,
      });

      for (const itm of [originalActive, replacementProposed, contestedItem, rejectedItem]) {
        expect((await cache.writeItem('ten_acme', itm)).ok).toBe(true);
        expect(storage.upsertIndexedItem(itm, null).ok).toBe(true);
      }

      // Seed an initial valid lease + bootstrap receipt so delta alerts detect [SUPERSEDED] & [REJECTED]
      const initialLease = signLease(
        createLeasePayload({
          tenant_id: 'ten_acme',
          user_id: 'usr_alice',
          device_id: 'dev_01',
          acl_version: 1,
          issued_at: new Date('2026-12-18T14:00:00.000Z'),
        }),
        privatePem,
      );
      storage.upsertLeaseState({
        tenant_id: 'ten_acme',
        user_id: 'usr_alice',
        device_id: 'dev_01',
        acl_version: 1,
        sync_cursor: 20,
        lease_issued_at: initialLease.issued_at,
        lease_expires_at: initialLease.expires_at,
        last_seen_utc: initialLease.issued_at,
        lease_signature: initialLease.signature,
        revoked: 0,
      });

      const router = new ToolRouter({
        storage,
        socketPath: path.join(baseDir, 'run', 'daemon.sock'),
        startedAtMs: Date.now(),
        corporateCache: cache,
        leaseGuard: new LeaseGuard({
          repository: storage,
          hubPublicKey: publicPem,
          now: () => now,
        }),
        now: () => now,
      });
      const agentSession = makeSession({ client_kind: 'claude-code', tenant_id: 'ten_acme' });
      const initialBoot = await router.dispatch(agentSession, 'context_bootstrap', {
        repo_path: repoDir,
        agent: 'claude-code',
      });
      expect(initialBoot.ok).toBe(true);
      const initialReceiptId = initialBoot.ok
        ? (initialBoot.value as ContextBootstrapOutput).receipt_id
        : '';

      const mockFetch: SyncFetchFn = async () => {
        const renewedLease = signLease(
          createLeasePayload({
            tenant_id: 'ten_acme',
            user_id: 'usr_alice',
            device_id: 'dev_01',
            acl_version: 2,
            issued_at: now,
          }),
          privatePem,
        );
        const pullResponse: SyncPullResponse = {
          events: [
            {
              server_seq: 21,
              operation_id: generateUlid(),
              tenant_id: 'ten_acme',
              project_id: null,
              entity_id: replacementProposed.id,
              actor_id: 'usr_admin',
              device_id: 'dev_admin',
              operation_type: 'APPROVE_ITEM',
              expected_version: 1,
              resulting_version: 2,
              payload: {
                scope: 'org',
                project_id: null,
                epistemic_type: 'decision',
                lifecycle: 'active',
                origin: 'agent',
                title: replacementProposed.title,
                summary: replacementProposed.summary,
                body_md: replacementProposed.body_md,
                valid_from: replacementProposed.valid_from,
                valid_to: null,
                replaces_id: originalActive.id,
                related_paths: [],
                commit_sha: null,
                content_hash: replacementProposed.content_hash,
                approved_by: 'usr_admin',
                approved_at: now.toISOString(),
                superseded_item: {
                  id: originalActive.id,
                  version: 3,
                  lifecycle: 'superseded',
                  valid_to: now.toISOString(),
                },
              },
              provenance: { author_id: 'usr_admin', role: 'admin', action: 'APPROVE_ITEM' },
              created_at: now.toISOString(),
            },
            {
              server_seq: 22,
              operation_id: generateUlid(),
              tenant_id: 'ten_acme',
              project_id: null,
              entity_id: contestedItem.id,
              actor_id: 'usr_admin',
              device_id: 'dev_admin',
              operation_type: 'RESOLVE_CONTESTED',
              expected_version: 2,
              resulting_version: 3,
              payload: {
                scope: 'org',
                project_id: null,
                epistemic_type: 'decision',
                lifecycle: 'active',
                origin: 'agent',
                title: 'Reconciled retry policy final',
                summary: 'Exponential backoff with jitter',
                body_md: 'Use 100ms base backoff capped at 5s.',
                valid_from: contestedItem.valid_from,
                valid_to: null,
                replaces_id: null,
                related_paths: ['packages/daemon/src/sync/sync-client.ts'],
                commit_sha: null,
                resolution_strategy: 'replace_content',
                superseded_item: null,
              },
              provenance: { author_id: 'usr_admin', role: 'admin', action: 'RESOLVE_CONTESTED' },
              created_at: now.toISOString(),
            },
            {
              server_seq: 23,
              operation_id: generateUlid(),
              tenant_id: 'ten_acme',
              project_id: null,
              entity_id: rejectedItem.id,
              actor_id: 'usr_admin',
              device_id: 'dev_admin',
              operation_type: 'REJECT_ITEM',
              expected_version: 1,
              resulting_version: 2,
              payload: {
                scope: 'org',
                project_id: null,
                epistemic_type: 'decision',
                lifecycle: 'rejected',
                origin: 'agent',
                title: rejectedItem.title,
                summary: rejectedItem.summary,
                body_md: rejectedItem.body_md,
                valid_from: rejectedItem.valid_from,
                valid_to: null,
                replaces_id: null,
                related_paths: [],
                commit_sha: null,
                reason: 'Violates security policy',
              },
              provenance: { author_id: 'usr_admin', role: 'admin', action: 'REJECT_ITEM' },
              created_at: now.toISOString(),
            },
          ],
          next_cursor: 23,
          has_more: false,
          acl_version: 2,
          lease: renewedLease,
        };
        return new Response(JSON.stringify(pullResponse), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };

      const syncClient = new SyncClient({
        storage,
        corporateCache: cache,
        hubUrl: 'https://hub.acme.example',
        hubPublicKey: publicPem,
        fetchFn: mockFetch,
        now: () => now,
      });

      const syncRes = await syncClient.sync({
        tenantId: 'ten_acme',
        userId: 'usr_alice',
        deviceId: 'dev_01',
        authToken: 'hub-jwt-token',
      });
      expect(syncRes.ok).toBe(true);
      if (!syncRes.ok) return;
      expect(syncRes.value.pulled_events).toBe(3);

      // 1. Replacement promoted to active, original marked superseded in both encrypted cache & SQLite
      const cachedReplacement = await cache.readItem('ten_acme', replacementProposed.id);
      expect(cachedReplacement.ok && cachedReplacement.value?.lifecycle).toBe('active');
      const cachedOriginal = await cache.readItem('ten_acme', originalActive.id);
      expect(cachedOriginal.ok && cachedOriginal.value?.lifecycle).toBe('superseded');
      expect(cachedOriginal.ok && cachedOriginal.value?.valid_to).toBe(now.toISOString());

      // 2. Contested item resolved to active with updated reconciled content
      const cachedResolved = await cache.readItem('ten_acme', contestedItem.id);
      expect(cachedResolved.ok && cachedResolved.value).toMatchObject({
        lifecycle: 'active',
        title: 'Reconciled retry policy final',
        summary: 'Exponential backoff with jitter',
        body_md: 'Use 100ms base backoff capped at 5s.',
        version: 3,
      });

      // 3. Rejected item marked rejected in encrypted cache & SQLite
      const cachedRejected = await cache.readItem('ten_acme', rejectedItem.id);
      expect(cachedRejected.ok && cachedRejected.value?.lifecycle).toBe('rejected');

      // 4. memory_search finds only active items (replacement + reconciled), never superseded or rejected
      const searchGuideline = await router.dispatch(agentSession, 'memory_search', {
        query: 'guideline',
        scope: 'org',
      });
      expect(searchGuideline.ok).toBe(true);
      if (searchGuideline.ok) {
        const ids = (searchGuideline.value as MemorySearchOutput).cards.map((c) => c.id);
        expect(ids).toEqual([replacementProposed.id]);
      }

      const searchBackoff = await router.dispatch(agentSession, 'memory_search', {
        query: 'backoff',
        scope: 'org',
      });
      expect(searchBackoff.ok).toBe(true);
      if (searchBackoff.ok) {
        const ids = (searchBackoff.value as MemorySearchOutput).cards.map((c) => c.id);
        expect(ids).toEqual([contestedItem.id]);
      }

      const searchBypass = await router.dispatch(agentSession, 'memory_search', {
        query: 'bypass',
        scope: 'org',
      });
      expect(searchBypass.ok).toBe(true);
      if (searchBypass.ok) {
        const ids = (searchBypass.value as MemorySearchOutput).cards.map((c) => c.id);
        expect(ids).toEqual([]);
      }

      // 5. Delta context_bootstrap emits [SUPERSEDED] and [REJECTED] alerts for previously injected items!
      const deltaBoot = await router.dispatch(agentSession, 'context_bootstrap', {
        repo_path: repoDir,
        agent: 'claude-code',
        since_receipt_id: initialReceiptId,
      });
      expect(deltaBoot.ok).toBe(true);
      if (deltaBoot.ok) {
        const alerts = (deltaBoot.value as ContextBootstrapOutput).contested_alerts;
        expect(alerts.some((a) => a.startsWith(`[SUPERSEDED] ${originalActive.id}`))).toBe(true);
        expect(alerts.some((a) => a.startsWith(`[REJECTED] ${rejectedItem.id}`))).toBe(true);
      }
    } finally {
      storage.close();
    }
  });
});
