import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  BOOTSTRAP_MAX_TOKENS,
  ContextBootstrapOutputSchema,
  MemoryProposeOutputSchema,
  MemorySearchOutputSchema,
} from '@memorybox/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EXIT_OK,
  inspectClaudeMcpConfig,
  inspectCodexMcpConfig,
  runCli,
  stopDaemonProcess,
  type CliIo,
} from '../src/index.js';

function execGit(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...args],
      {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(new Error(`git ${args.join(' ')} failed: ${stderr || error.message}`));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function parseToolJson(result: unknown): unknown {
  const callResult = result as CallToolResult;
  if (callResult.isError === true) {
    throw new Error(`MCP tool returned error: ${JSON.stringify(callResult.content)}`);
  }
  const first = callResult.content[0];
  if (first === undefined || first.type !== 'text') {
    throw new Error(`Expected text MCP content, got ${JSON.stringify(callResult)}`);
  }
  return JSON.parse(first.text) as unknown;
}

const tempDirs: string[] = [];
const activeHomes: string[] = [];
const activeClients: Client[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createIsolatedIo(
  homeDir: string,
  cwd: string,
): {
  readonly io: CliIo;
  readonly getStdout: () => string;
  readonly getStderr: () => string;
} {
  let out = '';
  let errOut = '';
  return {
    io: {
      cwd,
      env: {
        HOME: homeDir,
        USER: 'sprint1-dev',
        PATH: process.env['PATH'],
      },
      stdout: (text: string) => {
        out += text;
      },
      stderr: (text: string) => {
        errOut += text;
      },
    },
    getStdout: () => out,
    getStderr: () => errOut,
  };
}

async function connectStdioMcpClient(
  name: string,
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): Promise<Client> {
  const transport = new StdioClientTransport({
    command,
    args: [...args],
    env: {
      PATH: process.env['PATH'] ?? '',
      ...env,
    },
    stderr: 'pipe',
  });
  const client = new Client({ name, version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  activeClients.push(client);
  return client;
}

afterEach(async () => {
  while (activeClients.length > 0) {
    const client = activeClients.pop();
    if (client !== undefined) {
      try {
        await client.close();
      } catch {
        // Ignore teardown errors.
      }
    }
  }
  while (activeHomes.length > 0) {
    const homeDir = activeHomes.pop();
    if (homeDir !== undefined) {
      const runDir = path.join(homeDir, '.memorybox', 'run');
      await stopDaemonProcess({
        socketPath: path.join(runDir, 'daemon.sock'),
        pidFilePath: path.join(runDir, 'daemon.pid'),
      });
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Sprint 1 End-to-End Acceptance Criteria', () => {
  it('validates dry-run, connect, doctor, Claude crash -> Codex passive handoff <= 1500 tokens, delete SQLite + mb reindex FTS5 recovery, and clean uninstall', async () => {
    const homeDir = await makeTempDir('mb-s1-home-');
    const repoDir = await makeTempDir('mb-s1-repo-');
    activeHomes.push(homeDir);

    // Pre-existing user configs that must be preserved & cleanly restored on uninstall.
    const claudePath = path.join(homeDir, '.claude.json');
    const codexPath = path.join(homeDir, '.codex', 'config.toml');
    const originalClaude = `${JSON.stringify({ mcpServers: { existing: { type: 'stdio', command: 'echo', args: ['hi'] } } }, null, 2)}\n`;
    const originalCodex = `# Original Codex config\nmodel = "gpt-5-codex"\n`;
    await fs.writeFile(claudePath, originalClaude, 'utf8');
    await fs.mkdir(path.dirname(codexPath), { recursive: true });
    await fs.writeFile(codexPath, originalCodex, 'utf8');

    // Initialize a real Git repo with a Constitution.
    await execGit(repoDir, ['init', '-b', 'feat/sprint1-e2e']);
    await execGit(repoDir, ['config', 'user.name', 'Sprint1 Dev']);
    await execGit(repoDir, ['config', 'user.email', 'sprint1@memorybox.local']);
    await execGit(repoDir, ['config', 'commit.gpgsign', 'false']);

    await fs.mkdir(path.join(repoDir, '.memorybox', 'constitution'), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, '.memorybox', 'constitution', '00-core.md'),
      '# Regras do Repositório\n\n- Nunca violar o limite de 1500 tokens no bootstrap.\n',
      'utf8',
    );
    await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(repoDir, 'src', 'app.ts'), 'export const version = 1;\n', 'utf8');
    await execGit(repoDir, ['add', '.']);
    await execGit(repoDir, ['commit', '-m', 'chore: initial repo']);

    // Compile Constitution into AGENTS.md and CLAUDE.md.
    const compileRun = createIsolatedIo(homeDir, repoDir);
    expect(await runCli(['compile', '--repo', repoDir], compileRun.io)).toBe(EXIT_OK);

    // Criterion 1a: dry-run shows clean diff without modifying files.
    const dryRun = createIsolatedIo(homeDir, repoDir);
    expect(await runCli(['connect', '--claude', '--codex', '--dry-run'], dryRun.io)).toBe(EXIT_OK);
    expect(dryRun.getStdout()).toContain('+[mcp_servers.memorybox]');
    expect(await fs.readFile(claudePath, 'utf8')).toBe(originalClaude);

    // Criterion 1b: real connect + daemon start + doctor green.
    const connectRun = createIsolatedIo(homeDir, repoDir);
    expect(await runCli(['connect', '--claude', '--codex'], connectRun.io)).toBe(EXIT_OK);

    const startRun = createIsolatedIo(homeDir, repoDir);
    expect(await runCli(['daemon', 'start'], startRun.io)).toBe(EXIT_OK);

    const doctorRun = createIsolatedIo(homeDir, repoDir);
    expect(await runCli(['doctor', '--strict'], doctorRun.io)).toBe(EXIT_OK);

    // Launch real Claude Code MCP client from the exact ~/.claude.json config written by mb connect.
    const claudeCfg = inspectClaudeMcpConfig(await fs.readFile(claudePath, 'utf8'));
    expect(claudeCfg.configured).toBe(true);
    const claudeClient = await connectStdioMcpClient(
      'claude-code',
      claudeCfg.command!,
      claudeCfg.args,
      claudeCfg.env,
    );

    // Claude Code bootstraps session and writes a personal memory item (PT-BR accented text for FTS5).
    const claudeBootstrapRaw = await claudeClient.callTool({
      name: 'context_bootstrap',
      arguments: { repo_path: repoDir, agent: 'claude-code' },
    });
    const claudeBootstrap = ContextBootstrapOutputSchema.parse(parseToolJson(claudeBootstrapRaw));
    expect(claudeBootstrap.token_estimate).toBeLessThanOrEqual(BOOTSTRAP_MAX_TOKENS);

    const proposedRaw = await claudeClient.callTool({
      name: 'memory_propose',
      arguments: {
        scope: 'personal',
        epistemic_type: 'decision',
        title: 'Decisão de Autenticação Local',
        body_md: 'Usar Unix Domain Socket com permissão 0600 e tokens individuais por cliente.',
        repo_path: repoDir,
      },
    });
    const proposed = MemoryProposeOutputSchema.parse(parseToolJson(proposedRaw));
    expect(proposed.lifecycle).toBe('active');

    // Criterion 3: Simulate Claude Code working on files and CRASHING without calling memory_handoff.
    await fs.writeFile(
      path.join(repoDir, 'src', 'app.ts'),
      'export const version = 2;\nexport const feature = "handoff";\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(repoDir, 'src', 'wip-feature.ts'),
      'export const wip = true;\n',
      'utf8',
    );
    await claudeClient.close();

    // Open real OpenAI Codex MCP client from the exact ~/.codex/config.toml written by mb connect.
    const codexCfg = inspectCodexMcpConfig(await fs.readFile(codexPath, 'utf8'));
    expect(codexCfg.configured).toBe(true);
    const codexClient = await connectStdioMcpClient(
      'codex',
      codexCfg.command!,
      codexCfg.args,
      codexCfg.env,
    );

    const codexBootstrapRaw = await codexClient.callTool({
      name: 'context_bootstrap',
      arguments: { repo_path: repoDir, agent: 'codex' },
    });
    const codexBootstrap = ContextBootstrapOutputSchema.parse(parseToolJson(codexBootstrapRaw));

    expect(codexBootstrap.constitution_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(codexBootstrap.token_estimate).toBeLessThanOrEqual(BOOTSTRAP_MAX_TOKENS);
    expect(codexBootstrap.handoff).toBeDefined();
    expect(codexBootstrap.handoff?.agent_from).toBe('claude-code');
    expect(codexBootstrap.handoff?.branch).toBe('feat/sprint1-e2e');
    expect(codexBootstrap.handoff?.modified_files).toEqual(
      expect.arrayContaining(['src/app.ts', 'src/wip-feature.ts']),
    );

    // .memorybox/HANDOFF.local.md must stay excluded from git status.
    const porcelain = await execGit(repoDir, ['status', '--porcelain']);
    expect(porcelain).not.toContain('HANDOFF.local.md');
    await codexClient.close();

    // Criterion 2: Stop Daemon, DELETE index.sqlite (+ WAL/SHM), run `mb reindex`, restart Daemon, confirm FTS5 works 100%.
    const stopForReindex = createIsolatedIo(homeDir, repoDir);
    expect(await runCli(['daemon', 'stop'], stopForReindex.io)).toBe(EXIT_OK);

    const dbBase = path.join(homeDir, '.memorybox', 'index.sqlite');
    await fs.rm(dbBase, { force: true });
    await fs.rm(`${dbBase}-wal`, { force: true });
    await fs.rm(`${dbBase}-shm`, { force: true });

    const reindexRun = createIsolatedIo(homeDir, repoDir);
    expect(await runCli(['reindex', '--json'], reindexRun.io)).toBe(EXIT_OK);
    const reindexPayload = JSON.parse(reindexRun.getStdout()) as {
      ok: boolean;
      report: { indexed_count: number };
    };
    expect(reindexPayload.ok).toBe(true);
    expect(reindexPayload.report.indexed_count).toBeGreaterThanOrEqual(1);

    const restartRun = createIsolatedIo(homeDir, repoDir);
    expect(await runCli(['daemon', 'start'], restartRun.io)).toBe(EXIT_OK);

    const codexAfterReindex = await connectStdioMcpClient(
      'codex-after-reindex',
      codexCfg.command!,
      codexCfg.args,
      codexCfg.env,
    );
    const searchRaw = await codexAfterReindex.callTool({
      name: 'memory_search',
      arguments: { query: 'autenticacao socket', scope: 'personal', repo_path: repoDir },
    });
    const searchResult = MemorySearchOutputSchema.parse(parseToolJson(searchRaw));
    expect(searchResult.cards.map((c) => c.id)).toContain(proposed.id);
    await codexAfterReindex.close();

    // Criterion 1c: Stop Daemon + `mb uninstall` restores original state and keeps personal vault intact.
    const uninstallRun = createIsolatedIo(homeDir, repoDir);
    expect(await runCli(['uninstall', '--stop-daemon'], uninstallRun.io)).toBe(EXIT_OK);

    expect(await fs.readFile(claudePath, 'utf8')).toBe(originalClaude);
    expect(await fs.readFile(codexPath, 'utf8')).toBe(originalCodex);
    const personalFiles = await fs.readdir(
      path.join(homeDir, '.memorybox', 'personal', 'decision'),
    );
    expect(personalFiles.some((name) => name.endsWith('.md'))).toBe(true);
  }, 30_000);
});
