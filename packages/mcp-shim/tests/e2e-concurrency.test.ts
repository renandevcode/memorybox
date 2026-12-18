import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  BOOTSTRAP_MAX_TOKENS,
  ContextBootstrapOutputSchema,
  MemoryHandoffOutputSchema,
  MemoryProposeOutputSchema,
  MemorySearchOutputSchema,
} from '@memorybox/core';
import { MemoryBoxDaemon } from '@memorybox/daemon';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { CallToolResult, JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import { DaemonUdsClient, createMcpShimServer, loadShimConfig } from '../src/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SHIM_PKG_ROOT = path.resolve(__dirname, '..');

/**
 * Paired NDJSON JSON-RPC client transport wired directly to StdioServerTransport
 * over in-memory Node streams so tests exercise the exact stdio MCP protocol path.
 */
class PairedStdioClientTransport implements Transport {
  private readonly writeStream: PassThrough;
  private readonly readStream: PassThrough;
  private buffer = '';
  public onclose?: () => void;
  public onerror?: (error: Error) => void;
  public onmessage?: <T extends JSONRPCMessage>(message: T) => void;

  public constructor(writeStream: PassThrough, readStream: PassThrough) {
    this.writeStream = writeStream;
    this.readStream = readStream;
  }

  public async start(): Promise<void> {
    this.readStream.setEncoding('utf8');
    this.readStream.on('data', (chunk: string) => {
      this.buffer += chunk;
      while (true) {
        const newlineIdx = this.buffer.indexOf('\n');
        if (newlineIdx === -1) {
          break;
        }
        const line = this.buffer.slice(0, newlineIdx).trim();
        this.buffer = this.buffer.slice(newlineIdx + 1);
        if (line.length === 0) {
          continue;
        }
        try {
          const parsed = JSON.parse(line) as JSONRPCMessage;
          this.onmessage?.(parsed);
        } catch (error) {
          this.onerror?.(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });
    this.readStream.on('close', () => {
      this.onclose?.();
    });
  }

  public async send(message: JSONRPCMessage): Promise<void> {
    this.writeStream.write(`${JSON.stringify(message)}\n`, 'utf8');
  }

  public async close(): Promise<void> {
    this.writeStream.end();
    this.readStream.destroy();
    this.onclose?.();
  }
}

function parseToolTextJson(result: unknown): unknown {
  const callResult = result as CallToolResult;
  const first = callResult.content[0];
  if (first === undefined || first.type !== 'text') {
    throw new Error(`Expected text MCP content, got ${JSON.stringify(callResult)}`);
  }
  return JSON.parse(first.text) as unknown;
}

const cleanupDirs: string[] = [];
const activeDaemons: MemoryBoxDaemon[] = [];
const activeClosers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (activeClosers.length > 0) {
    const closeFn = activeClosers.pop();
    if (closeFn !== undefined) {
      await closeFn();
    }
  }
  while (activeDaemons.length > 0) {
    const daemon = activeDaemons.pop();
    if (daemon !== undefined) {
      await daemon.stop();
    }
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('packages/mcp-shim structural isolation, config, and E2E concurrency', () => {
  it('enforces Invariant 1 structurally: mcp-shim has zero runtime dependency or source import of SQLite/storage/daemon', async () => {
    const pkgRaw = await fs.readFile(path.join(SHIM_PKG_ROOT, 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw) as { dependencies?: Record<string, string> };
    const deps = Object.keys(pkg.dependencies ?? {});
    expect(deps).not.toContain('better-sqlite3');
    expect(deps).not.toContain('@memorybox/storage-local');
    expect(deps).not.toContain('@memorybox/daemon');

    const srcDir = path.join(SHIM_PKG_ROOT, 'src');
    const entries = await fs.readdir(srcDir);
    for (const fileName of entries) {
      if (!fileName.endsWith('.ts')) continue;
      const source = await fs.readFile(path.join(srcDir, fileName), 'utf8');
      expect(source).not.toContain('better-sqlite3');
      expect(source).not.toContain('@memorybox/storage-local');
      expect(source).not.toContain('@memorybox/daemon');
    }
  });

  it('loads token securely from 0600 MEMORYBOX_TOKEN_FILE and rejects insecure permissions', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-cfg-'));
    cleanupDirs.push(dir);
    const tokenFile = path.join(dir, 'claude.token');
    await fs.writeFile(tokenFile, 'mb_tok_secret_value\n', { mode: 0o600 });

    const okCfg = await loadShimConfig({
      MEMORYBOX_SOCKET_PATH: path.join(dir, 'd.sock'),
      MEMORYBOX_TOKEN_FILE: tokenFile,
    });
    expect(okCfg.ok).toBe(true);
    if (okCfg.ok) {
      expect(okCfg.value.token).toBe('mb_tok_secret_value');
    }

    await fs.chmod(tokenFile, 0o644);
    const badCfg = await loadShimConfig({
      MEMORYBOX_SOCKET_PATH: path.join(dir, 'd.sock'),
      MEMORYBOX_TOKEN_FILE: tokenFile,
    });
    expect(badCfg.ok).toBe(false);
    if (!badCfg.ok) {
      expect(badCfg.error.code).toBe('CONFIG_ERROR');
    }
  });

  it('handles 2 concurrent MCP clients (claude-code and codex) through stdio shim to single Daemon without SQLITE_BUSY', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-e2e-'));
    cleanupDirs.push(dir);
    const repoDir = path.join(dir, 'workspace-repo');
    await fs.mkdir(repoDir, { recursive: true });

    const daemon = new MemoryBoxDaemon({
      vaultDir: path.join(dir, 'personal'),
      dbPath: path.join(dir, 'index.sqlite'),
      socketPath: path.join(dir, 'run', 'd.sock'),
      tokenStorePath: path.join(dir, 'run', 'tokens.json'),
    });
    activeDaemons.push(daemon);
    const started = await daemon.start();
    expect(started.ok).toBe(true);

    const claudeTokenRes = await daemon.tokenStore.issueToken({
      client_kind: 'claude-code',
      user_id: 'dev-e2e',
      allowed_scopes: ['personal', 'project'],
    });
    const codexTokenRes = await daemon.tokenStore.issueToken({
      client_kind: 'codex',
      user_id: 'dev-e2e',
      allowed_scopes: ['personal', 'project'],
    });
    expect(claudeTokenRes.ok).toBe(true);
    expect(codexTokenRes.ok).toBe(true);
    if (!claudeTokenRes.ok || !codexTokenRes.ok) return;

    async function connectShimClient(clientName: string, token: string): Promise<Client> {
      const udsClient = new DaemonUdsClient({
        socketPath: daemon.socketPath,
        token,
      });
      const mcpServer = createMcpShimServer({ client: udsClient });
      const clientToServer = new PassThrough();
      const serverToClient = new PassThrough();
      const serverTransport = new StdioServerTransport(clientToServer, serverToClient);
      const clientTransport = new PairedStdioClientTransport(clientToServer, serverToClient);

      await mcpServer.connect(serverTransport);
      const mcpClient = new Client({ name: clientName, version: '0.1.0' });
      await mcpClient.connect(clientTransport);

      activeClosers.push(async () => {
        await mcpClient.close();
        await mcpServer.close();
      });

      return mcpClient;
    }

    const [claudeClient, codexClient] = await Promise.all([
      connectShimClient('claude-code-test', claudeTokenRes.value.rawToken),
      connectShimClient('codex-test', codexTokenRes.value.rawToken),
    ]);

    // Verify exactly the 5 Sprint 1 MCP tools are exposed
    const toolsList = await claudeClient.listTools();
    const toolNames = toolsList.tools.map((t) => t.name).sort();
    expect(toolNames).toEqual([
      'context_bootstrap',
      'memory_get',
      'memory_handoff',
      'memory_propose',
      'memory_search',
    ]);

    // Concurrent storm: 20 parallel writes & searches across BOTH claude-code and codex simultaneously
    const concurrentTasks: Array<Promise<unknown>> = [];
    for (let i = 0; i < 8; i++) {
      concurrentTasks.push(
        claudeClient.callTool({
          name: 'memory_propose',
          arguments: {
            scope: 'personal',
            epistemic_type: 'observation',
            title: `Claude nota concorrente ${i}`,
            body_md: `Observacao concorrente claude-${i} sobre sqlite wal.`,
            repo_path: repoDir,
          },
        }),
      );
      concurrentTasks.push(
        codexClient.callTool({
          name: 'memory_propose',
          arguments: {
            scope: 'personal',
            epistemic_type: 'gotcha',
            title: `Codex nota concorrente ${i}`,
            body_md: `Armadilha concorrente codex-${i} sobre sqlite wal.`,
            repo_path: repoDir,
          },
        }),
      );
      concurrentTasks.push(
        codexClient.callTool({
          name: 'memory_search',
          arguments: {
            query: 'sqlite',
            scope: 'personal',
            repo_path: repoDir,
          },
        }),
      );
    }

    // Plus a quarantined project proposal from claude-code during the same storm
    concurrentTasks.push(
      claudeClient.callTool({
        name: 'memory_propose',
        arguments: {
          scope: 'project',
          epistemic_type: 'decision',
          title: 'Proposta de projeto concorrente quarentena',
          body_md: 'Termo exclusivo quarentenaconcorrente deve ficar oculto.',
          repo_path: repoDir,
        },
      }),
    );

    const stormResults = await Promise.all(concurrentTasks);
    for (const rawRes of stormResults) {
      const res = rawRes as CallToolResult;
      expect(res.isError).not.toBe(true);
    }

    // Verify quarantined project item from claude-code is NOT visible to codex search
    const codexQuarantineSearch = await codexClient.callTool({
      name: 'memory_search',
      arguments: { query: 'quarentenaconcorrente', scope: 'all', repo_path: repoDir },
    });
    expect((codexQuarantineSearch as CallToolResult).isError).not.toBe(true);
    const parsedQuarantineSearch = MemorySearchOutputSchema.parse(
      parseToolTextJson(codexQuarantineSearch),
    );
    expect(parsedQuarantineSearch.cards).toHaveLength(0);

    // Verify all 16 personal notes were persisted to Markdown vault and indexed without SQLITE_BUSY
    const vaultFiles = await daemon.getStorage()!.vault.listMarkdownFiles();
    expect(vaultFiles.ok).toBe(true);
    if (vaultFiles.ok) {
      expect(vaultFiles.value).toHaveLength(16);
    }

    // Verify cross-agent handoff: claude-code saves handoff -> codex receives it in context_bootstrap <= 1500 tokens
    const handoffCall = await claudeClient.callTool({
      name: 'memory_handoff',
      arguments: {
        repo_path: repoDir,
        summary: 'Claude concluiu refatoracao do roteador UDS; falta rodar eval final.',
        next_steps: ['Codex executa revisao de borda', 'Validar recibo de bootstrap'],
        blockers: [],
      },
    });
    expect((handoffCall as CallToolResult).isError).not.toBe(true);
    const handoffOut = MemoryHandoffOutputSchema.parse(parseToolTextJson(handoffCall));
    expect(handoffOut.agent_from).toBe('claude-code');

    const codexBootCall = await codexClient.callTool({
      name: 'context_bootstrap',
      arguments: {
        repo_path: repoDir,
        agent: 'codex',
      },
    });
    expect((codexBootCall as CallToolResult).isError).not.toBe(true);
    const codexBoot = ContextBootstrapOutputSchema.parse(parseToolTextJson(codexBootCall));
    expect(codexBoot.token_estimate).toBeLessThanOrEqual(BOOTSTRAP_MAX_TOKENS);
    expect(codexBoot.handoff?.id).toBe(handoffOut.id);
    expect(codexBoot.handoff?.agent_from).toBe('claude-code');

    // Verify impersonation attempt through MCP shim returns structured isError=true without crashing transport
    const spoofCall = await codexClient.callTool({
      name: 'context_bootstrap',
      arguments: {
        repo_path: repoDir,
        agent: 'claude-code',
      },
    });
    expect((spoofCall as CallToolResult).isError).toBe(true);
    const spoofErr = parseToolTextJson(spoofCall) as { code: string };
    expect(spoofErr.code).toBe('IDENTITY_MISMATCH');

    // Verify transport is still healthy after structured error
    const afterErrCall = await codexClient.callTool({
      name: 'memory_propose',
      arguments: {
        scope: 'personal',
        epistemic_type: 'observation',
        title: 'Pos-erro saudavel',
        body_md: 'Conexao stdio segue operacional apos erro estruturado.',
        repo_path: repoDir,
      },
    });
    expect((afterErrCall as CallToolResult).isError).not.toBe(true);
    const afterErrOut = MemoryProposeOutputSchema.parse(parseToolTextJson(afterErrCall));
    expect(afterErrOut.lifecycle).toBe('active');
  });
});
