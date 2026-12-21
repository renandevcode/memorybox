import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT_OK, runCli, runHookCommand, type CliIo } from '../src/index.js';

const tempDirs: string[] = [];
const activeServers: net.Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startSpyUdsServer(socketPath: string): Promise<{
  readonly server: net.Server;
  readonly getConnectionCount: () => number;
}> {
  let connectionCount = 0;
  const server = net.createServer((socket) => {
    connectionCount += 1;
    socket.destroy();
  });
  activeServers.push(server);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  return {
    server,
    getConnectionCount: () => connectionCount,
  };
}

async function listTreeRelative(rootDir: string): Promise<string[]> {
  const results: string[] = [];
  async function walk(current: string): Promise<void> {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      results.push(path.relative(rootDir, fullPath));
      if (entry.isDirectory()) {
        await walk(fullPath);
      }
    }
  }
  await walk(rootDir);
  return results.sort();
}

function execCliBin(
  cliBinPath: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [cliBinPath, ...args],
      {
        encoding: 'utf8',
        env,
        timeout: 5_000,
      },
      (error, stdout, stderr) => {
        if (error !== null && typeof error.code !== 'number') {
          reject(error);
          return;
        }
        resolve({
          code: error === null ? 0 : (error.code as number),
          stdout,
          stderr,
        });
      },
    );
  });
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server !== undefined) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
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

describe('SEC-001: MEMORYBOX_ROLE=executor hook guard', () => {
  const agents = ['claude-code', 'codex', 'antigravity'] as const;
  const events = ['session-start', 'stop'] as const;

  it('returns immediately in no-op (exit 0, zero stdin/UDS/disk I/O) via runHookCommand and runCli for all agents', async () => {
    const workDir = await makeTempDir('mb-exec-guard-');
    const baseDir = path.join(workDir, 'memorybox');
    const runDir = path.join(baseDir, 'run');
    const repoDir = path.join(workDir, 'repo');
    await fs.mkdir(runDir, { recursive: true });
    await fs.mkdir(repoDir, { recursive: true });

    const socketPath = path.join(runDir, 'daemon.sock');
    const spyServer = await startSpyUdsServer(socketPath);
    const treeBefore = await listTreeRelative(workDir);

    for (const agent of agents) {
      for (const event of events) {
        let stdout = '';
        let stderr = '';
        let stdinCalled = false;

        const io: CliIo = {
          cwd: repoDir,
          env: {
            HOME: workDir,
            MEMORYBOX_ROLE: 'executor',
          },
          stdout: (text: string) => {
            stdout += text;
          },
          stderr: (text: string) => {
            stderr += text;
          },
          readStdin: async () => {
            stdinCalled = true;
            return JSON.stringify({ cwd: repoDir });
          },
        };

        const directCode = await runHookCommand(
          [event, '--agent', agent, '--base-dir', baseDir, '--socket', socketPath],
          io,
        );
        expect(directCode, `direct ${agent}/${event}`).toBe(EXIT_OK);
        expect(stdout).toBe('');
        expect(stderr).toBe('');
        expect(stdinCalled).toBe(false);

        const cliCode = await runCli(
          ['hook', event, '--agent', agent, '--base-dir', baseDir, '--socket', socketPath],
          io,
        );
        expect(cliCode, `cli ${agent}/${event}`).toBe(EXIT_OK);
        expect(stdout).toBe('');
        expect(stderr).toBe('');
        expect(stdinCalled).toBe(false);
      }
    }

    expect(spyServer.getConnectionCount()).toBe(0);
    expect(await listTreeRelative(workDir)).toEqual(treeBefore);
  });

  it('exits 0 with zero UDS connections and zero disk writes when invoked as compiled CLI binary', async () => {
    const currentFile = fileURLToPath(import.meta.url);
    const cliBinPath = path.resolve(path.dirname(currentFile), '../dist/bin.js');

    const workDir = await makeTempDir('mb-exec-bin-guard-');
    const baseDir = path.join(workDir, 'memorybox');
    const runDir = path.join(baseDir, 'run');
    const repoDir = path.join(workDir, 'repo');
    await fs.mkdir(runDir, { recursive: true });
    await fs.mkdir(repoDir, { recursive: true });

    const socketPath = path.join(runDir, 'daemon.sock');
    const spyServer = await startSpyUdsServer(socketPath);
    const treeBefore = await listTreeRelative(workDir);

    for (const agent of agents) {
      for (const event of events) {
        const result = await execCliBin(
          cliBinPath,
          ['hook', event, '--agent', agent, '--base-dir', baseDir, '--socket', socketPath],
          {
            PATH: process.env['PATH'],
            HOME: workDir,
            MEMORYBOX_ROLE: 'executor',
          },
        );
        expect(result.code, `bin ${agent}/${event}`).toBe(0);
        expect(result.stdout).toBe('');
        expect(result.stderr).toBe('');
      }
    }

    expect(spyServer.getConnectionCount()).toBe(0);
    expect(await listTreeRelative(workDir)).toEqual(treeBefore);
  });
});
