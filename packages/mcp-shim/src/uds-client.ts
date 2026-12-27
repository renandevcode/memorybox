import * as net from 'node:net';
import {
  ContextBootstrapOutputSchema,
  DaemonHealthOutputSchema,
  DaemonResponseSchema,
  McpContextCompileOutputSchema,
  McpSkillsResolveOutputSchema,
  MemoryGetOutputSchema,
  MemoryHandoffOutputSchema,
  MemoryProposeOutputSchema,
  MemorySearchOutputSchema,
  err,
  generateUlid,
  ok,
  type ContextBootstrapInput,
  type ContextBootstrapOutput,
  type DaemonHealthOutput,
  type DaemonMethod,
  type DaemonRequest,
  type McpContextCompileInput,
  type McpContextCompileOutput,
  type McpSkillsResolveInput,
  type McpSkillsResolveOutput,
  type MemoryGetInput,
  type MemoryGetOutput,
  type MemoryHandoffInput,
  type NotesCaptureInput,
  type NotesCaptureOutput,
  NotesCaptureOutputSchema,
  type MemoryHandoffOutput,
  type MemoryProposeInput,
  type MemoryProposeOutput,
  type MemorySearchInput,
  type MemorySearchOutput,
  type Result,
} from '@memorybox/core';
import type { z } from 'zod';
import { DEFAULT_REQUEST_TIMEOUT_MS } from './config.js';
import { ShimError } from './errors.js';

export interface DaemonUdsClientOptions {
  readonly socketPath: string;
  readonly token: string;
  readonly timeoutMs?: number;
}

export class DaemonUdsClient {
  public readonly socketPath: string;
  private readonly token: string;
  private readonly timeoutMs: number;

  public constructor(options: DaemonUdsClientOptions) {
    this.socketPath = options.socketPath;
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  public health(): Promise<Result<DaemonHealthOutput, ShimError>> {
    return this.call('health', undefined, DaemonHealthOutputSchema);
  }

  public contextBootstrap(
    input: ContextBootstrapInput,
  ): Promise<Result<ContextBootstrapOutput, ShimError>> {
    return this.call('context_bootstrap', input, ContextBootstrapOutputSchema);
  }

  public memorySearch(input: MemorySearchInput): Promise<Result<MemorySearchOutput, ShimError>> {
    return this.call('memory_search', input, MemorySearchOutputSchema);
  }

  public memoryGet(input: MemoryGetInput): Promise<Result<MemoryGetOutput, ShimError>> {
    return this.call('memory_get', input, MemoryGetOutputSchema);
  }

  public memoryPropose(input: MemoryProposeInput): Promise<Result<MemoryProposeOutput, ShimError>> {
    return this.call('memory_propose', input, MemoryProposeOutputSchema);
  }

  public memoryHandoff(input: MemoryHandoffInput): Promise<Result<MemoryHandoffOutput, ShimError>> {
    return this.call('memory_handoff', input, MemoryHandoffOutputSchema);
  }

  public notesCapture(input: NotesCaptureInput): Promise<Result<NotesCaptureOutput, ShimError>> {
    return this.call('notes.capture', input, NotesCaptureOutputSchema);
  }

  public contextCompile(
    input: McpContextCompileInput,
  ): Promise<Result<McpContextCompileOutput, ShimError>> {
    return this.call('context_compile', input, McpContextCompileOutputSchema);
  }

  public skillsResolve(
    input: McpSkillsResolveInput,
  ): Promise<Result<McpSkillsResolveOutput, ShimError>> {
    return this.call('skills_resolve', input, McpSkillsResolveOutputSchema);
  }

  public call<T>(
    method: DaemonMethod,
    params: unknown,
    outputSchema: z.ZodType<T, z.ZodTypeDef, unknown>,
  ): Promise<Result<T, ShimError>> {
    const request: DaemonRequest = {
      id: generateUlid(),
      token: this.token,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return this.sendRawRequest(request).then((rawResult) => {
      if (!rawResult.ok) {
        return rawResult;
      }

      const parsed = outputSchema.safeParse(rawResult.value);
      if (!parsed.success) {
        return err(
          new ShimError(
            'PROTOCOL_ERROR',
            `Daemon response for "${method}" failed output schema validation`,
            { details: { issues: parsed.error.issues } },
          ),
        );
      }

      return ok(parsed.data);
    });
  }

  public sendRawPayload(rawLine: string): Promise<Result<unknown, ShimError>> {
    return new Promise((resolve) => {
      const socket = net.createConnection(this.socketPath);
      let settled = false;
      let buffered = Buffer.alloc(0);

      const finish = (result: Result<unknown, ShimError>): void => {
        if (settled) {
          return;
        }
        settled = true;
        socket.removeAllListeners();
        socket.destroy();
        resolve(result);
      };

      socket.setTimeout(this.timeoutMs, () => {
        finish(
          err(new ShimError('TIMEOUT_ERROR', `Daemon request timed out after ${this.timeoutMs}ms`)),
        );
      });

      socket.once('error', (cause) => {
        finish(
          err(
            new ShimError(
              'CONNECTION_ERROR',
              `Failed to communicate with Daemon at "${this.socketPath}"`,
              { cause },
            ),
          ),
        );
      });

      socket.once('connect', () => {
        socket.write(`${rawLine}\n`, 'utf8');
      });

      socket.on('data', (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk]);
        const newlineIdx = buffered.indexOf(0x0a);
        if (newlineIdx === -1) {
          return;
        }

        const line = buffered.subarray(0, newlineIdx).toString('utf8').trim();
        let json: unknown;
        try {
          json = JSON.parse(line) as unknown;
        } catch (cause) {
          finish(
            err(new ShimError('PROTOCOL_ERROR', 'Daemon returned malformed JSON frame', { cause })),
          );
          return;
        }

        const parsed = DaemonResponseSchema.safeParse(json);
        if (!parsed.success) {
          finish(
            err(
              new ShimError('PROTOCOL_ERROR', 'Daemon response failed envelope validation', {
                details: { issues: parsed.error.issues },
              }),
            ),
          );
          return;
        }

        if (!parsed.data.ok) {
          finish(
            err(
              new ShimError('DAEMON_ERROR', parsed.data.error.message, {
                daemonCode: parsed.data.error.code,
                details: parsed.data.error.details,
              }),
            ),
          );
          return;
        }

        finish(ok(parsed.data.result));
      });

      socket.once('close', () => {
        if (!settled) {
          finish(
            err(
              new ShimError(
                'CONNECTION_ERROR',
                'Daemon closed connection before returning a response',
              ),
            ),
          );
        }
      });
    });
  }

  private sendRawRequest(request: DaemonRequest): Promise<Result<unknown, ShimError>> {
    return this.sendRawPayload(JSON.stringify(request));
  }
}
