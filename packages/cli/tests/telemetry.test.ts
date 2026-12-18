import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { MemoryBoxDaemon } from '@memorybox/daemon';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EXIT_OK,
  EXIT_USAGE,
  callDaemonContextBootstrap,
  runCli,
  runMetricsCommand,
  type CliIo,
} from '../src/index.js';

const tempDirs: string[] = [];
const activeDaemons: MemoryBoxDaemon[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMemoryIo(
  cwd: string,
  env: Record<string, string | undefined> = {},
): {
  io: CliIo;
  stdout: () => string;
  stderr: () => string;
} {
  let out = '';
  let errOut = '';
  return {
    io: {
      cwd,
      env: { ...process.env, ...env },
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        errOut += text;
      },
    },
    stdout: () => out,
    stderr: () => errOut,
  };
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

describe('CLI mb telemetry, mb metrics, and mb doctor integration', () => {
  it('validates arguments cleanly with EXIT_USAGE on invalid subcommands or --since', async () => {
    const dir = await createTempDir('mb-cli-tel-err-');
    const badSub = createMemoryIo(dir);
    expect(await runCli(['telemetry', 'bogus'], badSub.io)).toBe(EXIT_USAGE);

    const badSince = createMemoryIo(dir);
    expect(await runCli(['metrics', '--since', 'yesterday-ish'], badSince.io)).toBe(EXIT_USAGE);
  });

  it('drives telemetry status -> enable -> metrics -> disable -> reset and surfaces state in mb doctor via live Daemon UDS', async () => {
    const baseDir = await createTempDir('mb-cli-tel-base-');
    const homeDir = await createTempDir('mb-cli-tel-home-');
    const repoDir = await createTempDir('mb-cli-tel-repo-');
    const runDir = path.join(baseDir, 'run');
    const socketPath = path.join(runDir, 'daemon.sock');

    const nowDate = new Date('2026-12-18T14:00:00.000Z');
    const daemon = new MemoryBoxDaemon({
      vaultDir: path.join(baseDir, 'personal'),
      dbPath: path.join(baseDir, 'index.sqlite'),
      socketPath,
      tokenStorePath: path.join(runDir, 'tokens.json'),
      cacheDir: path.join(baseDir, 'cache'),
      telemetryConfigPath: path.join(baseDir, 'telemetry.json'),
      now: () => nowDate,
    });
    activeDaemons.push(daemon);
    const started = await daemon.start();
    expect(started.ok).toBe(true);

    const cliIssued = await daemon.tokenStore.issueToken({
      client_kind: 'cli',
      user_id: 'usr_renan',
      tenant_id: null,
      allowed_scopes: ['personal'],
    });
    const claudeIssued = await daemon.tokenStore.issueToken({
      client_kind: 'claude-code',
      user_id: 'usr_renan',
      tenant_id: null,
      allowed_scopes: ['personal'],
    });
    expect(cliIssued.ok && claudeIssued.ok).toBe(true);
    if (!cliIssued.ok || !claudeIssued.ok) return;

    const cliTokenPath = path.join(runDir, 'cli.token');
    await fs.writeFile(cliTokenPath, `${cliIssued.value.rawToken}\n`, { mode: 0o600 });

    // 1. Default status -> disabled + mb doctor reports local_telemetry disabled (pass)
    const status1 = createMemoryIo(repoDir);
    expect(
      await runCli(
        ['telemetry', 'status', '--base-dir', baseDir, '--socket', socketPath, '--json'],
        status1.io,
      ),
    ).toBe(EXIT_OK);
    const s1 = JSON.parse(status1.stdout()) as {
      ok: boolean;
      mode: string;
      enabled: boolean;
      local_only: boolean;
      phone_home: boolean;
    };
    expect(s1.ok).toBe(true);
    expect(s1.mode).toBe('daemon-uds');
    expect(s1.enabled).toBe(false);
    expect(s1.local_only).toBe(true);
    expect(s1.phone_home).toBe(false);

    const doc1 = createMemoryIo(repoDir);
    await runCli(['doctor', '--base-dir', baseDir, '--home', homeDir, '--json'], doc1.io);
    const doc1Json = JSON.parse(doc1.stdout()) as {
      checks: Array<{ id: string; status: string; message: string }>;
    };
    const telCheck1 = doc1Json.checks.find((c) => c.id === 'local_telemetry');
    expect(telCheck1).toBeDefined();
    expect(telCheck1?.status).toBe('pass');
    expect(telCheck1?.message).toContain('disabled');

    // 2. Enable via CLI
    const enableOut = createMemoryIo(repoDir);
    expect(
      await runCli(
        [
          'telemetry',
          'enable',
          '--base-dir',
          baseDir,
          '--socket',
          socketPath,
          '--retention-days',
          '14',
        ],
        enableOut.io,
      ),
    ).toBe(EXIT_OK);
    expect(enableOut.stdout()).toContain('ENABLED');
    expect(enableOut.stdout()).toContain('zero phone-home');

    // Doctor now reports enabled (local-only)
    const doc2 = createMemoryIo(repoDir);
    await runCli(['doctor', '--base-dir', baseDir, '--home', homeDir, '--json'], doc2.io);
    const doc2Json = JSON.parse(doc2.stdout()) as {
      checks: Array<{ id: string; status: string; message: string }>;
    };
    const telCheck2 = doc2Json.checks.find((c) => c.id === 'local_telemetry');
    expect(telCheck2?.status).toBe('pass');
    expect(telCheck2?.message).toContain('enabled (local-only');

    // 3. Record real activity via bootstrap + seed near-ceiling & high-conflict events to test alerts
    const bootRes = await callDaemonContextBootstrap(socketPath, claudeIssued.value.rawToken, {
      repo_path: repoDir,
      agent: 'claude-code',
    });
    expect(bootRes.ok).toBe(true);

    const storage = daemon.getStorage()!;
    storage.insertTelemetryEvent({
      event_type: 'bootstrap',
      method: 'context_bootstrap',
      agent: 'codex',
      ok: true,
      duration_ms: 15,
      token_count: 1450, // >= 1425 triggers bootstrap_near_ceiling alert
      created_at: nowDate.toISOString(),
    });
    storage.insertTelemetryEvent({
      event_type: 'sync_run',
      method: 'sync_run',
      client_kind: 'cli',
      ok: true,
      pushed_accepted: 4,
      pushed_conflicts: 2, // 2/6 = 33.3% >= 10% with >= 5 pushes triggers high_sync_conflict_rate
      pushed_already_processed: 1,
      pushed_failed: 0,
      pulled_events: 3,
      created_at: nowDate.toISOString(),
    });

    // 4. mb metrics --since 7d --json
    const metricsJsonIo = createMemoryIo(repoDir);
    expect(
      await runMetricsCommand(
        ['--since', '7d', '--base-dir', baseDir, '--socket', socketPath, '--json'],
        metricsJsonIo.io,
        { now: () => nowDate },
      ),
    ).toBe(EXIT_OK);
    const metricsJson = JSON.parse(metricsJsonIo.stdout()) as {
      ok: boolean;
      mode: string;
      telemetry_enabled: boolean;
      bootstrap_tokens: { overall: { count: number; max: number } };
      sync_conflicts: { conflict_rate: number };
      warnings: Array<{ code: string }>;
    };
    expect(metricsJson.ok).toBe(true);
    expect(metricsJson.mode).toBe('daemon-uds');
    expect(metricsJson.telemetry_enabled).toBe(true);
    expect(metricsJson.bootstrap_tokens.overall.count).toBe(2);
    expect(metricsJson.bootstrap_tokens.overall.max).toBe(1450);
    expect(metricsJson.sync_conflicts.conflict_rate).toBeCloseTo(0.3333, 3);
    expect(metricsJson.warnings.map((w) => w.code)).toContain('bootstrap_near_ceiling');
    expect(metricsJson.warnings.map((w) => w.code)).toContain('high_sync_conflict_rate');

    // Human-readable output includes all 4 sections + Alerts
    const metricsHumanIo = createMemoryIo(repoDir);
    expect(
      await runMetricsCommand(
        ['--since', '7d', '--base-dir', baseDir, '--socket', socketPath],
        metricsHumanIo.io,
        { now: () => nowDate },
      ),
    ).toBe(EXIT_OK);
    const humanOut = metricsHumanIo.stdout();
    expect(humanOut).toContain('1. Bootstrap Token Count');
    expect(humanOut).toContain('2. Daemon RPC Latency');
    expect(humanOut).toContain('3. Sync Conflict Rate');
    expect(humanOut).toContain('4. MemoryReceipt Reuse');
    expect(humanOut).toContain('Alerts:');
    expect(humanOut).toContain('bootstrap_near_ceiling');
    expect(humanOut).toContain('high_sync_conflict_rate');

    // 5. Disable & Reset
    const disableIo = createMemoryIo(repoDir);
    expect(
      await runCli(
        ['telemetry', 'disable', '--base-dir', baseDir, '--socket', socketPath, '--json'],
        disableIo.io,
      ),
    ).toBe(EXIT_OK);
    expect((JSON.parse(disableIo.stdout()) as { enabled: boolean }).enabled).toBe(false);

    const resetIo = createMemoryIo(repoDir);
    expect(
      await runCli(
        ['telemetry', 'reset', '--base-dir', baseDir, '--socket', socketPath, '--json'],
        resetIo.io,
      ),
    ).toBe(EXIT_OK);
    const resetParsed = JSON.parse(resetIo.stdout()) as {
      deleted_events: number;
      receipts_preserved: boolean;
    };
    expect(resetParsed.deleted_events).toBeGreaterThan(0);
    expect(resetParsed.receipts_preserved).toBe(true);
  });
});
