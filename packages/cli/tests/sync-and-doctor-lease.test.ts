import { generateKeyPairSync } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createLeasePayload,
  generateUlid,
  signLease,
  type SyncPullResponse,
} from '@memorybox/core';
import { MemoryBoxDaemon, type SyncFetchFn } from '@memorybox/daemon';
import { InMemoryDekKeyStore, LocalStorage } from '@memorybox/storage-local';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT_FAILURE, EXIT_OK, runCli, type CliIo, type DoctorCheckResult } from '../src/index.js';

const tempDirs: string[] = [];
const runningDaemons: MemoryBoxDaemon[] = [];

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

function createCliIo(
  homeDir: string,
  extraEnv: Record<string, string | undefined> = {},
): {
  readonly io: CliIo;
  readonly getStdout: () => string;
  readonly getStderr: () => string;
} {
  let out = '';
  let errOut = '';
  return {
    io: {
      cwd: homeDir,
      env: {
        HOME: homeDir,
        USER: 'cli-sync-dev',
        PATH: process.env['PATH'],
        ...extraEnv,
      },
      stdout: (text: string) => {
        out += text;
      },
      stderr: (text: string) => {
        errOut += text;
      },
    },
    getStdout: () => out,
    getStderr: () => errOut,
  };
}

afterEach(async () => {
  while (runningDaemons.length > 0) {
    const daemon = runningDaemons.pop();
    if (daemon !== undefined) {
      await daemon.stop();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('CLI mb sync & mb doctor corporate lease reporting', () => {
  it('executes mb sync over UDS (synced + revoked) and reports active/revoked/expired/opt-in states in mb doctor', async () => {
    const homeDir = await makeTempDir('mb-cli-sync-');
    const baseDir = path.join(homeDir, '.memorybox');
    const runDir = path.join(baseDir, 'run');
    const socketPath = path.join(runDir, 'daemon.sock');
    const tokenStorePath = path.join(runDir, 'tokens.json');
    const vaultDir = path.join(baseDir, 'personal');
    const dbPath = path.join(baseDir, 'index.sqlite');
    const cacheDir = path.join(baseDir, 'cache');

    const { privatePem, publicPem } = generateHubKeypair();
    const keyStore = new InMemoryDekKeyStore();
    let shouldRevoke = false;
    let currentNow = new Date('2026-12-18T12:00:00.000Z');

    const mockFetch: SyncFetchFn = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (shouldRevoke) {
        return new Response(
          JSON.stringify({ code: 'LEASE_REVOKED', message: 'Revoked by admin' }),
          { status: 403, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/sync/pull')) {
        const lease = signLease(
          createLeasePayload({
            tenant_id: 'ten_acme',
            user_id: 'usr_alice',
            device_id: 'dev_cli',
            acl_version: 2,
            issued_at: currentNow,
          }),
          privatePem,
        );
        const body: SyncPullResponse = {
          events: [
            {
              server_seq: 1,
              operation_id: generateUlid(),
              tenant_id: 'ten_acme',
              project_id: null,
              entity_id: generateUlid(),
              actor_id: 'usr_alice',
              device_id: 'dev_cli',
              operation_type: 'PROPOSE_ITEM',
              expected_version: 0,
              resulting_version: 1,
              payload: {
                scope: 'org',
                project_id: null,
                epistemic_type: 'decision',
                lifecycle: 'active',
                origin: 'human',
                title: 'Synced Decision',
                summary: 'Synced from hub',
                body_md: '# Synced\n\nEncrypted locally.',
                valid_from: currentNow.toISOString(),
                valid_to: null,
                related_paths: [],
                commit_sha: null,
                source_ref: 'sync:hub',
              },
              provenance: { author_id: 'usr_alice', source_ref: 'sync:hub' },
              created_at: currentNow.toISOString(),
            },
          ],
          next_cursor: 1,
          has_more: false,
          acl_version: 2,
          lease,
        };
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const daemon = new MemoryBoxDaemon({
      vaultDir,
      dbPath,
      cacheDir,
      socketPath,
      tokenStorePath,
      dekKeyStore: keyStore,
      hubUrl: 'https://hub.acme.example',
      hubPublicKeyPem: publicPem,
      defaultTenantId: 'ten_acme',
      defaultDeviceId: 'dev_cli',
      syncFetch: mockFetch,
      allowFileKeyStore: false,
      now: () => currentNow,
    });
    runningDaemons.push(daemon);
    expect((await daemon.start()).ok).toBe(true);

    // Issue CLI token bound to usr_alice / ten_acme
    const issued = await daemon.tokenStore.issueToken({
      client_kind: 'cli',
      user_id: 'usr_alice',
      allowed_scopes: ['personal', 'project', 'org'],
      tenant_id: 'ten_acme',
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;

    const cliTokenPath = path.join(runDir, 'cli.token');
    await fs.writeFile(cliTokenPath, `${issued.value.rawToken}\n`, { mode: 0o600 });
    const hubTokenPath = path.join(runDir, 'hub.token');
    await fs.writeFile(hubTokenPath, 'hub-session-jwt-value\n', { mode: 0o600 });

    // 1. Run `mb sync --json`
    const syncRun = createCliIo(homeDir);
    const syncCode = await runCli(['sync', '--hub-token-file', hubTokenPath, '--json'], syncRun.io);
    expect(syncCode).toBe(EXIT_OK);
    const syncPayload = JSON.parse(syncRun.getStdout()) as {
      ok: boolean;
      report: { status: string; pulled_events: number; next_cursor: number; purged: boolean };
    };
    expect(syncPayload.ok).toBe(true);
    expect(syncPayload.report.status).toBe('synced');
    expect(syncPayload.report.pulled_events).toBe(1);
    expect(syncPayload.report.next_cursor).toBe(1);
    expect(keyStore.hasDek('ten_acme')).toBe(true);

    // 2. `mb doctor --json` sees active lease (`pass`) with remaining days
    const docActive = createCliIo(homeDir);
    await runCli(['doctor', '--json'], docActive.io);
    const activeReport = JSON.parse(docActive.getStdout()) as { checks: DoctorCheckResult[] };
    const activeLeaseCheck = activeReport.checks.find((c) => c.id === 'corporate_lease');
    expect(activeLeaseCheck?.status).toBe('pass');
    expect(activeLeaseCheck?.message).toContain('day(s) remaining');

    // 3. `mb doctor --json` with MEMORYBOX_ALLOW_FILE_KEYSTORE=1 warns explicitly
    const docOptIn = createCliIo(homeDir, { MEMORYBOX_ALLOW_FILE_KEYSTORE: '1' });
    await runCli(['doctor', '--json'], docOptIn.io);
    const optInReport = JSON.parse(docOptIn.getStdout()) as { checks: DoctorCheckResult[] };
    const optInCheck = optInReport.checks.find((c) => c.id === 'corporate_lease');
    expect(optInCheck?.status).toBe('warn');
    expect(optInCheck?.message).toContain('MEMORYBOX_ALLOW_FILE_KEYSTORE=1');

    // 4. Advance clock to < 24h before expiry -> `warn`
    currentNow = new Date('2026-12-25T00:00:00.000Z');
    const docExpiring = createCliIo(homeDir);
    await runCli(['doctor', '--json'], docExpiring.io);
    const expiringReport = JSON.parse(docExpiring.getStdout()) as { checks: DoctorCheckResult[] };
    expect(expiringReport.checks.find((c) => c.id === 'corporate_lease')?.status).toBe('warn');

    // 5. Advance clock past expiry -> `fail`
    currentNow = new Date('2026-12-26T00:00:00.000Z');
    const docExpired = createCliIo(homeDir);
    await runCli(['doctor', '--json'], docExpired.io);
    const expiredReport = JSON.parse(docExpired.getStdout()) as { checks: DoctorCheckResult[] };
    const expiredCheck = expiredReport.checks.find((c) => c.id === 'corporate_lease');
    expect(expiredCheck?.status).toBe('fail');
    expect(expiredCheck?.message).toContain('expired');
    expect(expiredCheck?.message).toContain('personal vault remains operational');

    // 6. Hub revokes user -> `mb sync --json` exits non-zero, purges DEK + cache, and `mb doctor` reports revoked (`fail`)
    shouldRevoke = true;
    const revokeRun = createCliIo(homeDir);
    const revokeCode = await runCli(
      ['sync', '--hub-token-file', hubTokenPath, '--json'],
      revokeRun.io,
    );
    expect(revokeCode).toBe(EXIT_FAILURE);
    const revokePayload = JSON.parse(revokeRun.getStdout()) as {
      ok: boolean;
      report: { status: string; purged: boolean; revoked_code: string };
    };
    expect(revokePayload.ok).toBe(false);
    expect(revokePayload.report.status).toBe('revoked');
    expect(revokePayload.report.purged).toBe(true);
    expect(revokePayload.report.revoked_code).toBe('LEASE_REVOKED');
    expect(keyStore.hasDek('ten_acme')).toBe(false);

    // Offline `mb doctor --json` (after stopping daemon) also reads revoked state from SQLite
    await daemon.stop();
    runningDaemons.pop();
    const docOffline = createCliIo(homeDir, { MEMORYBOX_HUB_PUBLIC_KEY: publicPem });
    await runCli(['doctor', '--json'], docOffline.io);
    const offlineReport = JSON.parse(docOffline.getStdout()) as { checks: DoctorCheckResult[] };
    const offlineLeaseCheck = offlineReport.checks.find((c) => c.id === 'corporate_lease');
    expect(offlineLeaseCheck?.status).toBe('fail');
    expect(offlineLeaseCheck?.details?.['mode']).toBe('offline');
    expect(offlineLeaseCheck?.message).toContain('revoked');

    // Sanity check SQLite directly confirms revoked=1
    const storageCheck = LocalStorage.open({ vaultDir, dbPath });
    expect(storageCheck.ok).toBe(true);
    if (storageCheck.ok) {
      try {
        expect(storageCheck.value.getLeaseState('ten_acme')).toMatchObject({
          ok: true,
          value: { revoked: 1 },
        });
      } finally {
        storageCheck.value.close();
      }
    }
  });
});
