import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DaemonResponseSchema,
  MetricsSummaryOutputSchema,
  TelemetryResetOutputSchema,
  TelemetrySetOutputSchema,
  TelemetryStatusOutputSchema,
  createLeasePayload,
  generateUlid,
  signLease,
  type DaemonMethod,
  type DaemonRequest,
  type DaemonResponse,
  type SyncRunOutput,
} from '@memorybox/core';
import { InMemoryDekKeyStore } from '@memorybox/storage-local';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryBoxDaemon, loadTelemetryConfig, type SyncFetchFn } from '../src/index.js';

const tempDirs: string[] = [];
const activeDaemons: MemoryBoxDaemon[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function sendUdsRequest(
  socketPath: string,
  token: string,
  method: DaemonMethod,
  params: unknown = {},
): Promise<DaemonResponse> {
  const req: DaemonRequest = {
    id: crypto.randomUUID(),
    token,
    method,
    params,
  };

  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buffer = '';
    socket.on('error', reject);
    socket.on('connect', () => {
      socket.write(`${JSON.stringify(req)}\n`, 'utf8');
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const idx = buffer.indexOf('\n');
      if (idx !== -1) {
        const line = buffer.slice(0, idx);
        socket.end();
        try {
          resolve(DaemonResponseSchema.parse(JSON.parse(line)));
        } catch (err) {
          reject(err);
        }
      }
    });
  });
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop();
    if (d !== undefined) {
      await d.stop();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Daemon 100% local opt-in telemetry & metrics', () => {
  it('records ZERO telemetry events when disabled by default, then collects all 4 metrics after opt-in with strict privacy', async () => {
    const baseDir = await createTempDir('mb-daemon-tel-');
    const repoDir = await createTempDir('mb-daemon-tel-repo-');

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

    let currentNow = new Date('2026-12-18T12:00:00.000Z');
    let pushCallIndex = 0;
    let shouldRevokeOnNextPull = false;

    const mockFetch: SyncFetchFn = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/v1/sync/push')) {
        pushCallIndex += 1;
        if (pushCallIndex === 1) {
          return new Response(
            JSON.stringify({
              status: 'ACCEPTED',
              operation_id: generateUlid(),
              entity_id: generateUlid(),
              server_seq: 1,
              resulting_version: 1,
              lifecycle: 'proposed',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (pushCallIndex === 2) {
          return new Response(
            JSON.stringify({
              status: 'CONFLICT_CONTESTED',
              code: 'CONFLICT_CONTESTED',
              operation_id: generateUlid(),
              entity_id: generateUlid(),
              server_seq: 2,
              expected_version: 0,
              current_version: 2,
              lifecycle: 'contested',
              message: 'Version conflict',
            }),
            { status: 409, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            status: 'ALREADY_PROCESSED',
            operation_id: generateUlid(),
            entity_id: generateUlid(),
            server_seq: 1,
            resulting_version: 1,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (shouldRevokeOnNextPull) {
        return new Response(
          JSON.stringify({ code: 'LEASE_REVOKED', message: 'Membership revoked' }),
          { status: 403, headers: { 'content-type': 'application/json' } },
        );
      }

      const lease = signLease(
        createLeasePayload({
          tenant_id: 'tenant_acme',
          user_id: 'usr_renan',
          device_id: 'dev_tel_1',
          acl_version: 1,
          issued_at: currentNow,
        }),
        privateKey,
      );
      return new Response(
        JSON.stringify({
          events: [],
          next_cursor: 2,
          has_more: false,
          acl_version: 1,
          lease,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const daemon = new MemoryBoxDaemon({
      vaultDir: path.join(baseDir, 'personal'),
      dbPath: path.join(baseDir, 'index.sqlite'),
      socketPath: path.join(baseDir, 'run', 'daemon.sock'),
      tokenStorePath: path.join(baseDir, 'run', 'tokens.json'),
      cacheDir: path.join(baseDir, 'cache'),
      telemetryConfigPath: path.join(baseDir, 'telemetry.json'),
      dekKeyStore: new InMemoryDekKeyStore(),
      hubUrl: 'https://hub.example.test',
      hubPublicKeyPem: publicKeyPem,
      defaultTenantId: 'tenant_acme',
      defaultDeviceId: 'dev_tel_1',
      syncFetch: mockFetch,
      now: () => currentNow,
    });
    activeDaemons.push(daemon);
    const started = await daemon.start();
    expect(started.ok).toBe(true);

    const cliIssued = await daemon.tokenStore.issueToken({
      client_kind: 'cli',
      user_id: 'usr_renan',
      tenant_id: 'tenant_acme',
      allowed_scopes: ['personal', 'project', 'org'],
    });
    const claudeIssued = await daemon.tokenStore.issueToken({
      client_kind: 'claude-code',
      user_id: 'usr_renan',
      tenant_id: null,
      allowed_scopes: ['personal'],
    });
    const codexIssued = await daemon.tokenStore.issueToken({
      client_kind: 'codex',
      user_id: 'usr_renan',
      tenant_id: null,
      allowed_scopes: ['personal'],
    });
    const agyIssued = await daemon.tokenStore.issueToken({
      client_kind: 'antigravity',
      user_id: 'usr_renan',
      tenant_id: null,
      allowed_scopes: ['personal'],
    });
    expect(cliIssued.ok && claudeIssued.ok && codexIssued.ok && agyIssued.ok).toBe(true);
    if (!cliIssued.ok || !claudeIssued.ok || !codexIssued.ok || !agyIssued.ok) return;

    const cliToken = cliIssued.value.rawToken;
    const claudeToken = claudeIssued.value.rawToken;
    const codexToken = codexIssued.value.rawToken;
    const agyToken = agyIssued.value.rawToken;

    // 1. CLI-only restriction check: agent tokens MUST be rejected with FORBIDDEN
    for (const method of [
      'telemetry_status',
      'telemetry_set',
      'telemetry_reset',
      'metrics_summary',
    ] as const) {
      const forbidden = await sendUdsRequest(daemon.socketPath, claudeToken, method, {});
      expect(forbidden.ok).toBe(false);
      if (!forbidden.ok) {
        expect(forbidden.error.code).toBe('FORBIDDEN');
      }
    }

    // 2. Default state is disabled -> ZERO telemetry events recorded even after real traffic
    const statusBefore = await sendUdsRequest(daemon.socketPath, cliToken, 'telemetry_status', {});
    expect(statusBefore.ok).toBe(true);
    if (!statusBefore.ok) return;
    const parsedBefore = TelemetryStatusOutputSchema.parse(statusBefore.result);
    expect(parsedBefore.enabled).toBe(false);
    expect(parsedBefore.stored_events_count).toBe(0);
    expect(parsedBefore.local_only).toBe(true);
    expect(parsedBefore.phone_home).toBe(false);

    // Plant sensitive sentinel data while telemetry is disabled and then enabled
    const SENTINEL_TITLE = 'SENTINEL_TITLE_ULTRA_CONFIDENTIAL_44';
    const SENTINEL_BODY = 'SENTINEL_BODY_SECRET_PAYLOAD_9911';
    const SENTINEL_QUERY = 'SENTINEL_SEARCH_QUERY_PRIVATE_77';
    const SENTINEL_PATH = 'src/secret/sentinel_module_88.ts';

    const proposeRes = await sendUdsRequest(daemon.socketPath, claudeToken, 'memory_propose', {
      scope: 'personal',
      epistemic_type: 'decision',
      title: SENTINEL_TITLE,
      body_md: SENTINEL_BODY,
      related_paths: [SENTINEL_PATH],
      repo_path: repoDir,
    });
    expect(proposeRes.ok).toBe(true);

    const bootDisabled = await sendUdsRequest(daemon.socketPath, claudeToken, 'context_bootstrap', {
      repo_path: repoDir,
      agent: 'claude-code',
    });
    expect(bootDisabled.ok).toBe(true);

    const searchDisabled = await sendUdsRequest(daemon.socketPath, claudeToken, 'memory_search', {
      query: SENTINEL_QUERY,
      scope: 'personal',
    });
    expect(searchDisabled.ok).toBe(true);

    // Confirm ZERO telemetry rows recorded while disabled
    const metricsWhileDisabled = await sendUdsRequest(
      daemon.socketPath,
      cliToken,
      'metrics_summary',
      {},
    );
    expect(metricsWhileDisabled.ok).toBe(true);
    if (!metricsWhileDisabled.ok) return;
    const mDisabled = MetricsSummaryOutputSchema.parse(metricsWhileDisabled.result);
    expect(mDisabled.telemetry_enabled).toBe(false);
    expect(mDisabled.total_events_in_window).toBe(0);
    expect(mDisabled.bootstrap_tokens.overall.count).toBe(0);
    expect(mDisabled.daemon_latency.overall.count).toBe(0);
    expect(mDisabled.sync_conflicts.sync_runs).toBe(0);
    expect(mDisabled.receipt_reuse.total_receipts).toBe(0);

    // 3. Opt in via telemetry_set -> persisted 0600 and active immediately
    const enabledRes = await sendUdsRequest(daemon.socketPath, cliToken, 'telemetry_set', {
      enabled: true,
    });
    expect(enabledRes.ok).toBe(true);
    if (!enabledRes.ok) return;
    const enabledParsed = TelemetrySetOutputSchema.parse(enabledRes.result);
    expect(enabledParsed.enabled).toBe(true);

    if (process.platform !== 'win32') {
      const stat = await fs.stat(path.join(baseDir, 'telemetry.json'));
      expect(stat.mode & 0o777).toBe(0o600);
    }

    // 4. Generate activity across all 3 agents + search (ok + error) + sync (accepted, conflict, already_processed, lease_revoked)
    // Bootstraps across 3 different sessions & agents reusing the same active personal item!
    currentNow = new Date('2026-12-18T12:05:00.000Z');
    const b1 = await sendUdsRequest(daemon.socketPath, claudeToken, 'context_bootstrap', {
      repo_path: repoDir,
      agent: 'claude-code',
    });
    expect(b1.ok).toBe(true);

    currentNow = new Date('2026-12-18T12:06:00.000Z');
    const b2 = await sendUdsRequest(daemon.socketPath, codexToken, 'context_bootstrap', {
      repo_path: repoDir,
      agent: 'codex',
    });
    expect(b2.ok).toBe(true);

    currentNow = new Date('2026-12-18T12:07:00.000Z');
    const b3 = await sendUdsRequest(daemon.socketPath, agyToken, 'context_bootstrap', {
      repo_path: repoDir,
      agent: 'antigravity',
    });
    expect(b3.ok).toBe(true);

    // Search success + Search invalid (error)
    const sOk = await sendUdsRequest(daemon.socketPath, claudeToken, 'memory_search', {
      query: SENTINEL_QUERY,
      scope: 'personal',
    });
    expect(sOk.ok).toBe(true);

    const sErr = await sendUdsRequest(daemon.socketPath, claudeToken, 'memory_get', {
      id: 'not-a-valid-ulid',
    });
    expect(sErr.ok).toBe(false);

    // Enqueue 3 sync outbox operations (will get ACCEPTED, CONFLICT_CONTESTED, ALREADY_PROCESSED)
    const storage = daemon.getStorage()!;
    for (let i = 0; i < 3; i += 1) {
      const enq = storage.enqueueOutboxOperation({
        tenant_id: 'tenant_acme',
        entity_id: generateUlid(),
        expected_version: 0,
        operation_type: 'PROPOSE_ITEM',
        payload: {
          scope: 'org',
          epistemic_type: 'observation',
          title: `Outbox item ${i}`,
          summary: `Summary ${i}`,
          body_md: `Body ${i}`,
          source_ref: 'test:telemetry',
        },
        now: currentNow.toISOString(),
      });
      expect(enq.ok).toBe(true);
    }

    currentNow = new Date('2026-12-18T12:08:00.000Z');
    const sync1 = await sendUdsRequest(daemon.socketPath, cliToken, 'sync_run', {
      tenant_id: 'tenant_acme',
      hub_token: 'mock-jwt-token',
    });
    expect(sync1.ok).toBe(true);
    if (sync1.ok) {
      const sr = sync1.result as SyncRunOutput;
      expect(sr.pushed_accepted).toBe(1);
      expect(sr.pushed_conflicts).toBe(1);
      expect(sr.pushed_already_processed).toBe(1);
    }

    // Trigger a LEASE_REVOKED sync run
    shouldRevokeOnNextPull = true;
    currentNow = new Date('2026-12-18T12:09:00.000Z');
    const sync2 = await sendUdsRequest(daemon.socketPath, cliToken, 'sync_run', {
      tenant_id: 'tenant_acme',
      hub_token: 'mock-jwt-token',
    });
    expect(sync2.ok).toBe(true);
    if (sync2.ok) {
      const sr = sync2.result as SyncRunOutput;
      expect(sr.status).toBe('revoked');
      expect(sr.revoked_code).toBe('LEASE_REVOKED');
    }

    // 5. Inspect metrics_summary -> validate all 4 metrics!
    const metricsRes = await sendUdsRequest(daemon.socketPath, cliToken, 'metrics_summary', {
      since: '2026-12-18T00:00:00.000Z',
      until: '2026-12-18T23:59:59.999Z',
    });
    expect(metricsRes.ok).toBe(true);
    if (!metricsRes.ok) return;
    const metrics = MetricsSummaryOutputSchema.parse(metricsRes.result);

    expect(metrics.telemetry_enabled).toBe(true);
    // 1) bootstrap_token_count across all 3 agents
    expect(metrics.bootstrap_tokens.overall.count).toBe(3);
    expect(metrics.bootstrap_tokens.overall.within_budget_rate).toBe(1);
    expect(metrics.bootstrap_tokens.overall.max).toBeGreaterThan(0);
    expect(metrics.bootstrap_tokens.overall.max).toBeLessThanOrEqual(1500);
    expect(metrics.bootstrap_tokens.by_agent.map((a) => a.agent).sort()).toEqual([
      'antigravity',
      'claude-code',
      'codex',
    ]);

    // 2) Daemon RPC latency & error rate (telemetry_* and metrics_summary self-excluded!)
    const recordedMethods = metrics.daemon_latency.by_method.map((m) => m.method);
    expect(recordedMethods).toContain('context_bootstrap');
    expect(recordedMethods).toContain('memory_search');
    expect(recordedMethods).toContain('memory_get');
    expect(recordedMethods).toContain('sync_run');
    expect(recordedMethods).not.toContain('telemetry_status');
    expect(recordedMethods).not.toContain('telemetry_set');
    expect(recordedMethods).not.toContain('metrics_summary');
    expect(metrics.daemon_latency.overall.error_count).toBe(1);
    expect(metrics.daemon_latency.overall.error_codes['INVALID_REQUEST']).toBe(1);

    // 3) Sync conflict rate: 1 conflict / (1 accepted + 1 conflict) = 0.5
    expect(metrics.sync_conflicts.sync_runs).toBe(2);
    expect(metrics.sync_conflicts.pushed_accepted).toBe(1);
    expect(metrics.sync_conflicts.pushed_conflicts).toBe(1);
    expect(metrics.sync_conflicts.pushed_already_processed).toBe(1);
    expect(metrics.sync_conflicts.total_pushes_for_conflict_rate).toBe(2);
    expect(metrics.sync_conflicts.conflict_rate).toBe(0.5);
    expect(metrics.sync_conflicts.revoked_lease_count).toBe(1);
    expect(metrics.warnings.some((w) => w.code === 'sync_revocation_detected')).toBe(true);

    // 4) MemoryReceipt reuse across 3 sessions and 3 agents
    expect(metrics.receipt_reuse.total_receipts).toBe(3);
    expect(metrics.receipt_reuse.unique_sessions).toBe(3);
    expect(metrics.receipt_reuse.receipts_with_items).toBe(3);
    expect(metrics.receipt_reuse.receipt_injection_rate).toBe(1);
    expect(metrics.receipt_reuse.unique_injected_items).toBe(1);
    expect(metrics.receipt_reuse.reused_items_count).toBe(1);
    expect(metrics.receipt_reuse.item_reuse_rate).toBe(1);
    expect(metrics.receipt_reuse.multi_session_reused_items).toBe(1);
    expect(metrics.receipt_reuse.multi_session_reuse_rate).toBe(1);
    expect(metrics.receipt_reuse.cross_agent_reused_items).toBe(1);

    // 6. Strict Privacy Verification: ZERO sentinel strings or tokens in telemetry_events or metrics JSON
    const rawEvents = storage.listTelemetryEventsInWindow({
      since: '2020-01-01T00:00:00.000Z',
      until: '2030-01-01T00:00:00.000Z',
    });
    expect(rawEvents.ok).toBe(true);
    const serializedAll = JSON.stringify({ rawEvents, metrics });
    for (const sentinel of [
      SENTINEL_TITLE,
      SENTINEL_BODY,
      SENTINEL_QUERY,
      SENTINEL_PATH,
      cliToken,
      claudeToken,
      'mock-jwt-token',
      'hub.example.test',
      'tenant_acme',
    ]) {
      expect(serializedAll).not.toContain(sentinel);
    }

    // 7. Window filtering (--since excludes earlier events)
    const futureWindow = await sendUdsRequest(daemon.socketPath, cliToken, 'metrics_summary', {
      since: '2026-12-18T12:08:30.000Z',
      until: '2026-12-18T12:10:00.000Z',
    });
    expect(futureWindow.ok).toBe(true);
    if (futureWindow.ok) {
      const fw = MetricsSummaryOutputSchema.parse(futureWindow.result);
      expect(fw.bootstrap_tokens.overall.count).toBe(0);
      expect(fw.sync_conflicts.sync_runs).toBe(1);
    }

    // 8. Disable stops further recording while preserving existing history
    const disabledRes = await sendUdsRequest(daemon.socketPath, cliToken, 'telemetry_set', {
      enabled: false,
    });
    expect(disabledRes.ok).toBe(true);
    const countBeforeExtra = storage.getTelemetryStorageStats();
    await sendUdsRequest(daemon.socketPath, claudeToken, 'memory_search', {
      query: 'after disable',
      scope: 'personal',
    });
    const countAfterExtra = storage.getTelemetryStorageStats();
    expect(countBeforeExtra.ok && countAfterExtra.ok).toBe(true);
    if (countBeforeExtra.ok && countAfterExtra.ok) {
      expect(countAfterExtra.value.count).toBe(countBeforeExtra.value.count);
    }

    // 9. Reset wipes telemetry_events and zeroes all 4 metrics WITHOUT touching memory_receipts
    const resetRes = await sendUdsRequest(daemon.socketPath, cliToken, 'telemetry_reset', {});
    expect(resetRes.ok).toBe(true);
    if (resetRes.ok) {
      const parsedReset = TelemetryResetOutputSchema.parse(resetRes.result);
      expect(parsedReset.deleted_events).toBeGreaterThan(0);
      expect(parsedReset.receipts_preserved).toBe(true);
    }

    const afterReset = await sendUdsRequest(daemon.socketPath, cliToken, 'metrics_summary', {});
    expect(afterReset.ok).toBe(true);
    if (afterReset.ok) {
      const mAfter = MetricsSummaryOutputSchema.parse(afterReset.result);
      expect(mAfter.total_events_in_window).toBe(0);
      expect(mAfter.receipt_reuse.total_receipts).toBe(0);
    }

    // Audit trail memory_receipts is still 100% preserved (4 receipts: 1 before enable + 3 after enable)
    const receiptsAudit = storage.listRecentMemoryReceipts({ limit: 20 });
    expect(receiptsAudit.ok).toBe(true);
    if (receiptsAudit.ok) {
      expect(receiptsAudit.value.length).toBe(4);
    }
  });

  it('fails closed (enabled: false + warning) when telemetry.json has insecure POSIX permissions or invalid JSON', async () => {
    const dir = await createTempDir('mb-daemon-tel-perm-');
    const cfgPath = path.join(dir, 'telemetry.json');

    await fs.writeFile(
      cfgPath,
      JSON.stringify({
        version: 1,
        enabled: true,
        updated_at: null,
        retention_days: 30,
        max_events: 1000,
      }),
      { mode: 0o600 },
    );

    if (process.platform !== 'win32') {
      await fs.chmod(cfgPath, 0o644);
      const loadedInsecure = await loadTelemetryConfig(cfgPath);
      expect(loadedInsecure.config.enabled).toBe(false);
      expect(loadedInsecure.warning).toContain('insecure permissions');
      await fs.chmod(cfgPath, 0o600);
    }

    await fs.writeFile(cfgPath, '{not valid json', { mode: 0o600 });
    const loadedCorrupt = await loadTelemetryConfig(cfgPath);
    expect(loadedCorrupt.config.enabled).toBe(false);
    expect(loadedCorrupt.warning).toContain('invalid JSON');
  });
});
