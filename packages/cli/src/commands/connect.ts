import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import type { AgentKind, ClientKind } from '@memorybox/core';
import {
  buildAntigravityMcpServerEntry,
  buildClaudeMcpServerEntry,
  buildClaudeSessionStartHookCommand,
  buildClaudeStopHookCommand,
  buildMemoryBoxHookCommand,
  createBackupSnapshot,
  createUnifiedDiff,
  planTokenProvisioning,
  provisionClientTokens,
  resolveAntigravityHooksPath,
  resolveAntigravityMcpConfigPath,
  resolveClaudeConfigPath,
  resolveClaudeSettingsPath,
  resolveCliBinPath,
  resolveClientTokenPath,
  resolveCodexConfigPath,
  resolveCodexHooksPath,
  resolveDaemonPaths,
  resolveDefaultUserId,
  resolveHomeDir,
  resolveShimBinPath,
  upsertAntigravityHooksConfig,
  upsertAntigravityMcpConfig,
  upsertClaudeHooks,
  upsertClaudeMcpConfig,
  upsertCodexHooksConfig,
  upsertCodexMcpConfig,
  writeFileAtomic,
  type PlannedConfigWrite,
  type ProvisionedTokenItem,
  type TokenPlanItem,
} from '../setup/index.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';

const CONNECT_HELP = `Usage: mb connect [--claude] [--codex] [--antigravity] [--all] [options]

Safely connect Claude Code, OpenAI Codex, and/or Antigravity CLI (agy) to the
local Memory Box Daemon. Creates timestamped backups with a manifest in
~/.memorybox/backups/ before editing any existing file and provisions
per-client 0600 authentication tokens.

Targets (at least one required):
      --claude                    Connect Claude Code (~/.claude.json + SessionStart/Stop hooks)
      --codex                     Connect OpenAI Codex (~/.codex/config.toml + hooks.json)
      --antigravity               Connect Antigravity CLI (~/.gemini/config/mcp_config.json + hooks.json)
      --all                       Connect all 3 agents (--claude --codex --antigravity)

Options:
      --dry-run                   Show exact unified diffs without writing anything to disk
      --no-hooks                  Skip installing agent SessionStart/Stop hooks
      --rotate-tokens             Revoke and re-issue tokens even if valid tokens already exist
      --user-id <id>              Local user identifier for token provenance
      --base-dir <dir>            Memory Box base directory (default: ~/.memorybox)
      --home <dir>                Home directory override (default: $HOME)
      --claude-config <file>      Override Claude MCP config path (default: ~/.claude.json)
      --claude-settings <file>    Override Claude settings path (default: ~/.claude/settings.json)
      --codex-config <file>       Override Codex config path (default: ~/.codex/config.toml)
      --codex-hooks <file>        Override Codex hooks path (default: ~/.codex/hooks.json)
      --antigravity-mcp <file>    Override Antigravity MCP config path (default: ~/.gemini/config/mcp_config.json)
      --antigravity-hooks <file>  Override Antigravity hooks path (default: ~/.gemini/config/hooks.json)
      --node-bin <path>           Override Node.js executable path (default: current Node 22)
      --shim-bin <path>           Override memorybox-mcp-shim entrypoint path
      --cli-bin <path>            Override mb CLI entrypoint path (used in agent hooks)
      --json                      Print machine-readable JSON output
  -h, --help                      Show this help message
`;

interface ReadFileState {
  readonly existed: boolean;
  readonly content: string | null;
  readonly mode: number | null;
}

async function readExistingFile(filePath: string): Promise<ReadFileState> {
  try {
    const stat = await fs.stat(filePath);
    const content = await fs.readFile(filePath, 'utf8');
    return {
      existed: true,
      content,
      mode: stat.mode & 0o777,
    };
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return { existed: false, content: null, mode: null };
    }
    throw cause;
  }
}

interface PlannedFilePreview {
  readonly write: PlannedConfigWrite;
  readonly changed: boolean;
  readonly diff: string;
}

function formatDryRunOutput(
  targets: readonly AgentKind[],
  previews: readonly PlannedFilePreview[],
  tokenPlan: readonly TokenPlanItem[],
): string {
  const lines: string[] = [
    `Dry run for "mb connect" (targets: ${targets.join(', ')}) — no files were written.`,
    '',
    'Planned tokens (0600):',
  ];

  for (const item of tokenPlan) {
    lines.push(`  [${item.action}] ${item.clientKind} -> ${item.tokenFilePath}`);
  }

  lines.push('', 'Planned configuration changes:');
  let anyDiff = false;
  for (const preview of previews) {
    if (!preview.changed) {
      lines.push(`  [unchanged] ${preview.write.filePath}`);
      continue;
    }
    anyDiff = true;
    lines.push('', preview.diff.trimEnd());
  }

  if (!anyDiff) {
    lines.push('  All target configuration files are already up to date.');
  }

  return `${lines.join('\n')}\n`;
}

function formatApplyOutput(
  targets: readonly AgentKind[],
  previews: readonly PlannedFilePreview[],
  tokens: readonly ProvisionedTokenItem[],
  backupDir: string | null,
): string {
  const lines: string[] = [`Connected Memory Box for: ${targets.join(', ')}`];

  if (backupDir !== null) {
    lines.push(`Backup snapshot: ${backupDir}`);
  } else {
    lines.push('Backup snapshot: not needed (all config files already up to date)');
  }

  lines.push('', 'Tokens (0600):');
  for (const token of tokens) {
    lines.push(`  [${token.action}] ${token.clientKind} -> ${token.tokenFilePath}`);
  }

  lines.push('', 'Config files:');
  for (const preview of previews) {
    const status = preview.changed ? (preview.write.existed ? 'updated' : 'created') : 'unchanged';
    lines.push(`  [${status}] ${preview.write.filePath}`);
  }

  lines.push('', 'Next steps: run "mb daemon start" and "mb doctor" to verify your setup.');
  return `${lines.join('\n')}\n`;
}

function emitError(io: CliIo, jsonOutput: boolean, code: string, message: string): CliExitCode {
  if (jsonOutput) {
    io.stderr(`${JSON.stringify({ ok: false, error: { code, message } })}\n`);
  } else {
    io.stderr(`[${code}] ${message}\n`);
  }
  return EXIT_FAILURE;
}

export async function runConnectCommand(args: readonly string[], io: CliIo): Promise<CliExitCode> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        claude: { type: 'boolean', default: false },
        codex: { type: 'boolean', default: false },
        antigravity: { type: 'boolean', default: false },
        all: { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        'no-hooks': { type: 'boolean', default: false },
        'rotate-tokens': { type: 'boolean', default: false },
        'user-id': { type: 'string' },
        'base-dir': { type: 'string' },
        home: { type: 'string' },
        'claude-config': { type: 'string' },
        'claude-settings': { type: 'string' },
        'codex-config': { type: 'string' },
        'codex-hooks': { type: 'string' },
        'antigravity-mcp': { type: 'string' },
        'antigravity-hooks': { type: 'string' },
        'node-bin': { type: 'string' },
        'shim-bin': { type: 'string' },
        'cli-bin': { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    io.stderr(
      `Invalid arguments for "mb connect": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    io.stderr(CONNECT_HELP);
    return EXIT_USAGE;
  }

  const values = parsed.values;
  if (values['help'] === true) {
    io.stdout(CONNECT_HELP);
    return EXIT_OK;
  }

  const connectAll = values['all'] === true;
  const connectClaude = connectAll || values['claude'] === true;
  const connectCodex = connectAll || values['codex'] === true;
  const connectAntigravity = connectAll || values['antigravity'] === true;
  const dryRun = values['dry-run'] === true;
  const installHooks = values['no-hooks'] !== true;
  const rotateTokens = values['rotate-tokens'] === true;
  const jsonOutput = values['json'] === true;

  const targets: AgentKind[] = [];
  if (connectClaude) {
    targets.push('claude-code');
  }
  if (connectCodex) {
    targets.push('codex');
  }
  if (connectAntigravity) {
    targets.push('antigravity');
  }

  if (targets.length === 0) {
    io.stderr('Specify at least one target: --claude, --codex, --antigravity, or --all.\n\n');
    io.stderr(CONNECT_HELP);
    return EXIT_USAGE;
  }

  const homeFlag = typeof values['home'] === 'string' ? values['home'] : undefined;
  const baseDirFlag = typeof values['base-dir'] === 'string' ? values['base-dir'] : undefined;
  const homeDir = resolveHomeDir(io, homeFlag);
  const daemonPaths = resolveDaemonPaths(io, { baseDirFlag, homeFlag });

  const nodeBin =
    typeof values['node-bin'] === 'string' && values['node-bin'].trim().length > 0
      ? path.resolve(io.cwd, values['node-bin'])
      : process.execPath;
  const shimBin = resolveShimBinPath(
    io.cwd,
    typeof values['shim-bin'] === 'string' ? values['shim-bin'] : undefined,
  );
  const cliBin = resolveCliBinPath(
    io.cwd,
    typeof values['cli-bin'] === 'string' ? values['cli-bin'] : undefined,
  );
  const userId =
    typeof values['user-id'] === 'string' && values['user-id'].trim().length > 0
      ? values['user-id'].trim()
      : resolveDefaultUserId(io.env);

  const clientsToProvision: ClientKind[] = ['cli', ...targets];
  const previews: PlannedFilePreview[] = [];

  try {
    if (connectClaude) {
      const claudeConfigPath = resolveClaudeConfigPath(
        io,
        homeDir,
        typeof values['claude-config'] === 'string' ? values['claude-config'] : undefined,
      );
      const claudeState = await readExistingFile(claudeConfigPath);
      const claudeTokenFile = resolveClientTokenPath(daemonPaths.runDir, 'claude-code');
      const claudeEntry = buildClaudeMcpServerEntry({
        nodeBin,
        shimBin,
        baseDir: daemonPaths.baseDir,
        socketPath: daemonPaths.socketPath,
        tokenFilePath: claudeTokenFile,
      });

      const updatedMcp = upsertClaudeMcpConfig(claudeState.content, claudeEntry);
      if (!updatedMcp.ok) {
        return emitError(io, jsonOutput, updatedMcp.error.code, updatedMcp.error.message);
      }

      const write: PlannedConfigWrite = {
        target: 'claude-code',
        kind: 'claude-mcp',
        filePath: claudeConfigPath,
        existed: claudeState.existed,
        beforeContent: claudeState.content,
        afterContent: updatedMcp.value.content,
        originalMode: claudeState.mode,
      };
      previews.push({
        write,
        changed: updatedMcp.value.changed,
        diff: createUnifiedDiff({
          filePath: claudeConfigPath,
          beforeContent: claudeState.content,
          afterContent: updatedMcp.value.content,
        }),
      });

      if (installHooks) {
        const claudeSettingsPath = resolveClaudeSettingsPath(
          io,
          homeDir,
          typeof values['claude-settings'] === 'string' ? values['claude-settings'] : undefined,
        );
        const settingsState = await readExistingFile(claudeSettingsPath);
        const sessionStartCmd = buildClaudeSessionStartHookCommand({
          nodeBin,
          cliBin,
          baseDir: daemonPaths.baseDir,
        });
        const stopCmd = buildClaudeStopHookCommand({
          nodeBin,
          cliBin,
          baseDir: daemonPaths.baseDir,
        });
        const updatedSettings = upsertClaudeHooks(settingsState.content, {
          sessionStartCommand: sessionStartCmd,
          stopCommand: stopCmd,
        });
        if (!updatedSettings.ok) {
          return emitError(
            io,
            jsonOutput,
            updatedSettings.error.code,
            updatedSettings.error.message,
          );
        }

        const hookWrite: PlannedConfigWrite = {
          target: 'claude-code',
          kind: 'claude-settings',
          filePath: claudeSettingsPath,
          existed: settingsState.existed,
          beforeContent: settingsState.content,
          afterContent: updatedSettings.value.content,
          originalMode: settingsState.mode,
        };
        previews.push({
          write: hookWrite,
          changed: updatedSettings.value.changed,
          diff: createUnifiedDiff({
            filePath: claudeSettingsPath,
            beforeContent: settingsState.content,
            afterContent: updatedSettings.value.content,
          }),
        });
      }
    }

    if (connectCodex) {
      const codexConfigPath = resolveCodexConfigPath(
        io,
        homeDir,
        typeof values['codex-config'] === 'string' ? values['codex-config'] : undefined,
      );
      const codexState = await readExistingFile(codexConfigPath);
      const codexTokenFile = resolveClientTokenPath(daemonPaths.runDir, 'codex');

      const updatedCodex = upsertCodexMcpConfig(codexState.content, {
        command: nodeBin,
        args: [shimBin],
        env: {
          MEMORYBOX_HOME: daemonPaths.baseDir,
          MEMORYBOX_SOCKET_PATH: daemonPaths.socketPath,
          MEMORYBOX_TOKEN_FILE: codexTokenFile,
        },
      });
      if (!updatedCodex.ok) {
        return emitError(io, jsonOutput, updatedCodex.error.code, updatedCodex.error.message);
      }

      const codexWrite: PlannedConfigWrite = {
        target: 'codex',
        kind: 'codex-config',
        filePath: codexConfigPath,
        existed: codexState.existed,
        beforeContent: codexState.content,
        afterContent: updatedCodex.value.content,
        originalMode: codexState.mode,
      };
      previews.push({
        write: codexWrite,
        changed: updatedCodex.value.changed,
        diff: createUnifiedDiff({
          filePath: codexConfigPath,
          beforeContent: codexState.content,
          afterContent: updatedCodex.value.content,
        }),
      });

      if (installHooks) {
        const codexHooksPath = resolveCodexHooksPath(
          io,
          homeDir,
          typeof values['codex-hooks'] === 'string' ? values['codex-hooks'] : undefined,
        );
        const codexHooksState = await readExistingFile(codexHooksPath);
        const updatedCodexHooks = upsertCodexHooksConfig(codexHooksState.content, {
          sessionStartCommand: buildMemoryBoxHookCommand({
            nodeBin,
            cliBin,
            baseDir: daemonPaths.baseDir,
            event: 'session-start',
            agent: 'codex',
          }),
          stopCommand: buildMemoryBoxHookCommand({
            nodeBin,
            cliBin,
            baseDir: daemonPaths.baseDir,
            event: 'stop',
            agent: 'codex',
          }),
        });
        if (!updatedCodexHooks.ok) {
          return emitError(
            io,
            jsonOutput,
            updatedCodexHooks.error.code,
            updatedCodexHooks.error.message,
          );
        }

        const codexHooksWrite: PlannedConfigWrite = {
          target: 'codex',
          kind: 'codex-hooks',
          filePath: codexHooksPath,
          existed: codexHooksState.existed,
          beforeContent: codexHooksState.content,
          afterContent: updatedCodexHooks.value.content,
          originalMode: codexHooksState.mode,
        };
        previews.push({
          write: codexHooksWrite,
          changed: updatedCodexHooks.value.changed,
          diff: createUnifiedDiff({
            filePath: codexHooksPath,
            beforeContent: codexHooksState.content,
            afterContent: updatedCodexHooks.value.content,
          }),
        });
      }
    }

    if (connectAntigravity) {
      const agyMcpPath = resolveAntigravityMcpConfigPath(
        io,
        homeDir,
        typeof values['antigravity-mcp'] === 'string' ? values['antigravity-mcp'] : undefined,
      );
      const agyMcpState = await readExistingFile(agyMcpPath);
      const agyTokenFile = resolveClientTokenPath(daemonPaths.runDir, 'antigravity');
      const agyEntry = buildAntigravityMcpServerEntry({
        nodeBin,
        shimBin,
        baseDir: daemonPaths.baseDir,
        socketPath: daemonPaths.socketPath,
        tokenFilePath: agyTokenFile,
      });

      const updatedAgyMcp = upsertAntigravityMcpConfig(agyMcpState.content, agyEntry);
      if (!updatedAgyMcp.ok) {
        return emitError(io, jsonOutput, updatedAgyMcp.error.code, updatedAgyMcp.error.message);
      }

      const agyMcpWrite: PlannedConfigWrite = {
        target: 'antigravity',
        kind: 'antigravity-mcp',
        filePath: agyMcpPath,
        existed: agyMcpState.existed,
        beforeContent: agyMcpState.content,
        afterContent: updatedAgyMcp.value.content,
        originalMode: agyMcpState.mode,
      };
      previews.push({
        write: agyMcpWrite,
        changed: updatedAgyMcp.value.changed,
        diff: createUnifiedDiff({
          filePath: agyMcpPath,
          beforeContent: agyMcpState.content,
          afterContent: updatedAgyMcp.value.content,
        }),
      });

      if (installHooks) {
        const agyHooksPath = resolveAntigravityHooksPath(
          io,
          homeDir,
          typeof values['antigravity-hooks'] === 'string' ? values['antigravity-hooks'] : undefined,
        );
        const agyHooksState = await readExistingFile(agyHooksPath);
        const updatedAgyHooks = upsertAntigravityHooksConfig(agyHooksState.content, {
          sessionStartCommand: buildMemoryBoxHookCommand({
            nodeBin,
            cliBin,
            baseDir: daemonPaths.baseDir,
            event: 'session-start',
            agent: 'antigravity',
          }),
          stopCommand: buildMemoryBoxHookCommand({
            nodeBin,
            cliBin,
            baseDir: daemonPaths.baseDir,
            event: 'stop',
            agent: 'antigravity',
          }),
        });
        if (!updatedAgyHooks.ok) {
          return emitError(
            io,
            jsonOutput,
            updatedAgyHooks.error.code,
            updatedAgyHooks.error.message,
          );
        }

        const agyHooksWrite: PlannedConfigWrite = {
          target: 'antigravity',
          kind: 'antigravity-hooks',
          filePath: agyHooksPath,
          existed: agyHooksState.existed,
          beforeContent: agyHooksState.content,
          afterContent: updatedAgyHooks.value.content,
          originalMode: agyHooksState.mode,
        };
        previews.push({
          write: agyHooksWrite,
          changed: updatedAgyHooks.value.changed,
          diff: createUnifiedDiff({
            filePath: agyHooksPath,
            beforeContent: agyHooksState.content,
            afterContent: updatedAgyHooks.value.content,
          }),
        });
      }
    }
  } catch (cause) {
    return emitError(
      io,
      jsonOutput,
      'CONFIG_READ_ERROR',
      `Failed to read configuration file: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  if (dryRun) {
    const tokenPlan = await planTokenProvisioning({
      tokenStorePath: daemonPaths.tokenStorePath,
      runDir: daemonPaths.runDir,
      clients: clientsToProvision,
      rotate: rotateTokens,
    });
    if (!tokenPlan.ok) {
      return emitError(io, jsonOutput, tokenPlan.error.code, tokenPlan.error.message);
    }

    if (jsonOutput) {
      io.stdout(
        `${JSON.stringify(
          {
            ok: true,
            dry_run: true,
            targets,
            tokens: tokenPlan.value,
            files: previews.map((p) => ({
              target: p.write.target,
              kind: p.write.kind,
              path: p.write.filePath,
              existed: p.write.existed,
              changed: p.changed,
              diff: p.diff,
            })),
          },
          null,
          2,
        )}\n`,
      );
    } else {
      io.stdout(formatDryRunOutput(targets, previews, tokenPlan.value));
    }
    return EXIT_OK;
  }

  // Ensure personal vault directory exists (non-destructive).
  try {
    await fs.mkdir(daemonPaths.vaultDir, { recursive: true, mode: 0o700 });
  } catch (cause) {
    return emitError(
      io,
      jsonOutput,
      'VAULT_INIT_ERROR',
      `Failed to prepare personal vault directory "${daemonPaths.vaultDir}": ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  // Provision per-client 0600 tokens.
  const provisioned = await provisionClientTokens({
    tokenStorePath: daemonPaths.tokenStorePath,
    runDir: daemonPaths.runDir,
    clients: clientsToProvision,
    userId,
    rotate: rotateTokens,
  });
  if (!provisioned.ok) {
    return emitError(io, jsonOutput, provisioned.error.code, provisioned.error.message);
  }

  const changedWrites = previews.filter((p) => p.changed).map((p) => p.write);
  let backupDir: string | null = null;
  let backupId: string | null = null;

  if (changedWrites.length > 0) {
    const snapshot = await createBackupSnapshot(daemonPaths.backupsDir, targets, changedWrites);
    if (!snapshot.ok) {
      return emitError(io, jsonOutput, snapshot.error.code, snapshot.error.message);
    }
    backupDir = snapshot.value.backupDir;
    backupId = snapshot.value.manifest.backup_id;

    for (const write of changedWrites) {
      const saved = await writeFileAtomic(
        write.filePath,
        write.afterContent,
        write.originalMode ?? 0o644,
      );
      if (!saved.ok) {
        return emitError(io, jsonOutput, saved.error.code, saved.error.message);
      }
    }
  }

  if (jsonOutput) {
    io.stdout(
      `${JSON.stringify(
        {
          ok: true,
          dry_run: false,
          targets,
          backup_id: backupId,
          backup_dir: backupDir,
          tokens: provisioned.value,
          files: previews.map((p) => ({
            target: p.write.target,
            kind: p.write.kind,
            path: p.write.filePath,
            existed: p.write.existed,
            changed: p.changed,
          })),
        },
        null,
        2,
      )}\n`,
    );
  } else {
    io.stdout(formatApplyOutput(targets, previews, provisioned.value, backupDir));
  }

  return EXIT_OK;
}
