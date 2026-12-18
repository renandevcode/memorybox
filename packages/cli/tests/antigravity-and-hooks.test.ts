import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  BOOTSTRAP_MAX_TOKENS,
  computeMemoryContentHash,
  generateUlid,
  type MemoryItem,
} from '@memorybox/core';
import {
  FileTokenStore,
  LOCAL_HANDOFF_REL_PATH,
  MEMORYBOX_AGENT_USAGE_DIRECTIVE,
  MemoryBoxDaemon,
  estimateMarkdownTokens,
  writeLocalCheckStatus,
} from '@memorybox/daemon';
import { LocalStorage } from '@memorybox/storage-local';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ANTIGRAVITY_EAGER_TOOLS,
  EXIT_FAILURE,
  EXIT_OK,
  formatBootstrapForHook,
  inspectAntigravityHooksConfig,
  inspectAntigravityMcpConfig,
  inspectClaudeHooks,
  inspectCodexHooksConfig,
  listBackupManifests,
  runCli,
  stopDaemonProcess,
  type CliIo,
  type DoctorCheckResult,
} from '../src/index.js';

const tempDirs: string[] = [];
const activeHomes: string[] = [];
const activeDaemons: MemoryBoxDaemon[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function execGit(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...args],
      {
        cwd,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          LC_ALL: 'C',
        },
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

async function initTempGitRepo(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  await execGit(dir, ['init', '-b', 'main']);
  await execGit(dir, ['config', 'user.name', 'MemoryBox Test']);
  await execGit(dir, ['config', 'user.email', 'test@memorybox.local']);
  await execGit(dir, ['config', 'commit.gpgsign', 'false']);
  await fs.writeFile(path.join(dir, 'README.md'), '# Sample Repo\n', 'utf8');
  await execGit(dir, ['add', 'README.md']);
  await execGit(dir, ['commit', '-m', 'chore: initial commit']);
  return dir;
}

function createIsolatedIo(
  homeDir: string,
  options: { readonly cwd?: string; readonly stdinText?: string } = {},
): {
  readonly io: CliIo;
  readonly getStdout: () => string;
  readonly getStderr: () => string;
} {
  let out = '';
  let errOut = '';
  return {
    io: {
      cwd: options.cwd ?? homeDir,
      env: {
        HOME: homeDir,
        USER: 'agy-dev',
        PATH: process.env['PATH'],
      },
      stdout: (text: string) => {
        out += text;
      },
      stderr: (text: string) => {
        errOut += text;
      },
      readStdin: async () => options.stdinText ?? '',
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
  while (activeDaemons.length > 0) {
    const daemon = activeDaemons.pop();
    if (daemon !== undefined) {
      await daemon.stop();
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

describe('Antigravity CLI, Zero-Friction Hooks, and mb init', () => {
  it('connects and uninstalls Antigravity CLI preserving existing mcp_config.json and hooks.json (backup restore + surgical removal)', async () => {
    const homeDir = await makeTempDir('mb-agy-connect-');
    const agyConfigDir = path.join(homeDir, '.gemini', 'config');
    const agyMcpPath = path.join(agyConfigDir, 'mcp_config.json');
    const agyHooksPath = path.join(agyConfigDir, 'hooks.json');

    await fs.mkdir(agyConfigDir, { recursive: true });
    const originalMcp = `${JSON.stringify(
      {
        customOption: true,
        mcpServers: {
          'existing-server': {
            command: 'npx',
            args: ['-y', 'some-mcp-server'],
          },
        },
      },
      null,
      2,
    )}\n`;
    const originalHooks = `${JSON.stringify(
      {
        'user-lint-hook': {
          PostToolUse: [
            {
              matcher: 'run_command',
              hooks: [{ type: 'command', command: './lint.sh', timeout: 10 }],
            },
          ],
        },
      },
      null,
      2,
    )}\n`;

    await fs.writeFile(agyMcpPath, originalMcp, 'utf8');
    await fs.writeFile(agyHooksPath, originalHooks, 'utf8');

    // Personal vault note must survive uninstall.
    const personalNote = path.join(homeDir, '.memorybox', 'personal', 'decision', 'stay.md');
    await fs.mkdir(path.dirname(personalNote), { recursive: true });
    await fs.writeFile(personalNote, '# Keep me\n', 'utf8');

    // 1. Dry run writes nothing
    const dryRun = createIsolatedIo(homeDir);
    expect(await runCli(['connect', '--antigravity', '--dry-run'], dryRun.io)).toBe(EXIT_OK);
    expect(dryRun.getStdout()).toContain('mcp_config.json');
    expect(dryRun.getStdout()).toContain('hooks.json');
    expect(await fs.readFile(agyMcpPath, 'utf8')).toBe(originalMcp);
    expect(await fs.readFile(agyHooksPath, 'utf8')).toBe(originalHooks);

    // 2. Apply connect --antigravity
    const connectRun = createIsolatedIo(homeDir);
    expect(await runCli(['connect', '--antigravity', '--json'], connectRun.io)).toBe(EXIT_OK);
    const connectPayload = JSON.parse(connectRun.getStdout()) as {
      ok: boolean;
      targets: string[];
      backup_id: string;
    };
    expect(connectPayload.ok).toBe(true);
    expect(connectPayload.targets).toEqual(['antigravity']);
    expect(connectPayload.backup_id).toBeTruthy();

    // Verify 0600 token provisioned for antigravity
    const runDir = path.join(homeDir, '.memorybox', 'run');
    const agyTokenPath = path.join(runDir, 'antigravity.token');
    expect((await fs.stat(agyTokenPath)).mode & 0o777).toBe(0o600);
    const tokenStore = new FileTokenStore(path.join(runDir, 'tokens.json'));
    const agyRaw = (await fs.readFile(agyTokenPath, 'utf8')).trim();
    const verified = await tokenStore.verifyToken(agyRaw);
    expect(verified.ok && verified.value?.client_kind).toBe('antigravity');

    // Verify mcp_config.json preserved existing-server + configured eager tools
    const mcpAfter = await fs.readFile(agyMcpPath, 'utf8');
    const mcpObj = JSON.parse(mcpAfter) as {
      customOption: boolean;
      mcpServers: Record<string, unknown>;
    };
    expect(mcpObj.customOption).toBe(true);
    expect(mcpObj.mcpServers['existing-server']).toBeDefined();
    const inspectedMcp = inspectAntigravityMcpConfig(mcpAfter);
    expect(inspectedMcp.configured).toBe(true);
    expect(inspectedMcp.env['MEMORYBOX_TOKEN_FILE']).toBe(agyTokenPath);
    expect(inspectedMcp.eagerTools).toEqual([...ANTIGRAVITY_EAGER_TOOLS]);

    // Verify hooks.json uses Antigravity top-level named hook + flat SessionStart/Stop arrays
    const hooksAfter = await fs.readFile(agyHooksPath, 'utf8');
    const hooksObj = JSON.parse(hooksAfter) as Record<string, Record<string, unknown>>;
    expect(hooksObj['user-lint-hook']).toBeDefined();
    expect(hooksObj['memorybox']).toBeDefined();
    const mbHooks = hooksObj['memorybox']!;
    expect(Array.isArray(mbHooks['SessionStart'])).toBe(true);
    expect(Array.isArray(mbHooks['Stop'])).toBe(true);
    // Flat handler object (no matcher wrapper)
    expect(
      (mbHooks['SessionStart'] as Array<Record<string, unknown>>)[0]?.['matcher'],
    ).toBeUndefined();
    expect((mbHooks['SessionStart'] as Array<Record<string, unknown>>)[0]?.['type']).toBe(
      'command',
    );
    expect((mbHooks['Stop'] as Array<Record<string, unknown>>)[0]?.['matcher']).toBeUndefined();
    const inspectedHooks = inspectAntigravityHooksConfig(hooksAfter);
    expect(inspectedHooks.configured).toBe(true);
    expect(inspectedHooks.sessionStartConfigured).toBe(true);
    expect(inspectedHooks.stopConfigured).toBe(true);

    // 3. Re-running connect is 100% idempotent
    const connectAgain = createIsolatedIo(homeDir);
    expect(await runCli(['connect', '--antigravity', '--json'], connectAgain.io)).toBe(EXIT_OK);
    const againPayload = JSON.parse(connectAgain.getStdout()) as {
      backup_dir: string | null;
      files: Array<{ changed: boolean }>;
    };
    expect(againPayload.backup_dir).toBeNull();
    expect(againPayload.files.every((f) => !f.changed)).toBe(true);

    // 4. Uninstall restores byte-for-byte original files and revokes token
    const uninstallRun = createIsolatedIo(homeDir);
    expect(await runCli(['uninstall', '--antigravity', '--json'], uninstallRun.io)).toBe(EXIT_OK);
    expect(await fs.readFile(agyMcpPath, 'utf8')).toBe(originalMcp);
    expect(await fs.readFile(agyHooksPath, 'utf8')).toBe(originalHooks);
    expect(await exists(agyTokenPath)).toBe(false);
    expect(await exists(personalNote)).toBe(true);

    // 5. Re-connect, then make post-connect user edits -> uninstall must remove surgically!
    expect(await runCli(['connect', '--antigravity'], createIsolatedIo(homeDir).io)).toBe(EXIT_OK);
    const editedMcp = JSON.parse(await fs.readFile(agyMcpPath, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    editedMcp.mcpServers['post-connect-srv'] = { command: 'custom-bin', args: [] };
    await fs.writeFile(agyMcpPath, `${JSON.stringify(editedMcp, null, 2)}\n`, 'utf8');

    const editedHooks = JSON.parse(await fs.readFile(agyHooksPath, 'utf8')) as Record<
      string,
      unknown
    >;
    editedHooks['post-connect-hook'] = {
      Stop: [{ type: 'command', command: 'echo keep-me' }],
    };
    await fs.writeFile(agyHooksPath, `${JSON.stringify(editedHooks, null, 2)}\n`, 'utf8');

    const surgicalUninstall = createIsolatedIo(homeDir);
    expect(await runCli(['uninstall', '--antigravity', '--json'], surgicalUninstall.io)).toBe(
      EXIT_OK,
    );
    const surgicalPayload = JSON.parse(surgicalUninstall.getStdout()) as {
      files: Array<{ kind: string; action: string }>;
    };
    expect(surgicalPayload.files.find((f) => f.kind === 'antigravity-mcp')?.action).toBe(
      'surgical_remove',
    );
    expect(surgicalPayload.files.find((f) => f.kind === 'antigravity-hooks')?.action).toBe(
      'surgical_remove',
    );

    const finalMcp = JSON.parse(await fs.readFile(agyMcpPath, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(finalMcp.mcpServers['memorybox']).toBeUndefined();
    expect(finalMcp.mcpServers['existing-server']).toBeDefined();
    expect(finalMcp.mcpServers['post-connect-srv']).toBeDefined();

    const finalHooks = JSON.parse(await fs.readFile(agyHooksPath, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(finalHooks['memorybox']).toBeUndefined();
    expect(finalHooks['user-lint-hook']).toBeDefined();
    expect(finalHooks['post-connect-hook']).toBeDefined();
  });

  it('connects all 3 agents with --all (including Claude/Codex/Antigravity hooks) and passes mb doctor --strict', async () => {
    const homeDir = await makeTempDir('mb-connect-all-');
    activeHomes.push(homeDir);

    const connectAll = createIsolatedIo(homeDir);
    expect(await runCli(['connect', '--all', '--json'], connectAll.io)).toBe(EXIT_OK);
    const payload = JSON.parse(connectAll.getStdout()) as {
      targets: string[];
      files: Array<{ kind: string; changed: boolean }>;
    };
    expect(payload.targets).toEqual(['claude-code', 'codex', 'antigravity']);
    expect(payload.files).toHaveLength(6);

    const claudeSettings = await fs.readFile(
      path.join(homeDir, '.claude', 'settings.json'),
      'utf8',
    );
    const claudeHooks = inspectClaudeHooks(claudeSettings);
    expect(claudeHooks.sessionStartConfigured).toBe(true);
    expect(claudeHooks.stopConfigured).toBe(true);

    const codexHooksRaw = await fs.readFile(path.join(homeDir, '.codex', 'hooks.json'), 'utf8');
    const codexHooks = inspectCodexHooksConfig(codexHooksRaw);
    expect(codexHooks.configured).toBe(true);
    expect(codexHooks.sessionStartConfigured).toBe(true);
    expect(codexHooks.stopConfigured).toBe(true);

    const backups = await listBackupManifests(path.join(homeDir, '.memorybox', 'backups'));
    expect(backups.ok && backups.value.length).toBe(1);

    // Start daemon and verify mb doctor --strict is 100% PASS for all 3 agents!
    expect(await runCli(['daemon', 'start', '--json'], createIsolatedIo(homeDir).io)).toBe(EXIT_OK);

    const doctorRun = createIsolatedIo(homeDir);
    expect(await runCli(['doctor', '--strict', '--json'], doctorRun.io)).toBe(EXIT_OK);
    const doctorPayload = JSON.parse(doctorRun.getStdout()) as {
      ok: boolean;
      checks: DoctorCheckResult[];
    };
    expect(doctorPayload.ok).toBe(true);
    const agyCheck = doctorPayload.checks.find((c) => c.id === 'antigravity');
    expect(agyCheck?.status).toBe('pass');
    expect(agyCheck?.details?.['hook_installed']).toBe(true);
    for (const check of doctorPayload.checks) {
      expect(check.status, `Check "${check.id}" failed: ${check.message}`).toBe('pass');
    }

    // Break antigravity.token permissions -> doctor must fail tokens & antigravity
    const agyTokenPath = path.join(homeDir, '.memorybox', 'run', 'antigravity.token');
    await fs.chmod(agyTokenPath, 0o644);
    const badDoctor = createIsolatedIo(homeDir);
    expect(await runCli(['doctor', '--json'], badDoctor.io)).toBe(EXIT_FAILURE);
    const badPayload = JSON.parse(badDoctor.getStdout()) as { checks: DoctorCheckResult[] };
    expect(badPayload.checks.find((c) => c.id === 'tokens')?.status).toBe('fail');
    expect(badPayload.checks.find((c) => c.id === 'antigravity')?.status).toBe('fail');
    await fs.chmod(agyTokenPath, 0o600);
  });

  it('mb hook session-start returns <= 1500 tokens in agent-native JSON and fails open when Daemon is stopped', async () => {
    const homeDir = await makeTempDir('mb-hook-start-');
    const repoDir = await initTempGitRepo('mb-hook-start-repo-');
    const baseDir = path.join(homeDir, '.memorybox');
    const runDir = path.join(baseDir, 'run');

    // 1. Fail-open when Daemon is stopped (for all 3 agents)
    for (const agent of ['antigravity', 'claude-code', 'codex'] as const) {
      const stoppedHook = createIsolatedIo(homeDir, {
        cwd: path.join(homeDir, '.gemini', 'config'),
        stdinText: JSON.stringify({ cwd: repoDir, workspacePaths: [repoDir] }),
      });
      const exitCode = await runCli(
        ['hook', 'session-start', '--agent', agent, '--base-dir', baseDir],
        stoppedHook.io,
      );
      expect(exitCode).toBe(EXIT_OK);
      expect(JSON.parse(stoppedHook.getStdout())).toEqual({});
    }

    // 2. Seed an active personal decision before starting the Daemon (Invariant 1)
    const now = new Date().toISOString();
    const title = 'Use Ed25519 leases for offline corporate cache';
    const summary = 'Verify Ed25519 signature and clock rollback guard before corporate reads.';
    const bodyMd = 'Always validate Ed25519 lease signatures offline in LeaseGuard.';
    const item: MemoryItem = {
      id: generateUlid(),
      tenant_id: null,
      project_id: null,
      scope: 'personal',
      epistemic_type: 'decision',
      lifecycle: 'active',
      origin: 'human',
      title,
      summary,
      body_md: bodyMd,
      valid_from: now,
      valid_to: null,
      replaces_id: null,
      related_paths: ['packages/storage-local/src/security/lease-guard.ts'],
      commit_sha: null,
      provenance: { author_id: 'dev-1', source_ref: 'cli:test', session_id: null },
      version: 1,
      content_hash: computeMemoryContentHash({ title, summary, body_md: bodyMd }),
      updated_at: now,
    };
    const openedStorage = LocalStorage.open({
      vaultDir: path.join(baseDir, 'personal'),
      dbPath: path.join(baseDir, 'index.sqlite'),
    });
    expect(openedStorage.ok).toBe(true);
    if (!openedStorage.ok) return;
    expect((await openedStorage.value.savePersonalItem(item)).ok).toBe(true);
    openedStorage.value.close();

    // Start live Daemon & provision tokens
    const daemon = new MemoryBoxDaemon({
      vaultDir: path.join(baseDir, 'personal'),
      dbPath: path.join(baseDir, 'index.sqlite'),
      socketPath: path.join(runDir, 'daemon.sock'),
      tokenStorePath: path.join(runDir, 'tokens.json'),
    });
    activeDaemons.push(daemon);
    const started = await daemon.start();
    expect(started.ok).toBe(true);

    // Provision 0600 tokens for all 3 agents + cli
    await fs.mkdir(runDir, { recursive: true, mode: 0o700 });
    for (const clientKind of ['cli', 'claude-code', 'codex', 'antigravity'] as const) {
      const issued = await daemon.tokenStore.issueToken({
        client_kind: clientKind,
        user_id: 'dev-1',
        allowed_scopes: ['personal', 'project'],
      });
      expect(issued.ok).toBe(true);
      if (issued.ok) {
        await fs.writeFile(path.join(runDir, `${clientKind}.token`), `${issued.value.rawToken}\n`, {
          mode: 0o600,
        });
      }
    }

    // 3. Antigravity SessionStart reads cwd from stdin JSON even when process cwd is ~/.gemini/config
    const agyStart = createIsolatedIo(homeDir, {
      cwd: homeDir,
      stdinText: JSON.stringify({
        conversationId: 'conv-1',
        cwd: repoDir,
        workspacePaths: [repoDir],
        hookEventName: 'SessionStart',
      }),
    });
    expect(
      await runCli(
        ['hook', 'session-start', '--agent', 'antigravity', '--base-dir', baseDir],
        agyStart.io,
      ),
    ).toBe(EXIT_OK);

    const agyOut = JSON.parse(agyStart.getStdout()) as {
      injectSteps: Array<{ systemMessage: { systemMessage: string } }>;
    };
    expect(Object.keys(agyOut)).toEqual(['injectSteps']);
    expect(agyOut.injectSteps).toHaveLength(1);
    const agyContext = agyOut.injectSteps[0]!.systemMessage.systemMessage;
    expect(agyContext).toContain('Use Ed25519 leases for offline corporate cache');
    expect(estimateMarkdownTokens(agyContext)).toBeLessThanOrEqual(BOOTSTRAP_MAX_TOKENS);

    // 4. Claude Code & Codex SessionStart emit hookSpecificOutput.additionalContext
    for (const agent of ['claude-code', 'codex'] as const) {
      const hookRun = createIsolatedIo(homeDir, {
        cwd: homeDir,
        stdinText: JSON.stringify({ cwd: repoDir, hook_event_name: 'SessionStart' }),
      });
      expect(
        await runCli(
          ['hook', 'session-start', '--agent', agent, '--base-dir', baseDir],
          hookRun.io,
        ),
      ).toBe(EXIT_OK);
      const out = JSON.parse(hookRun.getStdout()) as {
        hookSpecificOutput: { hookEventName: string; additionalContext: string };
      };
      expect(out.hookSpecificOutput.hookEventName).toBe('SessionStart');
      expect(out.hookSpecificOutput.additionalContext).toContain(
        'Use Ed25519 leases for offline corporate cache',
      );
      expect(estimateMarkdownTokens(out.hookSpecificOutput.additionalContext)).toBeLessThanOrEqual(
        BOOTSTRAP_MAX_TOKENS,
      );
    }

    // 5. Hard <= 1500 token ceiling holds even under oversized bootstrap payload
    const syntheticHugeOutput = {
      as_of: now,
      receipt_id: generateUlid(),
      constitution_hash: `sha256:${'a'.repeat(64)}`,
      stale: false,
      contested_alerts: Array.from(
        { length: 10 },
        (_, i) => `[CONTESTED] alert #${i}: ${'x'.repeat(120)}`,
      ),
      delta_items: Array.from({ length: 40 }, (_, i) => ({
        id: generateUlid(),
        scope: 'personal' as const,
        epistemic_type: 'decision' as const,
        lifecycle: 'active' as const,
        origin: 'human' as const,
        title: `Decision ${i} ${'word '.repeat(25)}`,
        summary: `Summary ${i} ${'detail '.repeat(35)}`,
        valid_from: now,
        provenance: { author_id: 'dev-1', source_ref: 'test', session_id: null },
      })),
      pending_notifications: [],
      token_estimate: 1490,
    };
    const formattedHuge = formatBootstrapForHook(syntheticHugeOutput, BOOTSTRAP_MAX_TOKENS);
    expect(estimateMarkdownTokens(formattedHuge)).toBeLessThanOrEqual(BOOTSTRAP_MAX_TOKENS);
  });

  it('mb hook stop captures passive handoff automatically, blocks secrets, and fails open when Daemon is stopped', async () => {
    const homeDir = await makeTempDir('mb-hook-stop-');
    const repoDir = await initTempGitRepo('mb-hook-stop-repo-');
    const baseDir = path.join(homeDir, '.memorybox');
    const runDir = path.join(baseDir, 'run');

    // 1. Fail-open when Daemon is stopped
    const stoppedAgy = createIsolatedIo(homeDir, {
      stdinText: JSON.stringify({ cwd: repoDir, terminationReason: 'NO_TOOL_CALL' }),
    });
    expect(
      await runCli(
        ['hook', 'stop', '--agent', 'antigravity', '--base-dir', baseDir],
        stoppedAgy.io,
      ),
    ).toBe(EXIT_OK);
    expect(JSON.parse(stoppedAgy.getStdout())).toEqual({ decision: 'allow' });

    const stoppedClaude = createIsolatedIo(homeDir, {
      stdinText: JSON.stringify({ cwd: repoDir }),
    });
    expect(
      await runCli(
        ['hook', 'stop', '--agent', 'claude-code', '--base-dir', baseDir],
        stoppedClaude.io,
      ),
    ).toBe(EXIT_OK);
    expect(JSON.parse(stoppedClaude.getStdout())).toEqual({});

    // 2. Start live Daemon + CLI token
    const daemon = new MemoryBoxDaemon({
      vaultDir: path.join(baseDir, 'personal'),
      dbPath: path.join(baseDir, 'index.sqlite'),
      socketPath: path.join(runDir, 'daemon.sock'),
      tokenStorePath: path.join(runDir, 'tokens.json'),
    });
    activeDaemons.push(daemon);
    expect((await daemon.start()).ok).toBe(true);

    await fs.mkdir(runDir, { recursive: true, mode: 0o700 });
    const cliIssued = await daemon.tokenStore.issueToken({
      client_kind: 'cli',
      user_id: 'dev-1',
      allowed_scopes: ['personal', 'project'],
    });
    expect(cliIssued.ok).toBe(true);
    if (cliIssued.ok) {
      await fs.writeFile(path.join(runDir, 'cli.token'), `${cliIssued.value.rawToken}\n`, {
        mode: 0o600,
      });
    }

    // Modify a tracked file in the repo
    await fs.writeFile(path.join(repoDir, 'README.md'), '# Updated in Antigravity\n', 'utf8');

    // 3. Normal stop hook captures passive handoff with agent_from = 'antigravity'
    const okStop = createIsolatedIo(homeDir, {
      cwd: homeDir,
      stdinText: JSON.stringify({
        cwd: repoDir,
        workspacePaths: [repoDir],
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      }),
    });
    expect(
      await runCli(['hook', 'stop', '--agent', 'antigravity', '--base-dir', baseDir], okStop.io),
    ).toBe(EXIT_OK);
    expect(JSON.parse(okStop.getStdout())).toEqual({ decision: 'allow' });

    const handoffFile = path.join(repoDir, LOCAL_HANDOFF_REL_PATH);
    expect(await exists(handoffFile)).toBe(true);
    const handoffMd = await fs.readFile(handoffFile, 'utf8');
    expect(handoffMd).toContain('agent_from: antigravity');
    expect(handoffMd).toContain('README.md');

    const excludeContent = await fs.readFile(path.join(repoDir, '.git', 'info', 'exclude'), 'utf8');
    expect(excludeContent).toContain('.memorybox/HANDOFF.local.md');

    const showBefore = createIsolatedIo(homeDir, { cwd: repoDir });
    expect(
      await runCli(
        ['handoff', '--show', '--repo', repoDir, '--base-dir', baseDir, '--json'],
        showBefore.io,
      ),
    ).toBe(EXIT_OK);
    const packetBeforeId = (
      JSON.parse(showBefore.getStdout()) as {
        handoff: { packet: { id: string; agent_from: string } };
      }
    ).handoff.packet.id;
    expect(packetBeforeId).toBeTruthy();

    // 4. Secret in stdin error payload is BLOCKED (never persisted, still fail-open to agent)
    const fakeSecretToken = ['ghp', '1234567890abcdefghij1234567890abcdef'].join('_');
    const secretStdinStop = createIsolatedIo(homeDir, {
      cwd: homeDir,
      stdinText: JSON.stringify({
        cwd: repoDir,
        terminationReason: 'ERROR',
        error: `Auth failed using ${fakeSecretToken}`,
      }),
    });
    expect(
      await runCli(
        ['hook', 'stop', '--agent', 'antigravity', '--base-dir', baseDir],
        secretStdinStop.io,
      ),
    ).toBe(EXIT_OK);
    expect(JSON.parse(secretStdinStop.getStdout())).toEqual({ decision: 'allow' });

    const showAfterStdinSecret = createIsolatedIo(homeDir, { cwd: repoDir });
    expect(
      await runCli(
        ['handoff', '--show', '--repo', repoDir, '--base-dir', baseDir, '--json'],
        showAfterStdinSecret.io,
      ),
    ).toBe(EXIT_OK);
    const afterStdinId = (
      JSON.parse(showAfterStdinSecret.getStdout()) as { handoff: { packet: { id: string } } }
    ).handoff.packet.id;
    expect(afterStdinId).toBe(packetBeforeId);
    expect(await fs.readFile(handoffFile, 'utf8')).not.toContain(fakeSecretToken);

    // 5. Secret planted in .memorybox/last-checks.local.json is ALSO blocked by Daemon PassiveHandoffEngine
    const fakeAwsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    await writeLocalCheckStatus(repoDir, [`build failed with key=${fakeAwsKey}`]);
    const secretChecksStop = createIsolatedIo(homeDir, {
      cwd: homeDir,
      stdinText: JSON.stringify({ cwd: repoDir, terminationReason: 'NO_TOOL_CALL' }),
    });
    expect(
      await runCli(
        ['hook', 'stop', '--agent', 'antigravity', '--base-dir', baseDir],
        secretChecksStop.io,
      ),
    ).toBe(EXIT_OK);
    expect(JSON.parse(secretChecksStop.getStdout())).toEqual({ decision: 'allow' });

    const showAfterChecksSecret = createIsolatedIo(homeDir, { cwd: repoDir });
    expect(
      await runCli(
        ['handoff', '--show', '--repo', repoDir, '--base-dir', baseDir, '--json'],
        showAfterChecksSecret.io,
      ),
    ).toBe(EXIT_OK);
    const afterChecksId = (
      JSON.parse(showAfterChecksSecret.getStdout()) as { handoff: { packet: { id: string } } }
    ).handoff.packet.id;
    expect(afterChecksId).toBe(packetBeforeId);
    expect(await fs.readFile(handoffFile, 'utf8')).not.toContain(fakeAwsKey);
  });

  it('mb init onboards a repo preserving manual AGENTS/CLAUDE text, auto-detects installed CLIs, and is 100% idempotent', async () => {
    const homeDir = await makeTempDir('mb-init-home-');
    const repoDir = await initTempGitRepo('mb-init-repo-');

    // Simulate ONLY Antigravity installed in $HOME (no ~/.claude, no ~/.codex)
    await fs.mkdir(path.join(homeDir, '.gemini', 'config'), { recursive: true });

    // Pre-existing manual content in AGENTS.md and CLAUDE.md
    const manualAgents = '# Team Manual Agents Header\n\nDo not erase this manual note.\n';
    const manualClaude = '# Team Manual Claude Header\n\nKeep Claude custom notes.\n';
    await fs.writeFile(path.join(repoDir, 'AGENTS.md'), manualAgents, 'utf8');
    await fs.writeFile(path.join(repoDir, 'CLAUDE.md'), manualClaude, 'utf8');

    // First run of mb init
    const firstRun = createIsolatedIo(homeDir, { cwd: repoDir });
    expect(await runCli(['init', '--json'], firstRun.io)).toBe(EXIT_OK);
    const firstPayload = JSON.parse(firstRun.getStdout()) as {
      ok: boolean;
      constitution: { starter: string; hash: string; targets: Array<{ status: string }> };
      git_exclude: { updated: boolean };
      connect: { status: string; targets: string[]; changed_files: string[] };
      handoff: { status: string; packet_id: string; handoff_file_path: string };
    };

    expect(firstPayload.ok).toBe(true);
    expect(firstPayload.constitution.starter).toBe('created');
    expect(firstPayload.constitution.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(firstPayload.git_exclude.updated).toBe(true);
    expect(firstPayload.connect.status).toBe('connected');
    expect(firstPayload.connect.targets).toEqual(['antigravity']);
    expect(firstPayload.handoff.status).toBe('captured');
    expect(firstPayload.handoff.packet_id).toBeTruthy();

    // Verify manual text preserved AND natural-usage directive compiled into both AGENTS.md & CLAUDE.md
    const agentsAfterFirst = await fs.readFile(path.join(repoDir, 'AGENTS.md'), 'utf8');
    const claudeAfterFirst = await fs.readFile(path.join(repoDir, 'CLAUDE.md'), 'utf8');
    expect(agentsAfterFirst.startsWith(manualAgents)).toBe(true);
    expect(claudeAfterFirst.startsWith(manualClaude)).toBe(true);
    expect(agentsAfterFirst).toContain(MEMORYBOX_AGENT_USAGE_DIRECTIVE);
    expect(agentsAfterFirst).toContain('memory_propose');
    expect(agentsAfterFirst).toContain('registra isso no memory box');
    expect(claudeAfterFirst).toContain('memory_propose');

    // Verify auto-detection connected ONLY Antigravity (did not touch Claude or Codex paths)
    expect(await exists(path.join(homeDir, '.gemini', 'config', 'mcp_config.json'))).toBe(true);
    expect(await exists(path.join(homeDir, '.gemini', 'config', 'hooks.json'))).toBe(true);
    expect(await exists(path.join(homeDir, '.claude.json'))).toBe(false);
    expect(await exists(path.join(homeDir, '.codex', 'config.toml'))).toBe(false);

    // Verify .git/info/exclude updated and .gitignore NOT created
    expect(await exists(path.join(repoDir, '.gitignore'))).toBe(false);
    expect(await fs.readFile(path.join(repoDir, '.git', 'info', 'exclude'), 'utf8')).toContain(
      '.memorybox/HANDOFF.local.md',
    );
    expect(await exists(path.join(repoDir, LOCAL_HANDOFF_REL_PATH))).toBe(true);

    // Second run of mb init -> 100% idempotent (nothing duplicated or rewritten)
    const secondRun = createIsolatedIo(homeDir, { cwd: repoDir });
    expect(await runCli(['init', '--json'], secondRun.io)).toBe(EXIT_OK);
    const secondPayload = JSON.parse(secondRun.getStdout()) as {
      ok: boolean;
      constitution: { starter: string; targets: Array<{ status: string }> };
      git_exclude: { updated: boolean };
      connect: {
        status: string;
        targets: string[];
        changed_files: string[];
        backup_dir: string | null;
      };
      handoff: { status: string; packet_id: string };
    };

    expect(secondPayload.ok).toBe(true);
    expect(secondPayload.constitution.starter).toBe('existing');
    expect(secondPayload.constitution.targets.every((t) => t.status === 'unchanged')).toBe(true);
    expect(secondPayload.git_exclude.updated).toBe(false);
    expect(secondPayload.connect.status).toBe('up_to_date');
    expect(secondPayload.connect.changed_files).toEqual([]);
    expect(secondPayload.connect.backup_dir).toBeNull();
    expect(secondPayload.handoff.status).toBe('unchanged');
    expect(secondPayload.handoff.packet_id).toBe(firstPayload.handoff.packet_id);

    // Byte-for-byte unchanged AGENTS.md & CLAUDE.md (zero duplicated markers)
    expect(await fs.readFile(path.join(repoDir, 'AGENTS.md'), 'utf8')).toBe(agentsAfterFirst);
    expect(await fs.readFile(path.join(repoDir, 'CLAUDE.md'), 'utf8')).toBe(claudeAfterFirst);
    expect(agentsAfterFirst.match(/<!-- memorybox:begin/g)?.length).toBe(1);
    expect(agentsAfterFirst.match(/<!-- memorybox:end -->/g)?.length).toBe(1);
  });
});
