import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ForbiddenSandboxEnvError,
  ProcessSupervisor,
  buildExecutorSandboxCommand,
  computeClockDelta,
  parseProcStat,
  readClockSample,
  readProcessIdentity,
} from '../src/index.js';

describe('@memorybox/orch-runtime primitives', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('builds bwrap command with --unshare-user, --unshare-pid, --die-with-parent, --clearenv, MEMORYBOX_ROLE=executor and rejects TELEGRAM_BOT_TOKEN', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-rt-sbx-'));
    tempDirs.push(dir);
    const worktreeDir = path.join(dir, 'wt');
    const emptyRoDir = path.join(dir, 'empty');
    const fakeHome = path.join(dir, 'home');
    await fs.mkdir(path.join(fakeHome, '.memorybox'), { recursive: true });
    await fs.mkdir(path.join(fakeHome, '.orchestrator'), { recursive: true });
    await fs.mkdir(worktreeDir, { recursive: true });

    const cmd = buildExecutorSandboxCommand({
      worktreeDir,
      emptyRoDir,
      homeDir: fakeHome,
      command: ['echo', 'hello'],
    });

    expect(cmd.executable).toBe('bwrap');
    expect(cmd.argv).toContain('--unshare-user');
    expect(cmd.argv).toContain('--unshare-pid');
    expect(cmd.argv).toContain('--die-with-parent');
    expect(cmd.argv).toContain('--clearenv');
    expect(cmd.argv).toContain('MEMORYBOX_ROLE');
    expect(cmd.argv).toContain('executor');
    expect(cmd.argv).toContain(path.join(fakeHome, '.memorybox'));
    expect(cmd.argv).toContain(path.join(fakeHome, '.orchestrator'));

    expect(() =>
      buildExecutorSandboxCommand({
        worktreeDir,
        emptyRoDir,
        homeDir: fakeHome,
        command: ['echo', 'hello'],
        allowlistedEnv: { TELEGRAM_BOT_TOKEN: '123:secret' },
      }),
    ).toThrow(ForbiddenSandboxEnvError);
  });

  it('reads CLOCK_BOOTTIME sample, detects synthetic host suspend, and parses /proc/<pid>/stat with spaces/parens', () => {
    const sample = readClockSample();
    expect(sample.monotonicMs).toBeGreaterThan(0);

    const delta = computeClockDelta(
      { monotonicMs: 1000, boottimeMs: 1000, hasLinuxBoottime: true },
      { monotonicMs: 1500, boottimeMs: 8500, hasLinuxBoottime: true },
    );
    expect(delta.suspendDetected).toBe(true);
    expect(delta.suspendedMs).toBe(7000);
    expect(delta.wallElapsedMs).toBe(7500);

    // Process comm containing spaces and parentheses
    const statLine =
      '4242 (my (weird) proc) S 1 4242 4242 0 -1 4194304 100 0 0 0 1 2 0 0 20 0 1 0 9876543 1000 100 18446744073709551615';
    const parsed = parseProcStat(statLine, 4242);
    expect(parsed).toEqual({ pid: 4242, pgid: 4242, procStartTime: '9876543', state: 'S' });

    const selfId = readProcessIdentity(process.pid);
    expect(selfId?.pid).toBe(process.pid);
    expect(selfId?.procStartTime).not.toBeNull();
  });

  it('supervises process with idle timeout, kills process group, and redacts secrets in artifact logs', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-rt-sup-'));
    tempDirs.push(dir);
    const artifactDir = path.join(dir, 'artifacts');

    const supervisor = new ProcessSupervisor();
    const fakeToken = `ghp_${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}`;

    const okRes = await supervisor.run({
      executable: process.execPath,
      argv: ['-e', `console.log("token=" + ${JSON.stringify(fakeToken)})`],
      cwd: dir,
      env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' },
      wallTimeoutMs: 5_000,
      idleTimeoutMs: 2_000,
      artifactDir,
    });

    expect(okRes.exitReason).toBe('EXITED');
    expect(okRes.exitCode).toBe(0);
    expect(okRes.stdoutRedacted).not.toContain(fakeToken);
    const savedLog = await fs.readFile(okRes.stdoutPath!, 'utf8');
    expect(savedLog).not.toContain(fakeToken);

    const idleRes = await supervisor.run({
      executable: process.execPath,
      argv: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: dir,
      env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' },
      wallTimeoutMs: 5_000,
      idleTimeoutMs: 150,
      killGraceMs: 200,
    });
    expect(idleRes.exitReason).toBe('TIMEOUT_IDLE');
  });
});
