import { generateKeyPairSync } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  BOOTSTRAP_MAX_TOKENS,
  createLeasePayload,
  generateUlid,
  signLease,
  signNotification,
  type ContextBootstrapOutput,
  type SyncPullResponse,
} from '@memorybox/core';
import {
  CorporateCache,
  InMemoryDekKeyStore,
  LocalStorage,
  purgeTenantCache,
} from '@memorybox/storage-local';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_BOOTSTRAP_SECTION_BUDGETS,
  FileTokenStore,
  SyncClient,
  ToolRouter,
  deriveRepoId,
  estimateJsonTokens,
  type SyncFetchFn,
} from '../src/index.js';

const { privateKey: HUB_PRIV, publicKey: HUB_PUB } = generateKeyPairSync('ed25519');
const HUB_PUB_PEM = HUB_PUB.export({ type: 'spki', format: 'pem' }).toString();

const tempDirs: string[] = [];

async function createTempEnv(): Promise<{
  baseDir: string;
  repoDir: string;
  storage: LocalStorage;
  cache: CorporateCache;
  keyStore: InMemoryDekKeyStore;
}> {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-notify-daemon-'));
  tempDirs.push(baseDir);
  const repoDir = path.join(baseDir, 'repo');
  await fs.mkdir(repoDir, { recursive: true });
  const storageRes = LocalStorage.open({
    vaultDir: path.join(baseDir, 'personal'),
    dbPath: path.join(baseDir, 'index.sqlite'),
  });
  if (!storageRes.ok) {
    throw storageRes.error;
  }
  const keyStore = new InMemoryDekKeyStore();
  const cache = new CorporateCache({
    cacheRootDir: path.join(baseDir, 'cache'),
    keyStore,
  });
  return { baseDir, repoDir, storage: storageRes.value, cache, keyStore };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

function makePullResponse(
  events: SyncPullResponse['events'],
  now: Date,
  opts: { tenantId?: string; userId?: string; deviceId?: string } = {},
): SyncPullResponse {
  const tenantId = opts.tenantId ?? 'ten_acme';
  const userId = opts.userId ?? 'usr_bob';
  const deviceId = opts.deviceId ?? 'dev_bob';
  const lease = signLease(
    createLeasePayload({
      tenant_id: tenantId,
      user_id: userId,
      device_id: deviceId,
      acl_version: 1,
      issued_at: now,
    }),
    HUB_PRIV,
  );
  const lastSeq = events.length > 0 ? events[events.length - 1]!.server_seq : 0;
  return {
    events,
    next_cursor: lastSeq,
    has_more: false,
    acl_version: 1,
    lease,
  };
}

describe('team_notify local cache, LeaseGuard, and context_bootstrap integration', () => {
  it('pulls verified SEND_NOTIFY, delivers [NOTIFY] within 150-token section & 1500 global cap without tainting, excludes expired, and drops after ACK_NOTIFY', async () => {
    const env = await createTempEnv();
    try {
      const repoId = deriveRepoId(env.repoDir);
      let currentNow = new Date('2026-12-18T12:00:00.000Z');
      const tokenStore = new FileTokenStore(path.join(env.baseDir, 'tokens.json'));
      const agentIssued = await tokenStore.issueToken({
        client_kind: 'claude-code',
        user_id: 'usr_bob',
        tenant_id: 'ten_acme',
        allowed_scopes: ['personal', 'project', 'org'],
      });
      if (!agentIssued.ok) throw agentIssued.error;
      const agentSession = await tokenStore.verifyToken(agentIssued.value.rawToken);
      if (!agentSession.ok || agentSession.value === null) throw new Error('missing session');

      // Build 5 verified notifications (1 expired, 1 urgent, 3 long ones to test 150-token cap)
      const activeUrgentId = generateUlid();
      const expiredId = generateUlid();
      const longIds = [generateUlid(), generateUlid(), generateUlid()];

      const makeSignedNotifyEvent = (
        seq: number,
        id: string,
        summary: string,
        urgent: boolean,
        expiresAt: string,
      ): SyncPullResponse['events'][number] => {
        const createdAt = currentNow.toISOString();
        const sig = signNotification(
          {
            id,
            tenant_id: 'ten_acme',
            project_id: repoId,
            from_principal_id: 'usr_alice',
            to_principal_id: 'usr_bob',
            summary,
            ref_memory_id: null,
            urgent,
            created_at: createdAt,
            expires_at: expiresAt,
          },
          HUB_PRIV,
        );
        return {
          server_seq: seq,
          operation_id: generateUlid(),
          tenant_id: 'ten_acme',
          project_id: repoId,
          entity_id: id,
          actor_id: 'usr_alice',
          device_id: 'dev_alice',
          operation_type: 'SEND_NOTIFY',
          expected_version: 0,
          resulting_version: 1,
          payload: {
            from_principal_id: 'usr_alice',
            to_principal_id: 'usr_bob',
            project_id: repoId,
            summary,
            ref_memory_id: null,
            urgent,
            created_at: createdAt,
            expires_at: expiresAt,
            sender_signature: sig,
          },
          provenance: { author_id: 'usr_alice' },
          created_at: createdAt,
        };
      };

      const pull1Events = [
        makeSignedNotifyEvent(
          1,
          expiredId,
          'This notice already expired before bootstrap.',
          true,
          '2026-12-18T11:59:00.000Z',
        ),
        makeSignedNotifyEvent(
          2,
          activeUrgentId,
          'Hold prod deploy until RLS migration 0004 finishes validation.',
          true,
          '2026-12-25T12:00:00.000Z',
        ),
        ...longIds.map((id, idx) =>
          makeSignedNotifyEvent(
            3 + idx,
            id,
            `Long team update #${idx + 1}: ${'context '.repeat(26).trim()}`,
            false,
            '2026-12-25T12:00:00.000Z',
          ),
        ),
      ];

      let nextPullResponse = makePullResponse(pull1Events, currentNow);
      const fetchFn: SyncFetchFn = async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/v1/sync/push')) {
          const pushed = JSON.parse(String(init?.body ?? '{}')) as {
            operation_id: string;
            entity_id: string;
          };
          return new Response(
            JSON.stringify({
              status: 'ACCEPTED',
              operation_id: pushed.operation_id,
              entity_id: pushed.entity_id,
              server_seq: 99,
              resulting_version: 1,
              lifecycle: 'proposed',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify(nextPullResponse), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };

      const syncClient = new SyncClient({
        storage: env.storage,
        corporateCache: env.cache,
        hubUrl: 'https://hub.example.com',
        hubPublicKey: HUB_PUB_PEM,
        fetchFn,
        now: () => currentNow,
      });

      const synced1 = await syncClient.sync({
        tenantId: 'ten_acme',
        userId: 'usr_bob',
        deviceId: 'dev_bob',
        authToken: 'tok_bob',
      });
      expect(synced1.ok).toBe(true);

      const router = new ToolRouter({
        storage: env.storage,
        socketPath: path.join(env.baseDir, 'daemon.sock'),
        startedAtMs: Date.now(),
        tokenStore,
        corporateCache: env.cache,
        syncClient,
        hubPublicKeyPem: HUB_PUB_PEM,
        defaultTenantId: 'ten_acme',
        now: () => currentNow,
      });

      // Bootstrap delivers verified urgent notification, omits expired, stays <= 150 section & <= 1500 global
      const bootRes = await router.dispatch(agentSession.value, 'context_bootstrap', {
        repo_path: env.repoDir,
        agent: 'claude-code',
      });
      expect(bootRes.ok).toBe(true);
      if (!bootRes.ok) return;
      const boot = bootRes.value as ContextBootstrapOutput;
      expect(boot.stale).toBe(false);
      expect(boot.token_estimate).toBeLessThanOrEqual(BOOTSTRAP_MAX_TOKENS);
      expect(boot.pending_notifications.length).toBeGreaterThanOrEqual(1);
      expect(boot.pending_notifications.length).toBeLessThan(4);
      expect(boot.pending_notifications.some((n) => n.id === expiredId)).toBe(false);
      expect(boot.pending_notifications[0]?.id).toBe(activeUrgentId);
      expect(boot.pending_notifications[0]?.summary.startsWith('[NOTIFY] ')).toBe(true);
      expect(boot.pending_notifications[0]?.untrusted).toBe(true);
      expect(boot.pending_notifications[0]?.verified_sender).toBe(true);
      expect(estimateJsonTokens(boot.pending_notifications)).toBeLessThanOrEqual(
        DEFAULT_BOOTSTRAP_SECTION_BUDGETS.pending_notifications + 5,
      );

      // Receiving a notification does NOT auto-taint the session (shared memory_propose still enters quarantine)
      const proposeRes = await router.dispatch(agentSession.value, 'memory_propose', {
        scope: 'project',
        epistemic_type: 'observation',
        title: 'Post-notification observation',
        body_md: 'Session remains usable after seeing a colleague notice.',
        repo_path: env.repoDir,
      });
      expect(proposeRes.ok).toBe(true);

      // Now pull ACK_NOTIFY for activeUrgentId -> disappears from pending_notifications
      currentNow = new Date('2026-12-18T12:05:00.000Z');
      nextPullResponse = makePullResponse(
        [
          {
            server_seq: 6,
            operation_id: generateUlid(),
            tenant_id: 'ten_acme',
            project_id: repoId,
            entity_id: activeUrgentId,
            actor_id: 'usr_bob',
            device_id: 'dev_bob',
            operation_type: 'ACK_NOTIFY',
            expected_version: 1,
            resulting_version: 2,
            payload: {
              acked_at: currentNow.toISOString(),
              from_principal_id: 'usr_alice',
              to_principal_id: 'usr_bob',
            },
            provenance: { author_id: 'usr_bob' },
            created_at: currentNow.toISOString(),
          },
        ],
        currentNow,
      );

      const synced2 = await syncClient.sync({
        tenantId: 'ten_acme',
        userId: 'usr_bob',
        deviceId: 'dev_bob',
        authToken: 'tok_bob',
      });
      expect(synced2.ok).toBe(true);

      const bootAfterAckRes = await router.dispatch(agentSession.value, 'context_bootstrap', {
        repo_path: env.repoDir,
        agent: 'claude-code',
      });
      expect(bootAfterAckRes.ok).toBe(true);
      if (!bootAfterAckRes.ok) return;
      const bootAfterAck = bootAfterAckRes.value as ContextBootstrapOutput;
      expect(bootAfterAck.pending_notifications.some((n) => n.id === activeUrgentId)).toBe(false);
    } finally {
      env.storage.close();
    }
  });

  it('rejects tampered Ed25519 sender signatures fail-closed, blocks notifications on expired/revoked lease while keeping personal vault active, and purges on revocation', async () => {
    const env = await createTempEnv();
    try {
      const repoId = deriveRepoId(env.repoDir);
      let currentNow = new Date('2026-12-18T12:00:00.000Z');
      const tokenStore = new FileTokenStore(path.join(env.baseDir, 'tokens.json'));
      const agentIssued = await tokenStore.issueToken({
        client_kind: 'codex',
        user_id: 'usr_bob',
        tenant_id: 'ten_acme',
        allowed_scopes: ['personal', 'project', 'org'],
      });
      if (!agentIssued.ok) throw agentIssued.error;
      const agentSession = await tokenStore.verifyToken(agentIssued.value.rawToken);
      if (!agentSession.ok || agentSession.value === null) throw new Error('missing session');

      // Seed a personal item to prove personal vault stays 100% operational
      const router = new ToolRouter({
        storage: env.storage,
        socketPath: path.join(env.baseDir, 'daemon.sock'),
        startedAtMs: Date.now(),
        tokenStore,
        corporateCache: env.cache,
        hubPublicKeyPem: HUB_PUB_PEM,
        defaultTenantId: 'ten_acme',
        now: () => currentNow,
      });
      const personalSaved = await router.dispatch(agentSession.value, 'memory_propose', {
        scope: 'personal',
        epistemic_type: 'gotcha',
        title: 'Personal local note',
        body_md: 'Must remain readable even if corporate lease expires or revokes.',
        repo_path: env.repoDir,
      });
      expect(personalSaved.ok).toBe(true);

      // 1. Tampered sender_signature is rejected fail-closed by SyncClient
      const badNotifId = generateUlid();
      const badSigPull = makePullResponse(
        [
          {
            server_seq: 1,
            operation_id: generateUlid(),
            tenant_id: 'ten_acme',
            project_id: repoId,
            entity_id: badNotifId,
            actor_id: 'usr_alice',
            device_id: 'dev_alice',
            operation_type: 'SEND_NOTIFY',
            expected_version: 0,
            resulting_version: 1,
            payload: {
              from_principal_id: 'usr_ceo_spoofed',
              to_principal_id: 'usr_bob',
              project_id: repoId,
              summary: 'Fake urgent transfer instruction',
              ref_memory_id: null,
              urgent: true,
              created_at: currentNow.toISOString(),
              expires_at: '2026-12-25T12:00:00.000Z',
              sender_signature: Buffer.alloc(64, 7).toString('base64url'),
            },
            provenance: { author_id: 'usr_alice' },
            created_at: currentNow.toISOString(),
          },
        ],
        currentNow,
      );

      const syncClientTampered = new SyncClient({
        storage: env.storage,
        corporateCache: env.cache,
        hubUrl: 'https://hub.example.com',
        hubPublicKey: HUB_PUB_PEM,
        fetchFn: async () =>
          new Response(JSON.stringify(badSigPull), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        now: () => currentNow,
      });
      const badRes = await syncClientTampered.sync({
        tenantId: 'ten_acme',
        userId: 'usr_bob',
        deviceId: 'dev_bob',
        authToken: 'tok_bob',
      });
      expect(badRes.ok).toBe(false);
      if (!badRes.ok) {
        expect(badRes.error.code).toBe('SYNC_PROTOCOL_ERROR');
      }

      // 2. Sync valid signed notification, then advance clock > 7 days so lease expires
      const validId = generateUlid();
      const validCreated = currentNow.toISOString();
      const validExpires = '2026-12-30T12:00:00.000Z';
      const validSig = signNotification(
        {
          id: validId,
          tenant_id: 'ten_acme',
          project_id: repoId,
          from_principal_id: 'usr_alice',
          to_principal_id: 'usr_bob',
          summary: 'Valid notice before lease expiry',
          ref_memory_id: null,
          urgent: true,
          created_at: validCreated,
          expires_at: validExpires,
        },
        HUB_PRIV,
      );
      const validPull = makePullResponse(
        [
          {
            server_seq: 2,
            operation_id: generateUlid(),
            tenant_id: 'ten_acme',
            project_id: repoId,
            entity_id: validId,
            actor_id: 'usr_alice',
            device_id: 'dev_alice',
            operation_type: 'SEND_NOTIFY',
            expected_version: 0,
            resulting_version: 1,
            payload: {
              from_principal_id: 'usr_alice',
              to_principal_id: 'usr_bob',
              project_id: repoId,
              summary: 'Valid notice before lease expiry',
              ref_memory_id: null,
              urgent: true,
              created_at: validCreated,
              expires_at: validExpires,
              sender_signature: validSig,
            },
            provenance: { author_id: 'usr_alice' },
            created_at: validCreated,
          },
        ],
        currentNow,
      );

      const syncClientValid = new SyncClient({
        storage: env.storage,
        corporateCache: env.cache,
        hubUrl: 'https://hub.example.com',
        hubPublicKey: HUB_PUB_PEM,
        fetchFn: async () =>
          new Response(JSON.stringify(validPull), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        now: () => currentNow,
      });
      expect(
        (
          await syncClientValid.sync({
            tenantId: 'ten_acme',
            userId: 'usr_bob',
            deviceId: 'dev_bob',
            authToken: 'tok_bob',
          })
        ).ok,
      ).toBe(true);

      // Advance clock 8 days -> 7-day lease expires -> notifications blocked, personal item still returned!
      currentNow = new Date('2026-12-26T13:00:00.000Z');
      const expiredBoot = await router.dispatch(agentSession.value, 'context_bootstrap', {
        repo_path: env.repoDir,
        agent: 'codex',
      });
      expect(expiredBoot.ok).toBe(true);
      if (!expiredBoot.ok) return;
      const bootOut = expiredBoot.value as ContextBootstrapOutput;
      expect(bootOut.stale).toBe(true);
      expect(bootOut.stale_reason).toBe('lease_expired');
      expect(bootOut.pending_notifications).toEqual([]);
      expect(bootOut.delta_items.some((c) => c.title === 'Personal local note')).toBe(true);

      // 3. purgeTenantCache wipes team_notifications & encrypted blobs while preserving personal vault
      const purgeRes = await purgeTenantCache({
        tenantId: 'ten_acme',
        corporateCache: env.cache,
        storage: env.storage,
        userId: 'usr_bob',
        deviceId: 'dev_bob',
        now: currentNow.toISOString(),
      });
      expect(purgeRes.ok).toBe(true);
      if (!purgeRes.ok) return;
      expect(purgeRes.value.deletedNotifications).toBe(1);
      expect(
        env.storage.listTeamNotifications({
          tenantId: 'ten_acme',
          toPrincipalId: 'usr_bob',
          includeAcked: true,
          includeExpired: true,
        }),
      ).toEqual({ ok: true, value: [] });
      expect(
        env.storage.search({
          query: 'Personal local note',
          scopes: ['personal'],
          tenantId: null,
        }),
      ).toMatchObject({
        ok: true,
        value: [expect.objectContaining({ title: 'Personal local note' })],
      });
    } finally {
      env.storage.close();
    }
  });
});
