import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  BOOTSTRAP_MAX_TOKENS,
  ContextBootstrapOutputSchema,
  McpContextCompileOutputSchema,
  McpSkillsResolveOutputSchema,
  MemoryHandoffOutputSchema,
  MemoryProposeOutputSchema,
  MemorySearchOutputSchema,
  SkillPackCache,
  computeMemoryContentHash,
  generateUlid,
  skillSigningPayload,
  type MemoryItem,
  type SkillPackBundle,
} from '@memorybox/core';
import { MemoryBoxDaemon, deriveRepoId } from '@memorybox/daemon';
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

    // Verify the 5 Sprint 1 MCP tools + 2 B0-B interactive parity tools are exposed
    const toolsList = await claudeClient.listTools();
    const toolNames = toolsList.tools.map((t) => t.name).sort();
    expect(toolNames).toEqual([
      'context_bootstrap',
      'context_compile',
      'memory_get',
      'memory_handoff',
      'memory_propose',
      'memory_search',
      'notes_capture',
      'skills_resolve',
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

  it('exposes interactive MCP context_compile and skills_resolve (catalog + full) with strict SEC-003 scope/tenant enforcement', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-mcp-b0b-'));
    cleanupDirs.push(dir);
    const repoDir = path.join(dir, 'repo-b0b');
    await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });

    // Seed verified Skill Packs (project scope + corporate scope) with SKILL.md YAML frontmatter
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
    await fs.writeFile(
      path.join(dir, 'skills-trust.json'),
      JSON.stringify({
        keys: ['project', 'corporate'].map((scope) => ({
          scope,
          pack_id: 'engineering',
          key_id: 'eng-key',
          public_key_pem: pubPem,
        })),
      }),
      'utf8',
    );

    const skillCache = new SkillPackCache(dir);
    const projectSkillMd = `---\nname: Billing Conventions\ndescription: Deterministic BRL rounding and invoice checks.\ntags:\n  - billing\n---\n\n# Billing Conventions\n\nAlways compute taxes in integer cents.\n`;
    const corpSkillMd = `---\nname: Corporate Audit\ndescription: Org-wide compliance checklist.\n---\n\n# Corporate Audit\n\nSecret corporate guidance.\n`;

    const buildPack = (scope: 'project' | 'corporate', id: string, md: string) => {
      const file = `skills/${id}.md`;
      const manifest: SkillPackBundle['manifest'] = {
        schema_version: 1,
        pack_id: 'engineering',
        version: '1.0.0',
        release_sequence: 1,
        scope,
        compatible_agents: ['claude', 'codex', 'agy'],
        skills: [{ id, path: file, sha256: createHash('sha256').update(md).digest('hex') }],
        expires_at: '2099-01-01T00:00:00Z',
        signing_key_id: 'eng-key',
        revoked_versions: [],
      };
      return {
        manifest,
        files: { [file]: md },
        origin: 'git:' + 'b'.repeat(40),
        signature: sign(null, skillSigningPayload(manifest), privateKey).toString('base64'),
      };
    };

    await skillCache.install(buildPack('project', 'billing-conventions', projectSkillMd));
    await skillCache.install(buildPack('corporate', 'corporate-audit', corpSkillMd));

    const daemon = new MemoryBoxDaemon({
      vaultDir: path.join(dir, 'personal'),
      dbPath: path.join(dir, 'index.sqlite'),
      codeDbPath: null,
      socketPath: path.join(dir, 'run', 'd.sock'),
      tokenStorePath: path.join(dir, 'run', 'tokens.json'),
    });
    activeDaemons.push(daemon);
    expect((await daemon.start()).ok).toBe(true);

    const repoId = deriveRepoId(repoDir);
    const storage = daemon.getStorage()!;
    const makeAnchoredItem = (overrides: Partial<MemoryItem>): MemoryItem => {
      const title = overrides.title ?? 'Anchored rule';
      const summary = overrides.summary ?? 'Anchored summary';
      const bodyMd = overrides.body_md ?? 'Anchored body';
      return {
        id: generateUlid(),
        tenant_id: null,
        project_id: repoId,
        scope: 'project',
        epistemic_type: 'decision',
        lifecycle: 'active',
        origin: 'human',
        title,
        summary,
        body_md: bodyMd,
        valid_from: '2026-01-01T00:00:00.000Z',
        valid_to: null,
        replaces_id: null,
        authority: 'decision',
        related_paths: ['src/invoice.ts'],
        commit_sha: null,
        provenance: { author_id: 'renan', source_ref: 'test' },
        version: 1,
        content_hash: computeMemoryContentHash({ title, summary, body_md: bodyMd }),
        updated_at: '2026-12-21T12:00:00.000Z',
        ...overrides,
      };
    };

    const projectItem = makeAnchoredItem({
      scope: 'project',
      title: 'Project Invoice Decision',
      summary: 'Keep invoice totals in integer cents',
    });
    const personalItem = makeAnchoredItem({
      scope: 'personal',
      authority: 'observation',
      epistemic_type: 'observation',
      title: 'Personal Invoice Tip',
      summary: 'Remember to run invoice unit tests first',
    });
    expect(storage.upsertIndexedItem(projectItem).ok).toBe(true);
    expect(storage.upsertIndexedItem(personalItem).ok).toBe(true);

    // Issue token limited strictly to ['personal', 'project'] with tenant_id: null (NO 'org')
    const tokenRes = await daemon.tokenStore.issueToken({
      client_kind: 'claude-code',
      user_id: 'dev-b0b',
      allowed_scopes: ['personal', 'project'],
      tenant_id: null,
    });
    expect(tokenRes.ok).toBe(true);
    if (!tokenRes.ok) return;

    const udsClient = new DaemonUdsClient({
      socketPath: daemon.socketPath,
      token: tokenRes.value.rawToken,
    });
    const mcpServer = createMcpShimServer({ client: udsClient });
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    await mcpServer.connect(new StdioServerTransport(clientToServer, serverToClient));
    const mcpClient = new Client({ name: 'claude-b0b', version: '0.1.0' });
    await mcpClient.connect(new PairedStdioClientTransport(clientToServer, serverToClient));
    activeClosers.push(async () => {
      await mcpClient.close();
      await mcpServer.close();
    });

    // 1. context_compile returns anchored context for active paths
    const compileCall = await mcpClient.callTool({
      name: 'context_compile',
      arguments: {
        repo_path: repoDir,
        task_summary: 'Refactor invoice rounding logic',
        paths: ['src/invoice.ts'],
        token_budget: 1200,
      },
    });
    expect((compileCall as CallToolResult).isError).not.toBe(true);
    const compiled = McpContextCompileOutputSchema.parse(parseToolTextJson(compileCall));
    expect(compiled.abstained).toBe(false);
    expect(compiled.fact_ids).toContain(projectItem.id);
    expect(compiled.fact_ids).toContain(personalItem.id);
    expect(compiled.briefing).toContain('Project Invoice Decision');

    // 2. context_compile allows narrowing scope ('personal' only)
    const narrowedCall = await mcpClient.callTool({
      name: 'context_compile',
      arguments: {
        repo_path: repoDir,
        query: 'invoice rounding',
        paths: ['src/invoice.ts'],
        scope: 'personal',
      },
    });
    expect((narrowedCall as CallToolResult).isError).not.toBe(true);
    const narrowed = McpContextCompileOutputSchema.parse(parseToolTextJson(narrowedCall));
    expect(narrowed.fact_ids).toEqual([personalItem.id]);

    // 3. context_compile abstains cleanly when no items apply to unrelated path
    const abstainCall = await mcpClient.callTool({
      name: 'context_compile',
      arguments: {
        repo_path: repoDir,
        task_summary: 'Edit unrelated readme',
        paths: ['docs/unrelated.md'],
      },
    });
    expect((abstainCall as CallToolResult).isError).not.toBe(true);
    const abstained = McpContextCompileOutputSchema.parse(parseToolTextJson(abstainCall));
    expect(abstained.abstained).toBe(true);
    expect(abstained.abstention_reason).toBe('NO_APPLICABLE_CONTEXT');
    expect(abstained.briefing).toBe('');
    expect(abstained.fact_ids).toEqual([]);

    // 4. SEC-003: context_compile rejects scope widening ('org') and tenant switching
    const widenScopeCompile = await mcpClient.callTool({
      name: 'context_compile',
      arguments: {
        repo_path: repoDir,
        task_summary: 'Try widening to org scope',
        paths: ['src/invoice.ts'],
        scope: 'org',
      },
    });
    expect((widenScopeCompile as CallToolResult).isError).toBe(true);
    expect((parseToolTextJson(widenScopeCompile) as { code: string }).code).toBe('SCOPE_VIOLATION');

    const widenTenantCompile = await mcpClient.callTool({
      name: 'context_compile',
      arguments: {
        repo_path: repoDir,
        task_summary: 'Try spoofing tenant_id',
        paths: ['src/invoice.ts'],
        tenant_id: 'ten_victim',
      },
    });
    expect((widenTenantCompile as CallToolResult).isError).toBe(true);
    expect((parseToolTextJson(widenTenantCompile) as { code: string }).code).toBe(
      'SCOPE_VIOLATION',
    );

    // 5. skills_resolve (mode='catalog'): lightweight discovery returns ONLY name/description/scope/version (no content, no corporate pack)
    const catalogCall = await mcpClient.callTool({
      name: 'skills_resolve',
      arguments: { mode: 'catalog' },
    });
    expect((catalogCall as CallToolResult).isError).not.toBe(true);
    const catalogOut = McpSkillsResolveOutputSchema.parse(parseToolTextJson(catalogCall));
    expect(catalogOut.mode).toBe('catalog');
    expect(catalogOut.agent).toBe('claude');
    expect(catalogOut.skill).toBeUndefined();
    expect(catalogOut.catalog).toEqual([
      {
        id: 'billing-conventions',
        name: 'Billing Conventions',
        description: 'Deterministic BRL rounding and invoice checks.',
        scope: 'project',
        version: '1.0.0',
      },
    ]);
    expect(JSON.stringify(catalogOut)).not.toContain('Always compute taxes in integer cents');
    expect(JSON.stringify(catalogOut)).not.toContain('Corporate Audit');

    // 6. skills_resolve (mode='full'): returns full verified content for selected authorized skill
    const fullSkillCall = await mcpClient.callTool({
      name: 'skills_resolve',
      arguments: { mode: 'full', skill_id: 'billing-conventions' },
    });
    expect((fullSkillCall as CallToolResult).isError).not.toBe(true);
    const fullSkillOut = McpSkillsResolveOutputSchema.parse(parseToolTextJson(fullSkillCall));
    expect(fullSkillOut.mode).toBe('full');
    expect(fullSkillOut.skill?.id).toBe('billing-conventions');
    expect(fullSkillOut.skill?.name).toBe('Billing Conventions');
    expect(fullSkillOut.skill?.content).toContain('Always compute taxes in integer cents.');

    // 7. SEC-003: skills_resolve rejects scope widening ('corporate') and tenant spoofing
    const widenSkillScope = await mcpClient.callTool({
      name: 'skills_resolve',
      arguments: { mode: 'catalog', scope: 'corporate' },
    });
    expect((widenSkillScope as CallToolResult).isError).toBe(true);
    expect((parseToolTextJson(widenSkillScope) as { code: string }).code).toBe('SCOPE_VIOLATION');

    const widenSkillTenant = await mcpClient.callTool({
      name: 'skills_resolve',
      arguments: { mode: 'catalog', tenant_id: 'ten_victim' },
    });
    expect((widenSkillTenant as CallToolResult).isError).toBe(true);
    expect((parseToolTextJson(widenSkillTenant) as { code: string }).code).toBe('SCOPE_VIOLATION');
  });
});
