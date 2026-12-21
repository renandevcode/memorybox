import * as fs from 'node:fs';

export interface ProcessIdentity {
  readonly pid: number;
  readonly pgid: number;
  readonly procStartTime: string | null;
  readonly state?: string;
}

const DEAD_PROC_STATES = new Set(['Z', 'X', 'x']);

/**
 * Parses Linux `/proc/<pid>/stat` safely even when process `comm` contains spaces or parentheses.
 * Field 3 (1-indexed) = `state`, Field 5 = `pgrp`, Field 22 = `starttime` in clock ticks since boot.
 */
export function parseProcStat(statContent: string, pid: number): ProcessIdentity | null {
  const closeParenIdx = statContent.lastIndexOf(')');
  if (closeParenIdx === -1) {
    return null;
  }
  const rest = statContent.slice(closeParenIdx + 1).trim();
  const fields = rest.split(/\s+/);
  // After `)` the first token is field 3 (`state`), so index = fieldNumber - 3.
  const state = fields[0]; // field 3
  const pgrpStr = fields[2]; // field 5
  const startTimeStr = fields[19]; // field 22
  if (state === undefined || pgrpStr === undefined || startTimeStr === undefined) {
    return null;
  }
  const pgid = Number.parseInt(pgrpStr, 10);
  if (Number.isNaN(pgid)) {
    return null;
  }
  return {
    pid,
    pgid,
    procStartTime: startTimeStr,
    state,
  };
}

export function readProcessIdentity(pid: number): ProcessIdentity | null {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  if (process.platform === 'linux') {
    try {
      const content = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      return parseProcStat(content, pid);
    } catch {
      return null;
    }
  }

  try {
    process.kill(pid, 0);
    return { pid, pgid: pid, procStartTime: null };
  } catch {
    return null;
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  if (process.platform === 'linux') {
    const id = readProcessIdentity(pid);
    if (id === null) {
      return false;
    }
    if (id.state !== undefined && DEAD_PROC_STATES.has(id.state)) {
      return false;
    }
    return true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

/**
 * Verifies `(pid, proc_start_time)` so Boot Recovery never kills an unrelated process that
 * reused a recycled PID (ORCHESTRATOR_SPEC §5). Zombies (`Z`/`X`) are already dead.
 */
export function isSameProcess(pid: number, expectedStartTime: string | null): boolean {
  const current = readProcessIdentity(pid);
  if (current === null) {
    return false;
  }
  if (current.state !== undefined && DEAD_PROC_STATES.has(current.state)) {
    return false;
  }
  if (expectedStartTime !== null && current.procStartTime !== null) {
    return current.procStartTime === expectedStartTime;
  }
  return isProcessAlive(pid);
}

function sendSignalToGroupOrPid(pid: number, pgid: number | null, signal: NodeJS.Signals): boolean {
  const selfPgid = readProcessIdentity(process.pid)?.pgid ?? process.pid;
  const targetPgid = pgid !== null && pgid > 0 ? pgid : pid;

  // Never signal our own process group; if the child shares our pgid, signal only its pid.
  if (targetPgid !== selfPgid) {
    try {
      process.kill(-targetPgid, signal);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EPERM') {
        return true;
      }
      if (code !== 'ESRCH') {
        return false;
      }
    }
  }

  try {
    process.kill(pid, signal);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export interface TerminateProcessGroupResult {
  readonly existed: boolean;
  readonly killedWithSigkill: boolean;
}

/**
 * Terminates a process group safely (`SIGTERM` -> `graceMs` (default 5s) -> `SIGKILL` on `-pgid`),
 * first checking `(pid, proc_start_time)` when `expectedStartTime` is provided.
 */
export async function terminateProcessGroup(input: {
  readonly pid: number;
  readonly pgid: number | null;
  readonly expectedStartTime?: string | null;
  readonly graceMs?: number;
}): Promise<TerminateProcessGroupResult> {
  const { pid, pgid, expectedStartTime = null, graceMs = 5_000 } = input;

  if (!isSameProcess(pid, expectedStartTime)) {
    return { existed: false, killedWithSigkill: false };
  }

  sendSignalToGroupOrPid(pid, pgid, 'SIGTERM');

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isSameProcess(pid, expectedStartTime)) {
      return { existed: true, killedWithSigkill: false };
    }
    await sleepMs(50);
  }

  if (isSameProcess(pid, expectedStartTime)) {
    sendSignalToGroupOrPid(pid, pgid, 'SIGKILL');
    const killDeadline = Date.now() + 1_000;
    while (Date.now() < killDeadline && isSameProcess(pid, expectedStartTime)) {
      await sleepMs(25);
    }
    return { existed: true, killedWithSigkill: true };
  }

  return { existed: true, killedWithSigkill: false };
}
