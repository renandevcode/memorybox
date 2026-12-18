import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { FileTokenStore } from '@memorybox/daemon';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BackupManifestSchema,
  EXIT_FAILURE,
  EXIT_OK,
  EXIT_USAGE,
  inspectClaudeMcpConfig,
  inspectClaudeStopHook,
  inspectCodexMcpConfig,
  listBackupManifests,
  runCli,
  type CliIo,
} from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createIsolatedIo(
  homeDir: string,
  cwd: string = homeDir,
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
        USER: 'test-dev',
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

async function exists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('mb connect & mb uninstall (isolated HOME)', () => {
  it('supports --dry-run with exact unified diff and zero disk writes', async () => {
    const homeDir = await makeTempDir('mb-connect-dryrun-');
    const claudePath = path.join(homeDir, '.claude.json');
    const codexDir = path.join(homeDir, '.codex');
    const codexPath = path.join(codexDir, 'config.toml');

    const originalClaude = `${JSON.stringify(
      {
        theme: 'dark',
        mcpServers: {
          github: {
            type: 'stdio',
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-github'],
          },
        },
      },
      null,
      2,
    )}\n`;
    const originalCodex = `# User Codex config\nmodel = "gpt-5-codex"\nnotify = ["echo", "done"]\n\n[mcp_servers.docs]\ncommand = "npx"\nargs = ["docs-mcp"]\n`;

    await fs.writeFile(claudePath, originalClaude, 'utf8');
    await fs.mkdir(codexDir, { recursive: true });
    await fs.writeFile(codexPath, originalCodex, 'utf8');

    const dryRun = createIsolatedIo(homeDir);
    const code = await runCli(['connect', '--claude', '--codex', '--dry-run'], dryRun.io);
    expect(code).toBe(EXIT_OK);

    const stdout = dryRun.getStdout();
    const cleanClaudePath = claudePath.replace(/^\/+/, '');
    const cleanCodexPath = codexPath.replace(/^\/+/, '');
    expect(stdout).toContain('Dry run for "mb connect"');
    expect(stdout).toContain(`--- a/${cleanClaudePath}`);
    expect(stdout).toContain(`+++ b/${cleanClaudePath}`);
    expect(stdout).toContain('+    "memorybox": {');
    expect(stdout).toContain(`--- a/${cleanCodexPath}`);
    expect(stdout).toContain('+[mcp_servers.memorybox]');
    expect(stdout).toContain('+[mcp_servers.memorybox.env]');

    // Zero disk writes: original files untouched, no ~/.memorybox created.
    expect(await fs.readFile(claudePath, 'utf8')).toBe(originalClaude);
    expect(await fs.readFile(codexPath, 'utf8')).toBe(originalCodex);
    expect(await exists(path.join(homeDir, '.memorybox'))).toBe(false);
    expect(await exists(path.join(homeDir, '.claude', 'settings.json'))).toBe(false);
  });

  it('connects Claude Code and Codex preserving existing configs, creates timestamped backups + 0600 tokens, is idempotent, and restores byte-for-byte on uninstall', async () => {
    const homeDir = await makeTempDir('mb-connect-full-');
    const claudePath = path.join(homeDir, '.claude.json');
    const claudeSettingsPath = path.join(homeDir, '.claude', 'settings.json');
    const codexPath = path.join(homeDir, '.codex', 'config.toml');
    const codexHooksPath = path.join(homeDir, '.codex', 'hooks.json');

    const originalClaude = `${JSON.stringify(
      {
        customFlag: true,
        mcpServers: {
          filesystem: { type: 'stdio', command: 'fs-mcp', args: ['.'] },
        },
      },
      null,
      2,
    )}\n`;
    const originalSettings = `${JSON.stringify(
      {
        permissions: { allow: ['Bash(git status)'] },
        hooks: {
          Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'echo user-hook' }] }],
        },
      },
      null,
      2,
    )}\n`;
    const originalCodex = `# Top comment must survive\nmodel = "o3"\nnotify = ["notify-send", "codex"]\n\n# Existing MCP server\n[mcp_servers.context7]\ncommand = "npx"\nargs = ["-y", "@upstash/context7-mcp"]\n`;
    const originalCodexHooks = `${JSON.stringify(
      {
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'echo codex-user-hook' }] }],
        },
      },
      null,
      2,
    )}\n`;

    await fs.writeFile(claudePath, originalClaude, 'utf8');
    await fs.mkdir(path.dirname(claudeSettingsPath), { recursive: true });
    await fs.writeFile(claudeSettingsPath, originalSettings, 'utf8');
    await fs.mkdir(path.dirname(codexPath), { recursive: true });
    await fs.writeFile(codexPath, originalCodex, 'utf8');
    await fs.writeFile(codexHooksPath, originalCodexHooks, 'utf8');

    // Also create a canonical personal vault note to prove uninstall NEVER deletes personal vault.
    const personalNotePath = path.join(homeDir, '.memorybox', 'personal', 'decision', 'keep-me.md');
    await fs.mkdir(path.dirname(personalNotePath), { recursive: true });
    await fs.writeFile(personalNotePath, '# Personal note must survive uninstall\n', 'utf8');

    // Run connect.
    const connectRun = createIsolatedIo(homeDir);
    expect(await runCli(['connect', '--claude', '--codex', '--json'], connectRun.io)).toBe(EXIT_OK);
    const connectPayload = JSON.parse(connectRun.getStdout()) as {
      ok: boolean;
      backup_id: string;
      backup_dir: string;
      tokens: Array<{ clientKind: string; action: string; tokenFilePath: string }>;
    };
    expect(connectPayload.ok).toBe(true);
    expect(connectPayload.backup_id).toBeTruthy();

    // Verify timestamped backup + manifest.
    const backups = await listBackupManifests(path.join(homeDir, '.memorybox', 'backups'));
    expect(backups.ok).toBe(true);
    if (backups.ok) {
      expect(backups.value).toHaveLength(1);
      const manifest = BackupManifestSchema.parse(backups.value[0]!.manifest);
      expect(manifest.entries).toHaveLength(4);
      expect(manifest.entries.every((e) => e.existed && e.backup_rel_path !== null)).toBe(true);
    }

    // Verify 0600 permissions on token store and individual client token files.
    const runDir = path.join(homeDir, '.memorybox', 'run');
    for (const fileName of ['tokens.json', 'cli.token', 'claude-code.token', 'codex.token']) {
      const tokenPath = path.join(runDir, fileName);
      const stat = await fs.stat(tokenPath);
      expect(stat.mode & 0o777).toBe(0o600);
    }

    const tokenStore = new FileTokenStore(path.join(runDir, 'tokens.json'));
    const cliRaw = (await fs.readFile(path.join(runDir, 'cli.token'), 'utf8')).trim();
    const claudeRaw = (await fs.readFile(path.join(runDir, 'claude-code.token'), 'utf8')).trim();
    const codexRaw = (await fs.readFile(path.join(runDir, 'codex.token'), 'utf8')).trim();
    expect(new Set([cliRaw, claudeRaw, codexRaw]).size).toBe(3);

    const verifyClaude = await tokenStore.verifyToken(claudeRaw);
    expect(verifyClaude.ok && verifyClaude.value?.client_kind).toBe('claude-code');
    const verifyCodex = await tokenStore.verifyToken(codexRaw);
    expect(verifyCodex.ok && verifyCodex.value?.client_kind).toBe('codex');

    // Verify Claude config preserved pre-existing servers and uses absolute Node 22 process.execPath.
    const claudeAfterRaw = await fs.readFile(claudePath, 'utf8');
    const claudeParsed = JSON.parse(claudeAfterRaw) as {
      customFlag: boolean;
      mcpServers: Record<string, unknown>;
    };
    expect(claudeParsed.customFlag).toBe(true);
    expect(claudeParsed.mcpServers['filesystem']).toBeDefined();
    const claudeInspected = inspectClaudeMcpConfig(claudeAfterRaw);
    expect(claudeInspected.configured).toBe(true);
    expect(claudeInspected.command).toBe(process.execPath);
    expect(claudeInspected.env['MEMORYBOX_TOKEN_FILE']).toBe(
      path.join(runDir, 'claude-code.token'),
    );

    // Verify Claude Stop hook preserved existing Stop hook.
    const settingsAfterRaw = await fs.readFile(claudeSettingsPath, 'utf8');
    const settingsParsed = JSON.parse(settingsAfterRaw) as {
      hooks: { Stop: unknown[] };
    };
    expect(settingsParsed.hooks.Stop).toHaveLength(2);
    expect(inspectClaudeStopHook(settingsAfterRaw).configured).toBe(true);

    // Verify Codex TOML preserved comments, notify, model, and existing [mcp_servers.context7].
    const codexAfterRaw = await fs.readFile(codexPath, 'utf8');
    expect(codexAfterRaw).toContain('# Top comment must survive');
    expect(codexAfterRaw).toContain('notify = ["notify-send", "codex"]');
    expect(codexAfterRaw).toContain('[mcp_servers.context7]');
    const codexInspected = inspectCodexMcpConfig(codexAfterRaw);
    expect(codexInspected.configured).toBe(true);
    expect(codexInspected.command).toBe(process.execPath);
    expect(codexInspected.env['MEMORYBOX_TOKEN_FILE']).toBe(path.join(runDir, 'codex.token'));

    // Re-running connect must be idempotent (reuses tokens, no new backup, no duplicated hooks/blocks).
    const connectAgain = createIsolatedIo(homeDir);
    expect(await runCli(['connect', '--claude', '--codex', '--json'], connectAgain.io)).toBe(
      EXIT_OK,
    );
    const againPayload = JSON.parse(connectAgain.getStdout()) as {
      backup_dir: string | null;
      tokens: Array<{ action: string }>;
      files: Array<{ changed: boolean }>;
    };
    expect(againPayload.backup_dir).toBeNull();
    expect(againPayload.tokens.every((t) => t.action === 'reused')).toBe(true);
    expect(againPayload.files.every((f) => f.changed === false)).toBe(true);

    // Uninstall restores exact byte-for-byte original configs, revokes tokens, preserves personal vault.
    const uninstallRun = createIsolatedIo(homeDir);
    expect(await runCli(['uninstall', '--json'], uninstallRun.io)).toBe(EXIT_OK);
    const uninstallPayload = JSON.parse(uninstallRun.getStdout()) as {
      ok: boolean;
      files: Array<{ target: string; action: string }>;
    };
    expect(uninstallPayload.ok).toBe(true);
    expect(
      uninstallPayload.files
        .filter((f) => f.target === 'claude-code' || f.target === 'codex')
        .every((f) => f.action === 'restore_backup'),
    ).toBe(true);

    expect(await fs.readFile(claudePath, 'utf8')).toBe(originalClaude);
    expect(await fs.readFile(claudeSettingsPath, 'utf8')).toBe(originalSettings);
    expect(await fs.readFile(codexPath, 'utf8')).toBe(originalCodex);
    expect(await fs.readFile(codexHooksPath, 'utf8')).toBe(originalCodexHooks);
    expect(await exists(personalNotePath)).toBe(true);
    expect(await exists(path.join(runDir, 'claude-code.token'))).toBe(false);
    expect(await exists(path.join(runDir, 'codex.token'))).toBe(false);
    expect(await exists(path.join(runDir, 'cli.token'))).toBe(false);

    // Tokens were revoked in tokens.json.
    const revokedCheck = await tokenStore.verifyToken(claudeRaw);
    expect(revokedCheck.ok && revokedCheck.value).toBeNull();
  });

  it('uses surgical removal during uninstall when user edited configs after mb connect', async () => {
    const homeDir = await makeTempDir('mb-connect-surgical-');
    const claudePath = path.join(homeDir, '.claude.json');
    const codexPath = path.join(homeDir, '.codex', 'config.toml');

    const connectRun = createIsolatedIo(homeDir);
    expect(await runCli(['connect', '--claude', '--codex', '--no-hooks'], connectRun.io)).toBe(
      EXIT_OK,
    );

    // User adds another MCP server to BOTH configs AFTER running mb connect.
    const claudeObj = JSON.parse(await fs.readFile(claudePath, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    claudeObj.mcpServers['post_connect_server'] = { type: 'stdio', command: 'custom', args: [] };
    await fs.writeFile(claudePath, `${JSON.stringify(claudeObj, null, 2)}\n`, 'utf8');

    const codexCurrent = await fs.readFile(codexPath, 'utf8');
    await fs.writeFile(
      codexPath,
      `${codexCurrent}\n# Added later by user\n[mcp_servers.post_connect]\ncommand = "my-tool"\n`,
      'utf8',
    );

    // Default uninstall must surgically remove only Memory Box, keeping post-connect user edits!
    const uninstallRun = createIsolatedIo(homeDir);
    expect(await runCli(['uninstall', '--json'], uninstallRun.io)).toBe(EXIT_OK);
    const payload = JSON.parse(uninstallRun.getStdout()) as {
      files: Array<{ kind: string; action: string }>;
    };
    const mcpStep = payload.files.find((f) => f.kind === 'claude-mcp');
    const codexStep = payload.files.find((f) => f.kind === 'codex-config');
    expect(mcpStep?.action).toBe('surgical_remove');
    expect(codexStep?.action).toBe('surgical_remove');

    const claudeAfter = JSON.parse(await fs.readFile(claudePath, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(claudeAfter.mcpServers['memorybox']).toBeUndefined();
    expect(claudeAfter.mcpServers['post_connect_server']).toBeDefined();

    const codexAfter = await fs.readFile(codexPath, 'utf8');
    expect(codexAfter).not.toContain('mcp_servers.memorybox');
    expect(codexAfter).toContain('# Added later by user');
    expect(codexAfter).toContain('[mcp_servers.post_connect]');
  });

  it('rejects missing targets and malformed JSON without corrupting disk files', async () => {
    const homeDir = await makeTempDir('mb-connect-errors-');
    const usageRun = createIsolatedIo(homeDir);
    expect(await runCli(['connect'], usageRun.io)).toBe(EXIT_USAGE);

    const claudePath = path.join(homeDir, '.claude.json');
    const brokenJson = '{ "mcpServers": [ broken ';
    await fs.writeFile(claudePath, brokenJson, 'utf8');

    const badRun = createIsolatedIo(homeDir);
    expect(await runCli(['connect', '--claude', '--codex'], badRun.io)).toBe(EXIT_FAILURE);
    expect(badRun.getStderr()).toContain('CLAUDE_CONFIG_INVALID_JSON');

    // All-or-nothing: Codex config and tokens must NOT have been created either.
    expect(await fs.readFile(claudePath, 'utf8')).toBe(brokenJson);
    expect(await exists(path.join(homeDir, '.codex', 'config.toml'))).toBe(false);
    expect(await exists(path.join(homeDir, '.memorybox', 'run', 'tokens.json'))).toBe(false);
  });
});
