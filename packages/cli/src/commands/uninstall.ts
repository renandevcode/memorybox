import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import type { AgentKind, ClientKind } from '@memorybox/core';
import {
  createUnifiedDiff,
  loadBackupManifest,
  removeAntigravityHooksConfig,
  removeAntigravityMcpConfig,
  removeClaudeHooks,
  removeClaudeMcpConfig,
  removeCodexHooksConfig,
  removeCodexMcpConfig,
  resolveAntigravityHooksPath,
  resolveAntigravityMcpConfigPath,
  resolveClaudeConfigPath,
  resolveClaudeSettingsPath,
  resolveClientTokenPath,
  resolveCodexConfigPath,
  resolveCodexHooksPath,
  resolveDaemonPaths,
  resolveHomeDir,
  revokeClientTokens,
  sha256Text,
  stopDaemonProcess,
  writeFileAtomic,
  type BackupManifestEntry,
  type ConfigFileKind,
  type LoadedBackup,
} from '../setup/index.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';
import { resolveCliToken } from '../uds-client.js';

const UNINSTALL_HELP = `Usage: mb uninstall [options]

Cleanly disconnect Memory Box from Claude Code, OpenAI Codex, and/or Antigravity CLI.
Uses hybrid safe rollback by default: restores the exact byte-for-byte backup
from ~/.memorybox/backups/ if the config file was not edited after "mb connect",
or surgically removes only Memory Box entries when the user made later edits.
NEVER deletes ~/.memorybox/personal/ or ~/.memorybox/backups/.

Options:
      --claude                    Uninstall Claude Code integration only
      --codex                     Uninstall OpenAI Codex integration only
      --antigravity               Uninstall Antigravity CLI integration only
      --dry-run                   Preview exact changes without writing or deleting anything
      --restore-backup            Force full snapshot restore from ~/.memorybox/backups/
      --backup-id <id>            Specific backup snapshot id to restore (implies --restore-backup)
      --keep-tokens               Do not revoke or delete client token files
      --stop-daemon               Stop the running Memory Box Daemon before revoking tokens
      --base-dir <dir>            Memory Box base directory (default: ~/.memorybox)
      --home <dir>                Home directory override (default: $HOME)
      --claude-config <file>      Override Claude MCP config path (default: ~/.claude.json)
      --claude-settings <file>    Override Claude settings path (default: ~/.claude/settings.json)
      --codex-config <file>       Override Codex config path (default: ~/.codex/config.toml)
      --codex-hooks <file>        Override Codex hooks path (default: ~/.codex/hooks.json)
      --antigravity-mcp <file>    Override Antigravity MCP config path (default: ~/.gemini/config/mcp_config.json)
      --antigravity-hooks <file>  Override Antigravity hooks path (default: ~/.gemini/config/hooks.json)
      --json                      Print machine-readable JSON output
  -h, --help                      Show this help message
`;

type UninstallActionKind =
  'restore_backup' | 'delete_created_file' | 'surgical_remove' | 'unchanged';

interface PlannedUninstallStep {
  readonly target: AgentKind;
  readonly kind: ConfigFileKind;
  readonly filePath: string;
  readonly action: UninstallActionKind;
  readonly beforeContent: string | null;
  readonly afterContent: string | null;
  readonly restoreMode: number | null;
  readonly diff: string;
}

async function readIfExists(filePath: string): Promise<{
  readonly exists: boolean;
  readonly content: string | null;
  readonly mode: number | null;
}> {
  try {
    const stat = await fs.stat(filePath);
    const content = await fs.readFile(filePath, 'utf8');
    return { exists: true, content, mode: stat.mode & 0o777 };
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false, content: null, mode: null };
    }
    throw cause;
  }
}

function findManifestEntry(
  backup: LoadedBackup | null,
  filePath: string,
  kind: ConfigFileKind,
): BackupManifestEntry | null {
  if (backup === null) {
    return null;
  }
  const resolved = path.resolve(filePath);
  return (
    backup.manifest.entries.find(
      (entry) => path.resolve(entry.original_path) === resolved && entry.kind === kind,
    ) ?? null
  );
}

function emitError(io: CliIo, jsonOutput: boolean, code: string, message: string): CliExitCode {
  if (jsonOutput) {
    io.stderr(`${JSON.stringify({ ok: false, error: { code, message } })}\n`);
  } else {
    io.stderr(`[${code}] ${message}\n`);
  }
  return EXIT_FAILURE;
}

async function planFileUninstall(options: {
  readonly target: AgentKind;
  readonly kind: ConfigFileKind;
  readonly filePath: string;
  readonly backup: LoadedBackup | null;
  readonly forceRestoreBackup: boolean;
}): Promise<
  | { readonly ok: true; readonly step: PlannedUninstallStep }
  | { readonly ok: false; readonly code: string; readonly message: string }
> {
  const current = await readIfExists(options.filePath);
  const entry = findManifestEntry(options.backup, options.filePath, options.kind);

  const canUseBackup =
    entry !== null &&
    options.backup !== null &&
    (options.forceRestoreBackup ||
      (current.exists &&
        current.content !== null &&
        sha256Text(current.content) === entry.after_sha256));

  if (canUseBackup && entry !== null && options.backup !== null) {
    if (!entry.existed) {
      if (!current.exists) {
        return {
          ok: true,
          step: {
            target: options.target,
            kind: options.kind,
            filePath: options.filePath,
            action: 'unchanged',
            beforeContent: null,
            afterContent: null,
            restoreMode: null,
            diff: '',
          },
        };
      }
      return {
        ok: true,
        step: {
          target: options.target,
          kind: options.kind,
          filePath: options.filePath,
          action: 'delete_created_file',
          beforeContent: current.content,
          afterContent: null,
          restoreMode: null,
          diff: createUnifiedDiff({
            filePath: options.filePath,
            beforeContent: current.content,
            afterContent: null,
          }),
        },
      };
    }

    if (entry.backup_rel_path !== null) {
      const backupFilePath = path.join(options.backup.backupDir, entry.backup_rel_path);
      try {
        const originalContent = await fs.readFile(backupFilePath, 'utf8');
        const unchanged = current.exists && current.content === originalContent;
        return {
          ok: true,
          step: {
            target: options.target,
            kind: options.kind,
            filePath: options.filePath,
            action: unchanged ? 'unchanged' : 'restore_backup',
            beforeContent: current.content,
            afterContent: originalContent,
            restoreMode: entry.original_mode ?? current.mode,
            diff: unchanged
              ? ''
              : createUnifiedDiff({
                  filePath: options.filePath,
                  beforeContent: current.content,
                  afterContent: originalContent,
                }),
          },
        };
      } catch (cause) {
        if (options.forceRestoreBackup) {
          return {
            ok: false,
            code: 'BACKUP_FILE_MISSING',
            message: `Backup file "${backupFilePath}" could not be read: ${cause instanceof Error ? cause.message : String(cause)}`,
          };
        }
        // Fall through to surgical removal if backup file is missing during default uninstall.
      }
    }
  }

  if (!current.exists || current.content === null) {
    return {
      ok: true,
      step: {
        target: options.target,
        kind: options.kind,
        filePath: options.filePath,
        action: 'unchanged',
        beforeContent: null,
        afterContent: null,
        restoreMode: null,
        diff: '',
      },
    };
  }

  // Surgical removal preserving all user edits made after `mb connect`.
  const jsonRemovers: Partial<
    Record<
      ConfigFileKind,
      (raw: string) =>
        | {
            readonly ok: true;
            readonly value: {
              readonly content: string;
              readonly removed: boolean;
              readonly isEmptyObject: boolean;
            };
          }
        | {
            readonly ok: false;
            readonly error: { readonly code: string; readonly message: string };
          }
    >
  > = {
    'claude-mcp': removeClaudeMcpConfig,
    'claude-settings': removeClaudeHooks,
    'codex-hooks': removeCodexHooksConfig,
    'antigravity-mcp': removeAntigravityMcpConfig,
    'antigravity-hooks': removeAntigravityHooksConfig,
  };

  const jsonRemover = jsonRemovers[options.kind];
  if (jsonRemover !== undefined) {
    const removed = jsonRemover(current.content);
    if (!removed.ok) {
      return { ok: false, code: removed.error.code, message: removed.error.message };
    }
    if (!removed.value.removed) {
      return {
        ok: true,
        step: {
          target: options.target,
          kind: options.kind,
          filePath: options.filePath,
          action: 'unchanged',
          beforeContent: current.content,
          afterContent: current.content,
          restoreMode: current.mode,
          diff: '',
        },
      };
    }
    const shouldDelete = entry?.existed === false && removed.value.isEmptyObject;
    const afterContent = shouldDelete ? null : removed.value.content;
    return {
      ok: true,
      step: {
        target: options.target,
        kind: options.kind,
        filePath: options.filePath,
        action: shouldDelete ? 'delete_created_file' : 'surgical_remove',
        beforeContent: current.content,
        afterContent,
        restoreMode: current.mode,
        diff: createUnifiedDiff({
          filePath: options.filePath,
          beforeContent: current.content,
          afterContent,
        }),
      },
    };
  }

  const removed = removeCodexMcpConfig(current.content);
  if (!removed.ok) {
    return { ok: false, code: removed.error.code, message: removed.error.message };
  }
  if (!removed.value.removed) {
    return {
      ok: true,
      step: {
        target: options.target,
        kind: options.kind,
        filePath: options.filePath,
        action: 'unchanged',
        beforeContent: current.content,
        afterContent: current.content,
        restoreMode: current.mode,
        diff: '',
      },
    };
  }
  const shouldDelete = entry?.existed === false && removed.value.isEmpty;
  const afterContent = shouldDelete ? null : removed.value.content;
  return {
    ok: true,
    step: {
      target: options.target,
      kind: options.kind,
      filePath: options.filePath,
      action: shouldDelete ? 'delete_created_file' : 'surgical_remove',
      beforeContent: current.content,
      afterContent,
      restoreMode: current.mode,
      diff: createUnifiedDiff({
        filePath: options.filePath,
        beforeContent: current.content,
        afterContent,
      }),
    },
  };
}

export async function runUninstallCommand(
  args: readonly string[],
  io: CliIo,
): Promise<CliExitCode> {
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
        'dry-run': { type: 'boolean', default: false },
        'restore-backup': { type: 'boolean', default: false },
        'backup-id': { type: 'string' },
        'keep-tokens': { type: 'boolean', default: false },
        'stop-daemon': { type: 'boolean', default: false },
        'base-dir': { type: 'string' },
        home: { type: 'string' },
        'claude-config': { type: 'string' },
        'claude-settings': { type: 'string' },
        'codex-config': { type: 'string' },
        'codex-hooks': { type: 'string' },
        'antigravity-mcp': { type: 'string' },
        'antigravity-hooks': { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    io.stderr(
      `Invalid arguments for "mb uninstall": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    io.stderr(UNINSTALL_HELP);
    return EXIT_USAGE;
  }

  const values = parsed.values;
  if (values['help'] === true) {
    io.stdout(UNINSTALL_HELP);
    return EXIT_OK;
  }

  const jsonOutput = values['json'] === true;
  const dryRun = values['dry-run'] === true;
  const keepTokens = values['keep-tokens'] === true;
  const stopDaemon = values['stop-daemon'] === true;
  const backupIdFlag = typeof values['backup-id'] === 'string' ? values['backup-id'] : undefined;
  const forceRestoreBackup = values['restore-backup'] === true || backupIdFlag !== undefined;

  const claudeFlag = values['claude'] === true;
  const codexFlag = values['codex'] === true;
  const antigravityFlag = values['antigravity'] === true;
  const anyExplicitFlag = claudeFlag || codexFlag || antigravityFlag;
  const uninstallClaude = claudeFlag || !anyExplicitFlag;
  const uninstallCodex = codexFlag || !anyExplicitFlag;
  const uninstallAntigravity = antigravityFlag || !anyExplicitFlag;
  const uninstallingAll = uninstallClaude && uninstallCodex && uninstallAntigravity;

  const targets: AgentKind[] = [];
  if (uninstallClaude) {
    targets.push('claude-code');
  }
  if (uninstallCodex) {
    targets.push('codex');
  }
  if (uninstallAntigravity) {
    targets.push('antigravity');
  }

  const homeFlag = typeof values['home'] === 'string' ? values['home'] : undefined;
  const baseDirFlag = typeof values['base-dir'] === 'string' ? values['base-dir'] : undefined;
  const homeDir = resolveHomeDir(io, homeFlag);
  const daemonPaths = resolveDaemonPaths(io, { baseDirFlag, homeFlag });

  const backupResult = await loadBackupManifest(daemonPaths.backupsDir, backupIdFlag);
  if (!backupResult.ok) {
    return emitError(io, jsonOutput, backupResult.error.code, backupResult.error.message);
  }
  if (forceRestoreBackup && backupResult.value === null) {
    return emitError(
      io,
      jsonOutput,
      'BACKUP_NOT_FOUND',
      `No backup manifest found in "${daemonPaths.backupsDir}"`,
    );
  }

  const fileTargets: Array<{
    readonly target: AgentKind;
    readonly kind: ConfigFileKind;
    readonly filePath: string;
  }> = [];

  if (uninstallClaude) {
    fileTargets.push({
      target: 'claude-code',
      kind: 'claude-mcp',
      filePath: resolveClaudeConfigPath(
        io,
        homeDir,
        typeof values['claude-config'] === 'string' ? values['claude-config'] : undefined,
      ),
    });
    fileTargets.push({
      target: 'claude-code',
      kind: 'claude-settings',
      filePath: resolveClaudeSettingsPath(
        io,
        homeDir,
        typeof values['claude-settings'] === 'string' ? values['claude-settings'] : undefined,
      ),
    });
  }

  if (uninstallCodex) {
    fileTargets.push({
      target: 'codex',
      kind: 'codex-config',
      filePath: resolveCodexConfigPath(
        io,
        homeDir,
        typeof values['codex-config'] === 'string' ? values['codex-config'] : undefined,
      ),
    });
    fileTargets.push({
      target: 'codex',
      kind: 'codex-hooks',
      filePath: resolveCodexHooksPath(
        io,
        homeDir,
        typeof values['codex-hooks'] === 'string' ? values['codex-hooks'] : undefined,
      ),
    });
  }

  if (uninstallAntigravity) {
    fileTargets.push({
      target: 'antigravity',
      kind: 'antigravity-mcp',
      filePath: resolveAntigravityMcpConfigPath(
        io,
        homeDir,
        typeof values['antigravity-mcp'] === 'string' ? values['antigravity-mcp'] : undefined,
      ),
    });
    fileTargets.push({
      target: 'antigravity',
      kind: 'antigravity-hooks',
      filePath: resolveAntigravityHooksPath(
        io,
        homeDir,
        typeof values['antigravity-hooks'] === 'string' ? values['antigravity-hooks'] : undefined,
      ),
    });
  }

  const steps: PlannedUninstallStep[] = [];
  for (const item of fileTargets) {
    const planned = await planFileUninstall({
      target: item.target,
      kind: item.kind,
      filePath: item.filePath,
      backup: backupResult.value,
      forceRestoreBackup,
    });
    if (!planned.ok) {
      return emitError(io, jsonOutput, planned.code, planned.message);
    }
    steps.push(planned.step);
  }

  const clientsToRevoke: ClientKind[] = keepTokens
    ? []
    : uninstallingAll
      ? [...targets, 'cli']
      : [...targets];

  if (dryRun) {
    if (jsonOutput) {
      io.stdout(
        `${JSON.stringify(
          {
            ok: true,
            dry_run: true,
            targets,
            backup_id: backupResult.value?.manifest.backup_id ?? null,
            personal_vault_preserved: daemonPaths.vaultDir,
            tokens_to_revoke: clientsToRevoke,
            files: steps.map((s) => ({
              target: s.target,
              kind: s.kind,
              path: s.filePath,
              action: s.action,
              diff: s.diff,
            })),
          },
          null,
          2,
        )}\n`,
      );
    } else {
      const lines = [
        `Dry run for "mb uninstall" (targets: ${targets.join(', ')}) — no files were modified.`,
        '',
      ];
      for (const step of steps) {
        lines.push(`  [${step.action}] ${step.filePath}`);
        if (step.diff.length > 0) {
          lines.push('', step.diff.trimEnd(), '');
        }
      }
      if (clientsToRevoke.length > 0) {
        lines.push(`Tokens to revoke: ${clientsToRevoke.join(', ')}`);
      }
      lines.push(`Personal vault preserved: ${daemonPaths.vaultDir}`);
      io.stdout(`${lines.join('\n')}\n`);
    }
    return EXIT_OK;
  }

  let daemonStopped = false;
  if (stopDaemon) {
    const cliTokenResult = await resolveCliToken({
      defaultTokenFile: resolveClientTokenPath(daemonPaths.runDir, 'cli'),
      cwd: io.cwd,
      env: io.env,
    });
    const stopped = await stopDaemonProcess({
      socketPath: daemonPaths.socketPath,
      pidFilePath: daemonPaths.pidFilePath,
      cliToken: cliTokenResult.ok ? cliTokenResult.value : null,
    });
    if (!stopped.ok) {
      return emitError(io, jsonOutput, stopped.error.code, stopped.error.message);
    }
    daemonStopped = stopped.value.action === 'stopped';
  }

  for (const step of steps) {
    if (step.action === 'unchanged') {
      continue;
    }
    if (step.action === 'delete_created_file') {
      try {
        await fs.unlink(step.filePath);
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') {
          return emitError(
            io,
            jsonOutput,
            'UNINSTALL_IO_ERROR',
            `Failed to delete "${step.filePath}": ${cause instanceof Error ? cause.message : String(cause)}`,
          );
        }
      }
      continue;
    }

    if (step.afterContent !== null) {
      const saved = await writeFileAtomic(
        step.filePath,
        step.afterContent,
        step.restoreMode ?? 0o644,
      );
      if (!saved.ok) {
        return emitError(io, jsonOutput, saved.error.code, saved.error.message);
      }
    }
  }

  let revokedTokenIds: string[] = [];
  let removedTokenFiles: string[] = [];
  if (clientsToRevoke.length > 0) {
    const revoked = await revokeClientTokens({
      tokenStorePath: daemonPaths.tokenStorePath,
      runDir: daemonPaths.runDir,
      clients: clientsToRevoke,
    });
    if (!revoked.ok) {
      return emitError(io, jsonOutput, revoked.error.code, revoked.error.message);
    }
    revokedTokenIds = revoked.value.revokedIds;
    removedTokenFiles = revoked.value.removedFiles;
  }

  if (jsonOutput) {
    io.stdout(
      `${JSON.stringify(
        {
          ok: true,
          dry_run: false,
          targets,
          backup_id: backupResult.value?.manifest.backup_id ?? null,
          daemon_stopped: daemonStopped,
          revoked_token_ids: revokedTokenIds,
          removed_token_files: removedTokenFiles,
          personal_vault_preserved: daemonPaths.vaultDir,
          files: steps.map((s) => ({
            target: s.target,
            kind: s.kind,
            path: s.filePath,
            action: s.action,
          })),
        },
        null,
        2,
      )}\n`,
    );
  } else {
    const lines = [`Uninstalled Memory Box integration for: ${targets.join(', ')}`, ''];
    for (const step of steps) {
      lines.push(`  [${step.action}] ${step.filePath}`);
    }
    if (clientsToRevoke.length > 0) {
      lines.push(
        `  [tokens] revoked ${revokedTokenIds.length} token(s), removed ${removedTokenFiles.length} token file(s)`,
      );
    }
    if (daemonStopped) {
      lines.push('  [daemon] stopped');
    }
    lines.push('', `Personal vault preserved at: ${daemonPaths.vaultDir}`);
    io.stdout(`${lines.join('\n')}\n`);
  }

  return EXIT_OK;
}
