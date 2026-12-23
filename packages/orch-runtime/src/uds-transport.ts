import * as crypto from 'node:crypto';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  UdsOrchestratorCapabilitySchema,
  type UdsOrchestratorCapability,
} from '@memorybox/contracts';

export class ForbiddenUdsCapabilityError extends Error {
  readonly capability: string;

  constructor(capability: string) {
    super(
      `Forbidden UDS capability "${capability}" for Orchestrator UDS client (allowed: events:append, context:compile, work:link, notes:capture; never facts:activate)`,
    );
    this.name = 'ForbiddenUdsCapabilityError';
    this.capability = capability;
  }
}

export interface UdsJsonResponse {
  readonly id?: unknown;
  readonly ok?: unknown;
  readonly result?: unknown;
  readonly error?: {
    readonly code?: unknown;
    readonly message?: unknown;
  };
}

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export function resolveDefaultMemoryBoxSocketPath(): string {
  return path.join(os.homedir(), '.memorybox', 'run', 'daemon.sock');
}

/**
 * Deterministic `repo_id` matching the Memory Box daemon convention without importing
 * any private Memory Box package (`ADR-001`).
 */
export function deriveOrchestratorRepoId(repoPath: string): string {
  const normalized = path.resolve(repoPath).replace(/\\/g, '/').replace(/\/+$/, '');
  const hash = crypto.createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16);
  return `repo_${hash}`;
}

export function validateRequiredOrchestratorCapabilities(
  capabilities: readonly string[],
  requiredCapability: UdsOrchestratorCapability,
): readonly UdsOrchestratorCapability[] {
  const validated: UdsOrchestratorCapability[] = [];
  for (const cap of capabilities) {
    const parsed = UdsOrchestratorCapabilitySchema.safeParse(cap);
    if (!parsed.success) {
      throw new ForbiddenUdsCapabilityError(cap);
    }
    validated.push(parsed.data);
  }
  if (!validated.includes(requiredCapability)) {
    throw new Error(`Orchestrator UDS client requires the "${requiredCapability}" capability`);
  }
  return validated;
}

export function sendNdjsonOverUds(input: {
  readonly socketPath: string;
  readonly payloadLine: string;
  readonly timeoutMs: number;
}): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const socket = net.createConnection({ path: input.socketPath });
    let settled = false;
    let buffer = '';

    const finish = (err: Error | null, line?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err !== null) {
        reject(err);
      } else {
        resolve(line ?? '');
      }
    };

    const timer = setTimeout(() => {
      finish(new Error(`UDS request timed out after ${String(input.timeoutMs)}ms`));
    }, input.timeoutMs);

    socket.on('error', (err) => {
      finish(err);
    });

    socket.on('connect', () => {
      socket.write(`${input.payloadLine}\n`, 'utf8');
    });

    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, 'utf8') > MAX_RESPONSE_BYTES) {
        finish(new Error('UDS response exceeded 2 MiB framing limit'));
        return;
      }
      const newlineIdx = buffer.indexOf('\n');
      if (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        finish(null, line);
      }
    });

    socket.on('end', () => {
      if (!settled) {
        const trimmed = buffer.trim();
        if (trimmed.length > 0) {
          finish(null, trimmed);
        } else {
          finish(new Error('UDS connection closed before receiving a response'));
        }
      }
    });
  });
}

export function isOfflineTransportError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const code = (err as { readonly code?: unknown }).code;
  return (
    code === 'ENOENT' ||
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'EACCES'
  );
}
