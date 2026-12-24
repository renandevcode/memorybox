import { spawn, type ChildProcess } from 'node:child_process';

export interface SystemdInhibitorOptions {
  readonly who?: string;
  readonly why?: string;
  readonly what?: string;
  readonly binary?: string;
  readonly onFallback?: (reason: string) => void;
}

/**
 * Holds a `systemd-inhibit --mode=block` lock while active Orchestrator runs exist so the Linux
 * host does not suspend overnight. Falls back gracefully if `systemd-inhibit` or logind is
 * unavailable (containers, headless CI, restricted environments).
 */
export class SystemdInhibitor {
  private readonly who: string;
  private readonly why: string;
  private readonly what: string;
  private readonly binary: string;
  private readonly onFallback?: (reason: string) => void;
  private child: ChildProcess | null = null;
  private unavailable = false;
  private fallbackLogged = false;

  constructor(options: SystemdInhibitorOptions = {}) {
    this.who = options.who ?? 'orch-daemon';
    this.why = options.why ?? 'Memory Box Orchestrator active task run';
    this.what = options.what ?? 'sleep:idle';
    this.binary = options.binary ?? 'systemd-inhibit';
    this.onFallback = options.onFallback;
  }

  isActive(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  private notifyFallback(reason: string): void {
    this.unavailable = true;
    if (!this.fallbackLogged) {
      this.fallbackLogged = true;
      this.onFallback?.(reason);
    }
  }

  acquire(): boolean {
    if (this.unavailable) return false;
    if (this.isActive()) return true;

    try {
      const child = spawn(
        this.binary,
        [`--what=${this.what}`, `--who=${this.who}`, `--why=${this.why}`, '--mode=block', 'cat'],
        {
          stdio: ['pipe', 'ignore', 'pipe'],
        },
      );

      let stderrBuf = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrBuf.length < 512) {
          stderrBuf += chunk.toString('utf8');
        }
      });

      child.once('error', (err) => {
        if (this.child === child) {
          this.child = null;
        }
        this.notifyFallback(`systemd-inhibit unavailable: ${err.message}`);
      });

      child.once('exit', (code, signal) => {
        if (this.child === child) {
          this.child = null;
        }
        // Unexpected immediate failure (e.g. logind/D-Bus unavailable) disables inhibitor gracefully
        if (code !== null && code !== 0 && signal === null) {
          this.notifyFallback(
            `systemd-inhibit exited with ${String(code)}: ${stderrBuf.trim() || 'logind unavailable'}`,
          );
        }
      });

      this.child = child;
      return true;
    } catch (err) {
      this.notifyFallback(
        `systemd-inhibit spawn failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  release(): void {
    const child = this.child;
    this.child = null;
    if (child === null) return;
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  }
}
