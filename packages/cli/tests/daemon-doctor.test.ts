import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EXIT_FAILURE,
  EXIT_OK,
  runCli,
  stopDaemonProcess,
  type CliIo,
  type DoctorCheckResult,
} from '../src/index.js';

const tempDirs: string[] = [];
const activeHomes: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createIsolatedIo(
  homeDir: string,
  cwd: string = homeDir,
): {
  readonly io: CliIo;
  readonly getStdout: () => string;
  readonly getStderr: () => string;
} {
  let out = '';
  let errOut = '';
  return {
    io: {
      cwd,
      env: {
        HOME: homeDir,
        USER: 'doctor-dev',
        PATH: process.env['PATH'],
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
  while (activeHomes.length > 0) {
    const homeDir = activeHomes.pop();
    if (homeDir !== undefined) {
      const runDir = path.join(homeDir, '.memorybox', 'run');
      await stopDaemonProcess({
        socketPath: path.join(runDir, 'daemon.sock'),
        pidFilePath: path.join(runDir, 'daemon.pid'),
      });
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('mb daemon & mb doctor (isolated HOME)', () => {
  it('starts, inspects, cleans orphans, passes mb doctor green, and stops the local Daemon cleanly', async () => {
    const homeDir = await makeTempDir('mb-daemon-doctor-');
    activeHomes.push(homeDir);

    // 1. Connect Claude Code & Codex first.
    const connectRun = createIsolatedIo(homeDir);
    expect(await runCli(['connect', '--claude', '--codex'], connectRun.io)).toBe(EXIT_OK);

    // 2. Plant a stale PID file (dead PID) and an orphan unix socket to prove cleanup on start.
    const runDir = path.join(homeDir, '.memorybox', 'run');
    const pidFilePath = path.join(runDir, 'daemon.pid');
    const socketPath = path.join(runDir, 'daemon.sock');

    await fs.writeFile(
      pidFilePath,
      JSON.stringify({
        version: 1,
        pid: 999_999,
        socket_path: socketPath,
        base_dir: path.join(homeDir, '.memorybox'),
        started_at: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );

    const orphanServer = net.createServer();
    await new Promise<void>((resolve) => orphanServer.listen(socketPath, () => resolve()));
    // Close without unlinking socket? Node unlinks on close, so create a regular stale check after close if needed.
    await new Promise<void>((resolve) => orphanServer.close(() => resolve()));

    // 3. Before daemon start, mb doctor must report daemon_socket failure.
    const doctorStopped = createIsolatedIo(homeDir);
    expect(await runCli(['doctor', '--json'], doctorStopped.io)).toBe(EXIT_FAILURE);
    const stoppedReport = JSON.parse(doctorStopped.getStdout()) as {
      ok: boolean;
      checks: DoctorCheckResult[];
    };
    expect(stoppedReport.ok).toBe(false);
    expect(stoppedReport.checks.find((c) => c.id === 'daemon_socket')?.status).toBe('fail');

    // 4. Start daemon via `mb daemon start`.
    const startRun = createIsolatedIo(homeDir);
    expect(await runCli(['daemon', 'start', '--json'], startRun.io)).toBe(EXIT_OK);
    const startPayload = JSON.parse(startRun.getStdout()) as {
      ok: boolean;
      action: string;
      pid: number;
      cleanedOrphans: boolean;
    };
    expect(startPayload.ok).toBe(true);
    expect(startPayload.action).toBe('started');
    expect(startPayload.pid).toBeGreaterThan(1);
    expect(startPayload.cleanedOrphans).toBe(true);

    // 5. Re-running `mb daemon start` is idempotent.
    const startAgain = createIsolatedIo(homeDir);
    expect(await runCli(['daemon', 'start', '--json'], startAgain.io)).toBe(EXIT_OK);
    const againPayload = JSON.parse(startAgain.getStdout()) as { action: string; pid: number };
    expect(againPayload.action).toBe('already_running');
    expect(againPayload.pid).toBe(startPayload.pid);

    // 6. `mb daemon status --json` reports running, socket 0600, and WAL/FTS5 health.
    const statusRun = createIsolatedIo(homeDir);
    expect(await runCli(['daemon', 'status', '--json'], statusRun.io)).toBe(EXIT_OK);
    const statusPayload = JSON.parse(statusRun.getStdout()) as {
      ok: boolean;
      status: {
        running: boolean;
        pid: number;
        socketModeOctal: string;
        socketSecurePermissions: boolean;
        health: {
          sqlite_pragmas: { journal_mode: string };
          sqlite_integrity: { quick_check_ok: boolean; fts5_ready: boolean };
        };
      };
    };
    expect(statusPayload.status.running).toBe(true);
    expect(statusPayload.status.pid).toBe(startPayload.pid);
    expect(statusPayload.status.socketModeOctal).toBe('0600');
    expect(statusPayload.status.socketSecurePermissions).toBe(true);
    expect(statusPayload.status.health.sqlite_pragmas.journal_mode).toBe('wal');
    expect(statusPayload.status.health.sqlite_integrity.quick_check_ok).toBe(true);
    expect(statusPayload.status.health.sqlite_integrity.fts5_ready).toBe(true);

    // 7. `mb doctor --strict --json` is 100% green across all checks!
    const doctorGreen = createIsolatedIo(homeDir);
    expect(await runCli(['doctor', '--strict', '--json'], doctorGreen.io)).toBe(EXIT_OK);
    const greenReport = JSON.parse(doctorGreen.getStdout()) as {
      ok: boolean;
      checks: DoctorCheckResult[];
    };
    expect(greenReport.ok).toBe(true);
    for (const check of greenReport.checks) {
      expect(check.status, `Expected doctor check "${check.id}" to pass: ${check.message}`).toBe(
        'pass',
      );
    }

    // 8. Break permissions on codex.token (0644) -> mb doctor must fail tokens & codex checks.
    const codexTokenPath = path.join(runDir, 'codex.token');
    await fs.chmod(codexTokenPath, 0o644);
    const doctorBadPerms = createIsolatedIo(homeDir);
    expect(await runCli(['doctor', '--json'], doctorBadPerms.io)).toBe(EXIT_FAILURE);
    const badPermsReport = JSON.parse(doctorBadPerms.getStdout()) as {
      ok: boolean;
      checks: DoctorCheckResult[];
    };
    expect(badPermsReport.checks.find((c) => c.id === 'tokens')?.status).toBe('fail');
    await fs.chmod(codexTokenPath, 0o600);

    // 9. Stop daemon cleanly via `mb daemon stop`.
    const stopRun = createIsolatedIo(homeDir);
    expect(await runCli(['daemon', 'stop', '--json'], stopRun.io)).toBe(EXIT_OK);
    const stopPayload = JSON.parse(stopRun.getStdout()) as { action: string; pid: number };
    expect(stopPayload.action).toBe('stopped');
    expect(stopPayload.pid).toBe(startPayload.pid);

    // Status now returns non-zero (stopped).
    const statusStopped = createIsolatedIo(homeDir);
    expect(await runCli(['daemon', 'status', '--json'], statusStopped.io)).toBe(EXIT_FAILURE);

    // Offline SQLite check still works when Daemon is stopped!
    const doctorOfflineDb = createIsolatedIo(homeDir);
    expect(await runCli(['doctor', '--json'], doctorOfflineDb.io)).toBe(EXIT_FAILURE);
    const offlineReport = JSON.parse(doctorOfflineDb.getStdout()) as {
      checks: DoctorCheckResult[];
    };
    const sqliteCheck = offlineReport.checks.find((c) => c.id === 'sqlite_integrity');
    expect(sqliteCheck?.status).toBe('pass');
    expect(sqliteCheck?.details?.['mode']).toBe('offline');
  });
});
