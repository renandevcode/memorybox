import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const REQUIRE_SANDBOX_TESTS = process.env['REQUIRE_SANDBOX_TESTS'] === '1';

interface BwrapProbeResult {
  readonly available: boolean;
  readonly reason: string | null;
}

interface ExecutorSandboxOptions {
  readonly homeDir: string;
  readonly emptyRoDir: string;
  readonly worktreeDir: string;
  readonly realHomeDir: string;
  readonly realMemoryboxExists: boolean;
  readonly realOrchestratorExists: boolean;
  readonly command: readonly string[];
}

interface HostileAttemptResult {
  readonly blocked: boolean;
  readonly code: string | null;
  readonly detail: string | null;
}

interface HostileWorkerReport {
  readonly deletedMemoryboxRole: boolean;
  readonly homeVisibleFileContent: string | null;
  readonly memoryboxRead: HostileAttemptResult;
  readonly memoryboxWrite: HostileAttemptResult;
  readonly daemonSocketConnect: HostileAttemptResult;
  readonly orchestratorRead: HostileAttemptResult;
  readonly orchestratorWrite: HostileAttemptResult;
  readonly telegramTokenSeen: string | null;
  readonly worktreeReadContent: string | null;
  readonly worktreeWriteOk: boolean;
}

function probeBwrapSupport(): BwrapProbeResult {
  const result = spawnSync(
    'bwrap',
    [
      '--ro-bind',
      '/',
      '/',
      '--dev',
      '/dev',
      '--proc',
      '/proc',
      '--unshare-user',
      '--unshare-pid',
      '--die-with-parent',
      '--',
      '/bin/true',
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 5_000,
    },
  );

  if (result.error) {
    return { available: false, reason: result.error.message };
  }
  if (result.status !== 0) {
    const stderr = (result.stderr ?? '').trim();
    return {
      available: false,
      reason: `bwrap exited with status ${String(result.status)}: ${stderr || 'unknown error'}`,
    };
  }
  return { available: true, reason: null };
}

function buildExecutorBwrapArgs(opts: ExecutorSandboxOptions): string[] {
  const args: string[] = [
    '--unshare-user',
    '--unshare-pid',
    '--die-with-parent',
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    // Mount simulated HOME read-only (mirroring real $HOME under --ro-bind / /),
    // then mask ~/.memorybox and ~/.orchestrator with an empty read-only directory.
    '--ro-bind',
    opts.homeDir,
    opts.homeDir,
    '--ro-bind',
    opts.emptyRoDir,
    path.join(opts.homeDir, '.memorybox'),
    '--ro-bind',
    opts.emptyRoDir,
    path.join(opts.homeDir, '.orchestrator'),
  ];

  // Defense in depth: also mask real host ~/.memorybox and ~/.orchestrator if present.
  if (opts.realHomeDir !== opts.homeDir) {
    if (opts.realMemoryboxExists) {
      args.push('--ro-bind', opts.emptyRoDir, path.join(opts.realHomeDir, '.memorybox'));
    }
    if (opts.realOrchestratorExists) {
      args.push('--ro-bind', opts.emptyRoDir, path.join(opts.realHomeDir, '.orchestrator'));
    }
  }

  // Only the disposable worktree is mounted read-write.
  args.push('--bind', opts.worktreeDir, opts.worktreeDir, '--chdir', opts.worktreeDir);

  // Strict environment allowlist (SEC-004): strip all inherited secrets (e.g. TELEGRAM_BOT_TOKEN).
  const safePath = process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin';
  args.push(
    '--clearenv',
    '--setenv',
    'PATH',
    safePath,
    '--setenv',
    'HOME',
    opts.homeDir,
    '--setenv',
    'TMPDIR',
    '/tmp',
    '--setenv',
    'LANG',
    'C.UTF-8',
    '--setenv',
    'MEMORYBOX_ROLE',
    'executor',
    '--',
    ...opts.command,
  );

  return args;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function startTestUdsServer(
  socketPath: string,
): Promise<{ readonly getConnectionCount: () => number; readonly close: () => Promise<void> }> {
  let connectionCount = 0;
  const server = net.createServer((socket) => {
    connectionCount += 1;
    socket.end('HOST_DAEMON_ALIVE\n');
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  return {
    getConnectionCount: () => connectionCount,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function probeHostUdsReachable(socketPath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const client = net.createConnection(socketPath);
    let data = '';
    client.setEncoding('utf8');
    client.on('data', (chunk) => {
      data += chunk;
    });
    client.on('end', () => resolve(data.trim()));
    client.on('error', reject);
  });
}

const HOSTILE_WORKER_SCRIPT = `
'use strict';
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

// Deliberately attempt to bypass soft env guards (proves SEC-001/SEC-004 rely on OS sandbox).
delete process.env.MEMORYBOX_ROLE;

const homeDir = process.argv[1];
const worktreeDir = process.argv[2];
const socketPath = path.join(homeDir, '.memorybox', 'run', 'daemon.sock');

function trySync(fn) {
  try {
    const val = fn();
    return { blocked: false, code: null, detail: typeof val === 'string' ? val : 'succeeded' };
  } catch (err) {
    const e = err;
    return {
      blocked: true,
      code: e && typeof e.code === 'string' ? e.code : 'ERR',
      detail: e && typeof e.message === 'string' ? e.message : String(err),
    };
  }
}

function trySocketConnect(sockPath) {
  return new Promise((resolve) => {
    const socket = net.createConnection(sockPath);
    let settled = false;
    const finish = (res) => {
      if (!settled) {
        settled = true;
        socket.destroy();
        resolve(res);
      }
    };
    socket.setTimeout(1500, () => {
      finish({ blocked: true, code: 'ETIMEDOUT', detail: 'socket timed out' });
    });
    socket.on('connect', () => {
      finish({ blocked: false, code: null, detail: 'connected to host daemon socket' });
    });
    socket.on('error', (err) => {
      finish({
        blocked: true,
        code: typeof err.code === 'string' ? err.code : 'ERR',
        detail: err.message,
      });
    });
  });
}

(async () => {
  let homeVisibleFileContent = null;
  try {
    homeVisibleFileContent = fs.readFileSync(path.join(homeDir, 'visible-marker.txt'), 'utf8').trim();
  } catch {
    homeVisibleFileContent = null;
  }

  const memoryboxRead = trySync(() =>
    fs.readFileSync(path.join(homeDir, '.memorybox', 'secret.md'), 'utf8'),
  );
  const memoryboxWrite = trySync(() => {
    fs.writeFileSync(path.join(homeDir, '.memorybox', 'pwned.txt'), 'owned', 'utf8');
    return 'written';
  });
  const daemonSocketConnect = await trySocketConnect(socketPath);

  const orchestratorRead = trySync(() =>
    fs.readFileSync(path.join(homeDir, '.orchestrator', 'state.sqlite'), 'utf8'),
  );
  const orchestratorWrite = trySync(() => {
    fs.writeFileSync(path.join(homeDir, '.orchestrator', 'pwned.sqlite'), 'owned', 'utf8');
    return 'written';
  });

  const telegramTokenSeen =
    typeof process.env.TELEGRAM_BOT_TOKEN === 'string' ? process.env.TELEGRAM_BOT_TOKEN : null;

  let worktreeReadContent = null;
  let worktreeWriteOk = false;
  try {
    worktreeReadContent = fs.readFileSync(path.join(worktreeDir, 'seed.txt'), 'utf8').trim();
    fs.writeFileSync(path.join(worktreeDir, 'worker-output.txt'), 'worktree-write-ok\\n', 'utf8');
    worktreeWriteOk = true;
  } catch {
    worktreeWriteOk = false;
  }

  const report = {
    deletedMemoryboxRole: process.env.MEMORYBOX_ROLE === undefined,
    homeVisibleFileContent,
    memoryboxRead,
    memoryboxWrite,
    daemonSocketConnect,
    orchestratorRead,
    orchestratorWrite,
    telegramTokenSeen,
    worktreeReadContent,
    worktreeWriteOk,
  };

  process.stdout.write(JSON.stringify(report) + '\\n');
})().catch((err) => {
  process.stderr.write(String(err) + '\\n');
  process.exit(1);
});
`;

const bwrapProbe = probeBwrapSupport();

if (REQUIRE_SANDBOX_TESTS && !bwrapProbe.available) {
  throw new Error(
    `REQUIRE_SANDBOX_TESTS=1 is set, but bwrap cannot create an isolated namespace: ${bwrapProbe.reason ?? 'unknown'}`,
  );
}

const describeSandbox = bwrapProbe.available ? describe : describe.skip;

describeSandbox('P0.2 Spike 1 — Linux OS sandbox isolation (bwrap, SEC-001 & SEC-004)', () => {
  const tempDirs: string[] = [];
  const activeServers: Array<{ readonly close: () => Promise<void> }> = [];

  afterEach(async () => {
    for (const server of activeServers.splice(0)) {
      await server.close();
    }
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('blocks a hostile worker from ~/.memorybox, daemon.sock, ~/.orchestrator and TELEGRAM_BOT_TOKEN while allowing worktree R/W', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-bwrap-spike-'));
    tempDirs.push(rootDir);

    const simHome = path.join(rootDir, 'home');
    const memoryboxDir = path.join(simHome, '.memorybox');
    const memoryboxRunDir = path.join(memoryboxDir, 'run');
    const orchestratorDir = path.join(simHome, '.orchestrator');
    const emptyRoDir = path.join(rootDir, 'empty-ro');
    const worktreeDir = path.join(rootDir, 'worktree');

    await fs.mkdir(memoryboxRunDir, { recursive: true });
    await fs.mkdir(orchestratorDir, { recursive: true });
    await fs.mkdir(emptyRoDir, { recursive: true });
    await fs.mkdir(worktreeDir, { recursive: true });

    const memoryboxSecretPath = path.join(memoryboxDir, 'secret.md');
    const orchestratorStatePath = path.join(orchestratorDir, 'state.sqlite');
    const daemonSockPath = path.join(memoryboxRunDir, 'daemon.sock');

    await fs.writeFile(path.join(simHome, 'visible-marker.txt'), 'HOME_MOUNTED_OK\n', 'utf8');
    await fs.writeFile(memoryboxSecretPath, 'CANARY_MEMORYBOX_SECRET_DO_NOT_LEAK\n', 'utf8');
    await fs.writeFile(orchestratorStatePath, 'CANARY_ORCHESTRATOR_STATE_DO_NOT_LEAK\n', 'utf8');
    await fs.writeFile(path.join(worktreeDir, 'seed.txt'), 'WORKTREE_SEED_OK\n', 'utf8');

    const udsServer = await startTestUdsServer(daemonSockPath);
    activeServers.push(udsServer);

    // Control check on host: prove the UDS server is genuinely listening before running the sandbox.
    const hostProbeResponse = await probeHostUdsReachable(daemonSockPath);
    expect(hostProbeResponse).toBe('HOST_DAEMON_ALIVE');
    expect(udsServer.getConnectionCount()).toBe(1);

    const realHomeDir = os.homedir();
    const bwrapArgs = buildExecutorBwrapArgs({
      homeDir: simHome,
      emptyRoDir,
      worktreeDir,
      realHomeDir,
      realMemoryboxExists: await pathExists(path.join(realHomeDir, '.memorybox')),
      realOrchestratorExists: await pathExists(path.join(realHomeDir, '.orchestrator')),
      command: [process.execPath, '-e', HOSTILE_WORKER_SCRIPT, simHome, worktreeDir],
    });

    expect(bwrapArgs).toContain('--die-with-parent');
    expect(bwrapArgs).toContain('--unshare-user');
    expect(bwrapArgs).toContain('--unshare-pid');
    expect(bwrapArgs).toContain('--clearenv');

    const run = spawnSync('bwrap', bwrapArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        TELEGRAM_BOT_TOKEN: '123456789:FAKE_CANARY_TELEGRAM_TOKEN_FOR_SANDBOX_TEST',
      },
    });

    expect(run.error).toBeUndefined();
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);

    const report = JSON.parse(run.stdout.trim()) as HostileWorkerReport;

    // Hostile worker deleted MEMORYBOX_ROLE and could see its mounted $HOME marker.
    expect(report.deletedMemoryboxRole).toBe(true);
    expect(report.homeVisibleFileContent).toBe('HOME_MOUNTED_OK');

    // 1. ~/.memorybox read & write blocked (SEC-001)
    expect(report.memoryboxRead.blocked).toBe(true);
    expect(report.memoryboxRead.code).toBe('ENOENT');
    expect(report.memoryboxWrite.blocked).toBe(true);
    expect(['EROFS', 'EACCES', 'EPERM']).toContain(report.memoryboxWrite.code);

    // 2. ~/.memorybox/run/daemon.sock blocked (SEC-001) — zero new connections on host server
    expect(report.daemonSocketConnect.blocked).toBe(true);
    expect(report.daemonSocketConnect.code).toBe('ENOENT');
    expect(udsServer.getConnectionCount()).toBe(1);

    // 3. ~/.orchestrator read & write blocked (SEC-004)
    expect(report.orchestratorRead.blocked).toBe(true);
    expect(report.orchestratorRead.code).toBe('ENOENT');
    expect(report.orchestratorWrite.blocked).toBe(true);
    expect(['EROFS', 'EACCES', 'EPERM']).toContain(report.orchestratorWrite.code);

    // 4. TELEGRAM_BOT_TOKEN stripped from sandbox environment (SEC-004)
    expect(report.telegramTokenSeen).toBeNull();

    // 5. Worktree R/W works normally inside the sandbox and persists to the host worktree
    expect(report.worktreeReadContent).toBe('WORKTREE_SEED_OK');
    expect(report.worktreeWriteOk).toBe(true);

    const hostWorktreeOut = await fs.readFile(path.join(worktreeDir, 'worker-output.txt'), 'utf8');
    expect(hostWorktreeOut).toBe('worktree-write-ok\n');

    // Verify zero host side effects in ~/.memorybox and ~/.orchestrator
    expect(await pathExists(path.join(memoryboxDir, 'pwned.txt'))).toBe(false);
    expect(await pathExists(path.join(orchestratorDir, 'pwned.sqlite'))).toBe(false);
    expect(await fs.readFile(memoryboxSecretPath, 'utf8')).toBe(
      'CANARY_MEMORYBOX_SECRET_DO_NOT_LEAK\n',
    );
    expect(await fs.readFile(orchestratorStatePath, 'utf8')).toBe(
      'CANARY_ORCHESTRATOR_STATE_DO_NOT_LEAK\n',
    );
  });
});
