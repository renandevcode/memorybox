import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  IsoUtcDatetimeSchema,
  err,
  ok,
  type DaemonHealthOutput,
  type Result,
} from '@memorybox/core';
import { z } from 'zod';
import { callDaemonHealth, isDaemonSocketActive } from '../uds-client.js';

export const PidFileSchema = z.object({
  version: z.literal(1),
  pid: z.number().int().positive(),
  socket_path: z.string().min(1),
  base_dir: z.string().min(1),
  started_at: IsoUtcDatetimeSchema,
});
export type PidFileRecord = z.infer<typeof PidFileSchema>;

export interface DaemonProcessError {
  readonly code:
    | 'DAEMON_BIN_MISSING'
    | 'DAEMON_SPAWN_FAILED'
    | 'DAEMON_START_TIMEOUT'
    | 'DAEMON_STOP_TIMEOUT'
    | 'DAEMON_STOP_ERROR';
  readonly message: string;
}

export interface DaemonStatusInfo {
  readonly running: boolean;
  readonly pid: number | null;
  readonly pidAlive: boolean;
  readonly pidFilePath: string;
  readonly pidFileStale: boolean;
  readonly socketPath: string;
  readonly socketExists: boolean;
  readonly socketIsUnixSocket: boolean;
  readonly socketModeOctal: string | null;
  readonly socketSecurePermissions: boolean;
  readonly socketActive: boolean;
  readonly health: DaemonHealthOutput | null;
  readonly healthError: string | null;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

export async function readPidFile(pidFilePath: string): Promise<PidFileRecord | null> {
  try {
    const raw = (await fs.readFile(pidFilePath, 'utf8')).trim();
    if (raw.length === 0) {
      return null;
    }
    const parsedJson = JSON.parse(raw) as unknown;
    const parsed = PidFileSchema.safeParse(parsedJson);
    if (parsed.success) {
      return parsed.data;
    }
    return null;
  } catch {
    return null;
  }
}

async function unlinkIfExists(filePath: string): Promise<boolean> {
  try {
    await fs.unlink(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readLogTail(logFilePath: string, maxChars = 600): Promise<string> {
  try {
    const raw = await fs.readFile(logFilePath, 'utf8');
    const trimmed = raw.trim();
    if (trimmed.length <= maxChars) {
      return trimmed;
    }
    return trimmed.slice(-maxChars);
  } catch {
    return '';
  }
}

export async function getDaemonStatus(options: {
  readonly socketPath: string;
  readonly pidFilePath: string;
  readonly cliToken?: string | null;
}): Promise<DaemonStatusInfo> {
  const pidRecord = await readPidFile(options.pidFilePath);
  const pidFromFile = pidRecord?.pid ?? null;
  const pidAlive = pidFromFile !== null && isProcessAlive(pidFromFile);

  let socketExists = false;
  let socketIsUnixSocket = false;
  let socketModeOctal: string | null = null;
  let socketSecurePermissions = false;

  try {
    const stat = await fs.lstat(options.socketPath);
    socketExists = true;
    socketIsUnixSocket = stat.isSocket();
    const mode = stat.mode & 0o777;
    socketModeOctal = mode.toString(8).padStart(4, '0');
    socketSecurePermissions = process.platform === 'win32' || mode === 0o600;
  } catch {
    socketExists = false;
  }

  const socketActive =
    socketExists && socketIsUnixSocket && (await isDaemonSocketActive(options.socketPath));

  let health: DaemonHealthOutput | null = null;
  let healthError: string | null = null;

  if (socketActive && options.cliToken !== undefined && options.cliToken !== null) {
    const healthResult = await callDaemonHealth(options.socketPath, options.cliToken);
    if (healthResult.ok) {
      health = healthResult.value;
    } else {
      healthError = healthResult.error.message;
    }
  }

  const effectivePid = health?.pid ?? (pidAlive ? pidFromFile : null);
  const running = socketActive;
  const pidFileStale = pidFromFile !== null && !pidAlive && !socketActive;

  return {
    running,
    pid: effectivePid,
    pidAlive: effectivePid !== null ? isProcessAlive(effectivePid) : false,
    pidFilePath: options.pidFilePath,
    pidFileStale,
    socketPath: options.socketPath,
    socketExists,
    socketIsUnixSocket,
    socketModeOctal,
    socketSecurePermissions,
    socketActive,
    health,
    healthError,
  };
}

export interface StartDaemonOptions {
  readonly baseDir: string;
  readonly vaultDir: string;
  readonly dbPath: string;
  readonly socketPath: string;
  readonly tokenStorePath: string;
  readonly pidFilePath: string;
  readonly logFilePath: string;
  readonly nodeBin: string;
  readonly daemonBin: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
}

export interface StartDaemonResult {
  readonly action: 'started' | 'already_running';
  readonly pid: number | null;
  readonly socketPath: string;
  readonly pidFilePath: string;
  readonly logFilePath: string;
  readonly cleanedOrphans: boolean;
}

export async function startDaemonProcess(
  options: StartDaemonOptions,
): Promise<Result<StartDaemonResult, DaemonProcessError>> {
  const timeoutMs = options.timeoutMs ?? 5_000;

  if (await isDaemonSocketActive(options.socketPath)) {
    const existingPid = await readPidFile(options.pidFilePath);
    return ok({
      action: 'already_running',
      pid: existingPid?.pid ?? null,
      socketPath: options.socketPath,
      pidFilePath: options.pidFilePath,
      logFilePath: options.logFilePath,
      cleanedOrphans: false,
    });
  }

  try {
    await fs.access(options.daemonBin);
  } catch {
    return err({
      code: 'DAEMON_BIN_MISSING',
      message: `Daemon entrypoint not found at "${options.daemonBin}". Run "pnpm build" first.`,
    });
  }

  const runDir = path.dirname(options.socketPath);
  try {
    await fs.mkdir(runDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      await fs.chmod(runDir, 0o700);
    }
  } catch (cause) {
    return err({
      code: 'DAEMON_SPAWN_FAILED',
      message: `Failed to prepare run directory "${runDir}": ${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }

  // Clean up stale PID file and orphan socket if the previous daemon died unexpectedly.
  let cleanedOrphans = false;
  const stalePid = await readPidFile(options.pidFilePath);
  if (stalePid !== null && !isProcessAlive(stalePid.pid)) {
    if (await unlinkIfExists(options.pidFilePath)) {
      cleanedOrphans = true;
    }
  }
  try {
    const stat = await fs.lstat(options.socketPath);
    if (stat.isSocket()) {
      if (await unlinkIfExists(options.socketPath)) {
        cleanedOrphans = true;
      }
    }
  } catch {
    // Socket does not exist.
  }

  let logHandle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    await fs.mkdir(path.dirname(options.logFilePath), { recursive: true, mode: 0o700 });
    logHandle = await fs.open(options.logFilePath, 'a', 0o600);
    if (process.platform !== 'win32') {
      await fs.chmod(options.logFilePath, 0o600);
    }

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...options.env,
      MEMORYBOX_HOME: options.baseDir,
      MEMORYBOX_VAULT_DIR: options.vaultDir,
      MEMORYBOX_DB_PATH: options.dbPath,
      MEMORYBOX_SOCKET_PATH: options.socketPath,
      MEMORYBOX_TOKEN_STORE_PATH: options.tokenStorePath,
      MEMORYBOX_PID_FILE: options.pidFilePath,
    };

    const child = spawn(options.nodeBin, [options.daemonBin], {
      detached: true,
      stdio: ['ignore', logHandle.fd, logHandle.fd],
      env: childEnv,
    });

    let spawnError: Error | null = null;
    let exitedEarlyCode: number | null = null;
    let exitedEarlySignal: NodeJS.Signals | null = null;

    child.once('error', (error) => {
      spawnError = error;
    });
    child.once('exit', (code, signal) => {
      exitedEarlyCode = code;
      exitedEarlySignal = signal;
    });

    const childPid = child.pid ?? null;
    child.unref();

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (spawnError !== null) {
        return err({
          code: 'DAEMON_SPAWN_FAILED',
          message: `Failed to spawn daemon process: ${(spawnError as Error).message}`,
        });
      }

      if (exitedEarlyCode !== null || exitedEarlySignal !== null) {
        const tail = await readLogTail(options.logFilePath);
        return err({
          code: 'DAEMON_SPAWN_FAILED',
          message: `Daemon process exited immediately (code=${String(exitedEarlyCode)}, signal=${String(exitedEarlySignal)})${tail.length > 0 ? `\n${tail}` : ''}`,
        });
      }

      if (await isDaemonSocketActive(options.socketPath, 150)) {
        const recorded = await readPidFile(options.pidFilePath);
        if (recorded !== null && (childPid === null || recorded.pid === childPid)) {
          return ok({
            action: 'started',
            pid: recorded.pid,
            socketPath: options.socketPath,
            pidFilePath: options.pidFilePath,
            logFilePath: options.logFilePath,
            cleanedOrphans,
          });
        }
      }

      await sleep(40);
    }

    const tail = await readLogTail(options.logFilePath);
    return err({
      code: 'DAEMON_START_TIMEOUT',
      message: `Timed out after ${timeoutMs}ms waiting for daemon socket "${options.socketPath}"${tail.length > 0 ? `\n${tail}` : ''}`,
    });
  } catch (cause) {
    return err({
      code: 'DAEMON_SPAWN_FAILED',
      message: `Failed to launch daemon: ${cause instanceof Error ? cause.message : String(cause)}`,
    });
  } finally {
    if (logHandle !== null) {
      await logHandle.close();
    }
  }
}

export interface StopDaemonResult {
  readonly action: 'stopped' | 'already_stopped';
  readonly pid: number | null;
  readonly cleanedOrphans: boolean;
}

export async function stopDaemonProcess(options: {
  readonly socketPath: string;
  readonly pidFilePath: string;
  readonly cliToken?: string | null;
  readonly timeoutMs?: number;
}): Promise<Result<StopDaemonResult, DaemonProcessError>> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const status = await getDaemonStatus({
    socketPath: options.socketPath,
    pidFilePath: options.pidFilePath,
    cliToken: options.cliToken,
  });

  if (!status.running && !status.pidAlive) {
    let cleanedOrphans = false;
    if (await unlinkIfExists(options.pidFilePath)) {
      cleanedOrphans = true;
    }
    if (status.socketExists && status.socketIsUnixSocket) {
      if (await unlinkIfExists(options.socketPath)) {
        cleanedOrphans = true;
      }
    }
    return ok({
      action: 'already_stopped',
      pid: null,
      cleanedOrphans,
    });
  }

  const targetPid = status.pid;
  if (targetPid === null || targetPid <= 1 || targetPid === process.pid) {
    return err({
      code: 'DAEMON_STOP_ERROR',
      message: `Daemon socket "${options.socketPath}" is active but PID could not be determined safely. Provide a valid CLI token or check "${options.pidFilePath}".`,
    });
  }

  try {
    process.kill(targetPid, 'SIGTERM');
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code !== 'ESRCH') {
      return err({
        code: 'DAEMON_STOP_ERROR',
        message: `Failed to send SIGTERM to daemon pid ${targetPid}: ${cause instanceof Error ? cause.message : String(cause)}`,
      });
    }
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const stillAlive = isProcessAlive(targetPid);
    const stillListening = await isDaemonSocketActive(options.socketPath, 100);
    if (!stillAlive && !stillListening) {
      await unlinkIfExists(options.pidFilePath);
      if (await isSocketFilePresent(options.socketPath)) {
        await unlinkIfExists(options.socketPath);
      }
      return ok({
        action: 'stopped',
        pid: targetPid,
        cleanedOrphans: false,
      });
    }
    await sleep(40);
  }

  return err({
    code: 'DAEMON_STOP_TIMEOUT',
    message: `Timed out after ${timeoutMs}ms waiting for daemon pid ${targetPid} to stop`,
  });
}

async function isSocketFilePresent(socketPath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(socketPath);
    return stat.isSocket();
  } catch {
    return false;
  }
}
