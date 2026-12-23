import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isSameProcess, readProcessIdentity } from './proc-identity.js';

export type DaemonStatus =
  | { readonly state: 'stopped' }
  | { readonly state: 'starting' }
  | { readonly state: 'running'; readonly pid: number; readonly startTime: string };

function lockFile(home: string): number {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  return fs.openSync(
    path.join(home, 'daemon.lock'),
    fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW,
    0o600,
  );
}

export function tryExclusiveFileLock(fd: number): boolean {
  // flock locks the open file description inherited as fd 0. The lock survives the
  // utility's exit and the kernel releases it when this process closes its fd or dies.
  const result = spawnSync('flock', ['--exclusive', '--nonblock', '0'], {
    stdio: [fd, 'ignore', 'pipe'],
  });
  if (result.status === 0) return true;
  if (result.status === 1 && result.stderr.length === 0) return false;
  throw result.error ?? new Error('Could not acquire Linux flock for Orchestrator lock');
}

export function acquireDaemonLock(
  home: string,
  ready = true,
): {
  readonly markReady: () => void;
  readonly release: () => void;
} {
  const fd = lockFile(home);
  try {
    if (!tryExclusiveFileLock(fd))
      throw new Error('An Orchestrator process already owns daemon.lock');
    const startTime = readProcessIdentity(process.pid)?.procStartTime;
    if (!startTime) throw new Error('Cannot verify daemon PID start time');
    const publish = (isReady: boolean) => {
      fs.ftruncateSync(fd, 0);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, startTime, ready: isReady }), 0, 'utf8');
    };
    publish(ready);
    return {
      markReady: () => publish(true),
      release: () => {
        try {
          fs.ftruncateSync(fd, 0);
        } finally {
          fs.closeSync(fd);
        }
      },
    };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

export function daemonStatus(home: string): DaemonStatus {
  const fd = lockFile(home);
  try {
    if (tryExclusiveFileLock(fd)) return { state: 'stopped' };
    let data: unknown;
    try {
      data = JSON.parse(fs.readFileSync(fd, 'utf8'));
    } catch (error) {
      if (error instanceof SyntaxError) return { state: 'starting' };
      throw error;
    }
    if (
      data !== null &&
      typeof data === 'object' &&
      'pid' in data &&
      'startTime' in data &&
      'ready' in data &&
      data.ready === true &&
      typeof data.pid === 'number' &&
      typeof data.startTime === 'string' &&
      isSameProcess(data.pid, data.startTime)
    ) {
      return { state: 'running', pid: data.pid, startTime: data.startTime };
    }
    return { state: 'starting' };
  } finally {
    fs.closeSync(fd);
  }
}
