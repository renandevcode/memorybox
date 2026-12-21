import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { redactText } from '@memorybox/redaction';
import { computeClockDelta, readClockSample } from './clock.js';
import {
  readProcessIdentity,
  terminateProcessGroup,
  type ProcessIdentity,
} from './proc-identity.js';

export interface SupervisedProcessSpec {
  readonly executable: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly wallTimeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly killGraceMs?: number;
  readonly artifactDir?: string;
  readonly maxOutputBytes?: number;
  readonly signal?: AbortSignal;
  readonly onSpawned?: (identity: ProcessIdentity) => void | Promise<void>;
}

export type SupervisedExitReason =
  'EXITED' | 'TIMEOUT_IDLE' | 'TIMEOUT_WALL' | 'ABORTED' | 'SPAWN_ERROR';

export interface SupervisedProcessResult {
  readonly exitReason: SupervisedExitReason;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly pid: number | null;
  readonly pgid: number | null;
  readonly procStartTime: string | null;
  readonly durationMs: number;
  readonly suspendDetected: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutRedacted: string;
  readonly stderrRedacted: string;
  readonly stdoutPath: string | null;
  readonly stderrPath: string | null;
  readonly spawnError?: string;
}

const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024; // 2 MiB

/**
 * Supervises an isolated child process with:
 * - new process group (`detached: true`, `pgid === pid`)
 * - closed stdin (`</dev/null`, `stdio: ['ignore', 'pipe', 'pipe']`)
 * - `(pid, pgid, proc_start_time)` capture & immediate callback
 * - separate idle and wall (`CLOCK_BOOTTIME` / suspend-aware) timers
 * - `SIGTERM -> 5s -> SIGKILL` on `-pgid`
 * - `@memorybox/redaction` applied before writing stdout/stderr artifact files (`SEC-008`)
 */
export class ProcessSupervisor {
  async run(spec: SupervisedProcessSpec): Promise<SupervisedProcessResult> {
    const startClock = readClockSample();
    let lastActivityClock = startClock;
    const maxBytes = spec.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const killGraceMs = spec.killGraceMs ?? 5_000;

    let stdoutBuf = '';
    let stderrBuf = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let exitReason: SupervisedExitReason = 'EXITED';
    let suspendDetected = false;
    let settled = false;
    let terminating = false;

    const child = spawn(spec.executable, [...spec.argv], {
      cwd: spec.cwd,
      env: { ...spec.env },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const pid = child.pid ?? null;
    const identity: ProcessIdentity | null =
      pid !== null ? (readProcessIdentity(pid) ?? { pid, pgid: pid, procStartTime: null }) : null;

    if (identity !== null && spec.onSpawned !== undefined) {
      await spec.onSpawned(identity);
    }

    const triggerTermination = (reason: SupervisedExitReason): void => {
      if (terminating || settled) return;
      terminating = true;
      exitReason = reason;
      if (identity !== null) {
        void terminateProcessGroup({
          pid: identity.pid,
          pgid: identity.pgid,
          expectedStartTime: identity.procStartTime,
          graceMs: killGraceMs,
        });
      } else {
        child.kill('SIGKILL');
      }
    };

    const onAbort = (): void => {
      triggerTermination('ABORTED');
    };
    if (spec.signal !== undefined) {
      if (spec.signal.aborted) {
        triggerTermination('ABORTED');
      } else {
        spec.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    // Poll interval checks CLOCK_BOOTTIME wall timeout & suspend-tolerant idle timeout.
    const pollIntervalMs = Math.max(
      25,
      Math.min(250, Math.floor(Math.min(spec.idleTimeoutMs, spec.wallTimeoutMs) / 4)),
    );
    const watchdog = setInterval(() => {
      if (settled || terminating) return;
      const nowClock = readClockSample();
      const totalDelta = computeClockDelta(startClock, nowClock);
      const idleDelta = computeClockDelta(lastActivityClock, nowClock);

      if (totalDelta.suspendDetected || idleDelta.suspendDetected) {
        suspendDetected = true;
        // Reset idle baseline on host wake so resume does not cause a spurious idle timeout.
        lastActivityClock = nowClock;
      }

      if (totalDelta.wallElapsedMs >= spec.wallTimeoutMs) {
        triggerTermination('TIMEOUT_WALL');
        return;
      }

      if (idleDelta.monotonicElapsedMs >= spec.idleTimeoutMs) {
        triggerTermination('TIMEOUT_IDLE');
      }
    }, pollIntervalMs);
    watchdog.unref();

    const appendChunk = (target: 'stdout' | 'stderr', chunk: Buffer): void => {
      lastActivityClock = readClockSample();
      const text = chunk.toString('utf8');
      if (target === 'stdout') {
        if (stdoutBytes < maxBytes) {
          stdoutBuf += text;
          stdoutBytes += chunk.byteLength;
        }
      } else {
        if (stderrBytes < maxBytes) {
          stderrBuf += text;
          stderrBytes += chunk.byteLength;
        }
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => appendChunk('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer) => appendChunk('stderr', chunk));

    const outcome = await new Promise<{
      readonly exitCode: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly spawnError?: string;
    }>((resolve) => {
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        exitReason = 'SPAWN_ERROR';
        resolve({ exitCode: null, signal: null, spawnError: err.message });
      });

      child.once('close', (code, sig) => {
        if (settled) return;
        settled = true;
        resolve({ exitCode: code, signal: sig });
      });
    });

    clearInterval(watchdog);
    if (spec.signal !== undefined) {
      spec.signal.removeEventListener('abort', onAbort);
    }

    const endClock = readClockSample();
    const totalDelta = computeClockDelta(startClock, endClock);
    if (totalDelta.suspendDetected) {
      suspendDetected = true;
    }

    const stdoutRedacted = redactText(stdoutBuf).redacted;
    const stderrRedacted = redactText(stderrBuf).redacted;

    let stdoutPath: string | null = null;
    let stderrPath: string | null = null;
    if (spec.artifactDir !== undefined) {
      await fs.mkdir(spec.artifactDir, { recursive: true, mode: 0o700 });
      stdoutPath = path.join(spec.artifactDir, 'stdout.log');
      stderrPath = path.join(spec.artifactDir, 'stderr.log');
      await fs.writeFile(stdoutPath, stdoutRedacted, 'utf8');
      await fs.writeFile(stderrPath, stderrRedacted, 'utf8');
    }

    return {
      exitReason,
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      pid: identity?.pid ?? pid,
      pgid: identity?.pgid ?? pid,
      procStartTime: identity?.procStartTime ?? null,
      durationMs: Math.round(totalDelta.wallElapsedMs),
      suspendDetected,
      stdout: stdoutBuf,
      stderr: stderrBuf,
      stdoutRedacted,
      stderrRedacted,
      stdoutPath,
      stderrPath,
      spawnError: outcome.spawnError,
    };
  }
}
