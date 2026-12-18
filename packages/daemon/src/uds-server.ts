import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as path from 'node:path';
import {
  DaemonRequestSchema,
  err,
  ok,
  type DaemonRequest,
  type DaemonResponse,
  type Result,
} from '@memorybox/core';
import { DaemonError } from './errors.js';

export const MAX_UDS_FRAME_BYTES = 1024 * 1024; // 1 MiB per NDJSON frame
const SOCKET_PROBE_TIMEOUT_MS = 300;

export type UdsRequestHandler = (request: DaemonRequest) => Promise<DaemonResponse>;

export interface UdsServerOptions {
  readonly socketPath: string;
  readonly onRequest: UdsRequestHandler;
  readonly maxFrameBytes?: number;
}

function probeExistingSocket(socketPath: string): Promise<'alive' | 'stale' | 'error'> {
  return new Promise((resolve) => {
    const probe = net.createConnection(socketPath);
    let settled = false;

    const finish = (result: 'alive' | 'stale' | 'error'): void => {
      if (settled) {
        return;
      }
      settled = true;
      probe.removeAllListeners();
      probe.destroy();
      resolve(result);
    };

    probe.setTimeout(SOCKET_PROBE_TIMEOUT_MS, () => finish('error'));
    probe.once('connect', () => finish('alive'));
    probe.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') {
        finish('stale');
      } else {
        finish('error');
      }
    });
  });
}

function writeResponseLine(socket: net.Socket, response: DaemonResponse): void {
  if (!socket.destroyed && socket.writable) {
    socket.write(`${JSON.stringify(response)}\n`, 'utf8');
  }
}

export class UdsServer {
  public readonly socketPath: string;
  private readonly onRequest: UdsRequestHandler;
  private readonly maxFrameBytes: number;
  private server: net.Server | null = null;
  private readonly activeSockets = new Set<net.Socket>();
  private ownsSocketFile = false;

  public constructor(options: UdsServerOptions) {
    this.socketPath = path.resolve(options.socketPath);
    this.onRequest = options.onRequest;
    this.maxFrameBytes = options.maxFrameBytes ?? MAX_UDS_FRAME_BYTES;
  }

  public async start(): Promise<Result<void, DaemonError>> {
    if (this.server !== null) {
      return ok(undefined);
    }

    const parentDir = path.dirname(this.socketPath);
    try {
      await fs.mkdir(parentDir, { recursive: true, mode: 0o700 });
      if (process.platform !== 'win32') {
        await fs.chmod(parentDir, 0o700);
      }
    } catch (cause) {
      return err(
        new DaemonError(
          'SOCKET_PATH_INVALID',
          `Failed to prepare socket directory "${parentDir}"`,
          { cause },
        ),
      );
    }

    const cleanupResult = await this.cleanupOrphanSocketIfNeeded();
    if (!cleanupResult.ok) {
      return cleanupResult;
    }

    const server = net.createServer((socket) => {
      this.handleConnection(socket);
    });

    const listenResult = await new Promise<Result<void, DaemonError>>((resolve) => {
      const onError = (cause: Error): void => {
        server.removeListener('listening', onListening);
        resolve(
          err(
            new DaemonError(
              'SOCKET_PATH_INVALID',
              `Failed to bind Unix Domain Socket at "${this.socketPath}"`,
              { cause },
            ),
          ),
        );
      };

      const onListening = (): void => {
        server.removeListener('error', onError);
        resolve(ok(undefined));
      };

      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.socketPath);
    });

    if (!listenResult.ok) {
      return listenResult;
    }

    this.ownsSocketFile = true;

    if (process.platform !== 'win32') {
      try {
        await fs.chmod(this.socketPath, 0o600);
        const stat = await fs.stat(this.socketPath);
        if ((stat.mode & 0o777) !== 0o600) {
          await this.forceCloseServer(server);
          return err(
            new DaemonError(
              'SOCKET_PATH_INVALID',
              `Failed to enforce 0600 permissions on socket "${this.socketPath}"`,
              { details: { actual_mode: (stat.mode & 0o777).toString(8) } },
            ),
          );
        }
      } catch (cause) {
        await this.forceCloseServer(server);
        return err(
          new DaemonError(
            'SOCKET_PATH_INVALID',
            `Failed to set 0600 permissions on socket "${this.socketPath}"`,
            { cause },
          ),
        );
      }
    }

    this.server = server;
    return ok(undefined);
  }

  public async stop(): Promise<void> {
    const server = this.server;
    this.server = null;

    if (server !== null) {
      await this.forceCloseServer(server);
    }

    if (this.ownsSocketFile) {
      this.ownsSocketFile = false;
      try {
        await fs.unlink(this.socketPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') {
          throw error;
        }
      }
    }
  }

  private async cleanupOrphanSocketIfNeeded(): Promise<Result<void, DaemonError>> {
    let stat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stat = await fs.lstat(this.socketPath);
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return ok(undefined);
      }
      return err(
        new DaemonError('SOCKET_PATH_INVALID', `Failed to inspect "${this.socketPath}"`, { cause }),
      );
    }

    if (!stat.isSocket()) {
      return err(
        new DaemonError(
          'SOCKET_PATH_INVALID',
          `Refusing to overwrite non-socket path "${this.socketPath}"`,
        ),
      );
    }

    const probe = await probeExistingSocket(this.socketPath);
    if (probe === 'alive') {
      return err(
        new DaemonError(
          'DAEMON_ALREADY_RUNNING',
          `Another Memory Box Daemon is already listening at "${this.socketPath}"`,
        ),
      );
    }

    if (probe === 'error') {
      return err(
        new DaemonError(
          'SOCKET_PATH_INVALID',
          `Unable to verify existing socket state at "${this.socketPath}"`,
        ),
      );
    }

    try {
      await fs.unlink(this.socketPath);
      return ok(undefined);
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return ok(undefined);
      }
      return err(
        new DaemonError(
          'SOCKET_PATH_INVALID',
          `Failed to remove stale socket "${this.socketPath}"`,
          { cause },
        ),
      );
    }
  }

  private async forceCloseServer(server: net.Server): Promise<void> {
    for (const socket of this.activeSockets) {
      socket.destroy();
    }
    this.activeSockets.clear();

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private handleConnection(socket: net.Socket): void {
    this.activeSockets.add(socket);
    socket.on('close', () => {
      this.activeSockets.delete(socket);
    });
    socket.on('error', () => {
      socket.destroy();
    });

    let buffered = Buffer.alloc(0);

    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);

      while (true) {
        const newlineIndex = buffered.indexOf(0x0a);
        if (newlineIndex === -1) {
          if (buffered.length > this.maxFrameBytes) {
            writeResponseLine(socket, {
              id: 'unknown',
              ok: false,
              error: {
                code: 'INVALID_REQUEST',
                message: `Frame exceeded maximum allowed size of ${this.maxFrameBytes} bytes`,
              },
            });
            socket.end();
            buffered = Buffer.alloc(0);
          }
          break;
        }

        const lineBuffer = buffered.subarray(0, newlineIndex);
        buffered = buffered.subarray(newlineIndex + 1);

        if (lineBuffer.length > this.maxFrameBytes) {
          writeResponseLine(socket, {
            id: 'unknown',
            ok: false,
            error: {
              code: 'INVALID_REQUEST',
              message: `Frame exceeded maximum allowed size of ${this.maxFrameBytes} bytes`,
            },
          });
          socket.end();
          buffered = Buffer.alloc(0);
          break;
        }

        const lineText = lineBuffer.toString('utf8').trim();
        if (lineText.length === 0) {
          continue;
        }

        void this.processLine(socket, lineText);
      }
    });
  }

  private async processLine(socket: net.Socket, lineText: string): Promise<void> {
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(lineText) as unknown;
    } catch {
      writeResponseLine(socket, {
        id: 'unknown',
        ok: false,
        error: {
          code: 'INVALID_REQUEST',
          message: 'Malformed JSON request frame',
        },
      });
      return;
    }

    const requestId =
      typeof rawJson === 'object' &&
      rawJson !== null &&
      'id' in rawJson &&
      typeof (rawJson as { id: unknown }).id === 'string' &&
      (rawJson as { id: string }).id.length > 0
        ? (rawJson as { id: string }).id
        : 'unknown';

    const parsed = DaemonRequestSchema.safeParse(rawJson);
    if (!parsed.success) {
      // Missing/empty token on an otherwise well-formed request is explicitly surfaced as UNAUTHORIZED.
      const missingToken = parsed.error.issues.some((issue) => issue.path[0] === 'token');
      writeResponseLine(socket, {
        id: requestId,
        ok: false,
        error: {
          code: missingToken ? 'UNAUTHORIZED' : 'INVALID_REQUEST',
          message: missingToken
            ? 'Missing or empty authentication token'
            : 'Invalid daemon request envelope',
          details: missingToken ? undefined : { issues: parsed.error.issues },
        },
      });
      return;
    }

    try {
      const response = await this.onRequest(parsed.data);
      writeResponseLine(socket, response);
    } catch (cause) {
      writeResponseLine(socket, {
        id: parsed.data.id,
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: cause instanceof Error ? cause.message : 'Unexpected daemon error',
        },
      });
    }
  }
}
