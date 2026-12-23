import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { SkillPackCache } from '@memorybox/core';
import type { ClientKind, LeaseStatusSummary } from '@memorybox/core';
import { loadSyncConfig, loadTelemetryConfig } from '@memorybox/daemon';
import {
  LocalStorage,
  PersonalVault,
  isFileKeyStoreOptIn,
  summarizeLeaseState,
} from '@memorybox/storage-local';
import {
  getDaemonStatus,
  inspectAntigravityHooksConfig,
  inspectAntigravityMcpConfig,
  inspectClaudeHooks,
  inspectClaudeMcpConfig,
  inspectClientTokens,
  inspectCodexHooksConfig,
  inspectCodexMcpConfig,
  resolveAntigravityHooksPath,
  resolveAntigravityMcpConfigPath,
  resolveClaudeConfigPath,
  resolveClaudeSettingsPath,
  resolveClientTokenPath,
  resolveCodexConfigPath,
  resolveCodexHooksPath,
  resolveDaemonPaths,
  resolveHomeDir,
  type TokenInspectionItem,
} from '../setup/index.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';
import { resolveCliToken } from '../uds-client.js';
import { loadProjectSkillLock, safeSkillError } from './skills.js';

const DOCTOR_HELP = `Usage: mb doctor [options]

Run local health diagnostics for Memory Box: Node.js version, Daemon UDS socket
and 0600 permissions, SQLite WAL/FTS5 integrity (via UDS health when Daemon is
running, respecting Invariant 1), 0600 client tokens, and Claude Code / Codex /
Antigravity CLI configuration status.

Options:
      --base-dir <dir>            Memory Box base directory (default: ~/.memorybox)
      --home <dir>                Home directory override (default: $HOME)
      --claude-config <file>      Override Claude MCP config path (default: ~/.claude.json)
      --claude-settings <file>    Override Claude settings path (default: ~/.claude/settings.json)
      --codex-config <file>       Override Codex config path (default: ~/.codex/config.toml)
      --codex-hooks <file>        Override Codex hooks path (default: ~/.codex/hooks.json)
      --antigravity-mcp <file>    Override Antigravity MCP config path (default: ~/.gemini/config/mcp_config.json)
      --antigravity-hooks <file>  Override Antigravity hooks path (default: ~/.gemini/config/hooks.json)
      --strict                    Exit with non-zero status on warnings as well as failures
      --json                      Print machine-readable JSON output
  -h, --help                      Show this help message
`;

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail';

export interface DoctorCheckResult {
  readonly id: string;
  readonly label: string;
  readonly status: DoctorCheckStatus;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readOptionalText(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw cause;
  }
}

function parseNodeMajor(version: string): number {
  const majorStr = version.split('.', 1)[0] ?? '0';
  const parsed = Number.parseInt(majorStr, 10);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function formatDoctorHuman(checks: readonly DoctorCheckResult[], okOverall: boolean): string {
  const lines = ['Memory Box Doctor', ''];
  for (const check of checks) {
    const badge =
      check.status === 'pass' ? '[PASS]' : check.status === 'warn' ? '[WARN]' : '[FAIL]';
    lines.push(`  ${badge} ${check.label}: ${check.message}`);
  }
  lines.push('');
  lines.push(okOverall ? 'Overall: HEALTHY' : 'Overall: ISSUES DETECTED');
  return `${lines.join('\n')}\n`;
}

function findTokenInspection(
  items: readonly TokenInspectionItem[],
  clientKind: ClientKind,
): TokenInspectionItem | undefined {
  return items.find((item) => item.clientKind === clientKind);
}

export async function runDoctorCommand(args: readonly string[], io: CliIo): Promise<CliExitCode> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        'base-dir': { type: 'string' },
        home: { type: 'string' },
        'claude-config': { type: 'string' },
        'claude-settings': { type: 'string' },
        'codex-config': { type: 'string' },
        'codex-hooks': { type: 'string' },
        'antigravity-mcp': { type: 'string' },
        'antigravity-hooks': { type: 'string' },
        strict: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    io.stderr(
      `Invalid arguments for "mb doctor": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    io.stderr(DOCTOR_HELP);
    return EXIT_USAGE;
  }

  const values = parsed.values;
  if (values['help'] === true) {
    io.stdout(DOCTOR_HELP);
    return EXIT_OK;
  }

  const strict = values['strict'] === true;
  const jsonOutput = values['json'] === true;
  const homeFlag = typeof values['home'] === 'string' ? values['home'] : undefined;
  const baseDirFlag = typeof values['base-dir'] === 'string' ? values['base-dir'] : undefined;

  const homeDir = resolveHomeDir(io, homeFlag);
  const daemonPaths = resolveDaemonPaths(io, { baseDirFlag, homeFlag });
  const claudeConfigPath = resolveClaudeConfigPath(
    io,
    homeDir,
    typeof values['claude-config'] === 'string' ? values['claude-config'] : undefined,
  );
  const claudeSettingsPath = resolveClaudeSettingsPath(
    io,
    homeDir,
    typeof values['claude-settings'] === 'string' ? values['claude-settings'] : undefined,
  );
  const codexConfigPath = resolveCodexConfigPath(
    io,
    homeDir,
    typeof values['codex-config'] === 'string' ? values['codex-config'] : undefined,
  );
  const codexHooksPath = resolveCodexHooksPath(
    io,
    homeDir,
    typeof values['codex-hooks'] === 'string' ? values['codex-hooks'] : undefined,
  );
  const antigravityMcpPath = resolveAntigravityMcpConfigPath(
    io,
    homeDir,
    typeof values['antigravity-mcp'] === 'string' ? values['antigravity-mcp'] : undefined,
  );
  const antigravityHooksPath = resolveAntigravityHooksPath(
    io,
    homeDir,
    typeof values['antigravity-hooks'] === 'string' ? values['antigravity-hooks'] : undefined,
  );

  const checks: DoctorCheckResult[] = [];

  // 1. Node.js runtime >= 22
  const nodeVersion = process.versions.node;
  const nodeMajor = parseNodeMajor(nodeVersion);
  checks.push({
    id: 'node_version',
    label: 'Node.js runtime',
    status: nodeMajor >= 22 ? 'pass' : 'fail',
    message:
      nodeMajor >= 22
        ? `v${nodeVersion} (>= 22 required)`
        : `v${nodeVersion} is unsupported (Node.js >= 22 LTS required)`,
    details: { version: nodeVersion, major: nodeMajor },
  });

  // 2. Personal vault
  const vaultExists = await fileExists(daemonPaths.vaultDir);
  if (!vaultExists) {
    checks.push({
      id: 'personal_vault',
      label: 'Personal vault',
      status: 'warn',
      message: `Not initialized yet at "${daemonPaths.vaultDir}" (run "mb connect" or "mb daemon start")`,
      details: { path: daemonPaths.vaultDir },
    });
  } else {
    const vault = new PersonalVault(daemonPaths.vaultDir);
    const listed = await vault.listMarkdownFiles();
    if (!listed.ok) {
      checks.push({
        id: 'personal_vault',
        label: 'Personal vault',
        status: 'fail',
        message: listed.error.message,
        details: { path: daemonPaths.vaultDir },
      });
    } else {
      checks.push({
        id: 'personal_vault',
        label: 'Personal vault',
        status: 'pass',
        message: `${daemonPaths.vaultDir} (${listed.value.length} canonical Markdown file(s))`,
        details: { path: daemonPaths.vaultDir, markdown_files: listed.value.length },
      });
    }
  }

  // Inspect Claude, Codex & Antigravity config files early so token checks know which clients are connected.
  let claudeConfigRaw: string | null = null;
  let claudeSettingsRaw: string | null = null;
  let codexConfigRaw: string | null = null;
  let codexHooksRaw: string | null = null;
  let antigravityMcpRaw: string | null = null;
  let antigravityHooksRaw: string | null = null;
  try {
    claudeConfigRaw = await readOptionalText(claudeConfigPath);
    claudeSettingsRaw = await readOptionalText(claudeSettingsPath);
    codexConfigRaw = await readOptionalText(codexConfigPath);
    codexHooksRaw = await readOptionalText(codexHooksPath);
    antigravityMcpRaw = await readOptionalText(antigravityMcpPath);
    antigravityHooksRaw = await readOptionalText(antigravityHooksPath);
  } catch (cause) {
    checks.push({
      id: 'config_io',
      label: 'Agent config I/O',
      status: 'fail',
      message: `Failed reading agent config files: ${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }

  const claudeMcp = inspectClaudeMcpConfig(claudeConfigRaw);
  const claudeHook = inspectClaudeHooks(claudeSettingsRaw);
  const codexMcp = inspectCodexMcpConfig(codexConfigRaw);
  const codexHook = inspectCodexHooksConfig(codexHooksRaw);
  const antigravityMcp = inspectAntigravityMcpConfig(antigravityMcpRaw);
  const antigravityHook = inspectAntigravityHooksConfig(antigravityHooksRaw);

  // 3. Tokens (0600 + store verification)
  const tokenInspection = await inspectClientTokens({
    tokenStorePath: daemonPaths.tokenStorePath,
    runDir: daemonPaths.runDir,
    clients: ['cli', 'claude-code', 'codex', 'antigravity'],
  });

  const cliTokenInfo = findTokenInspection(tokenInspection.items, 'cli');
  const claudeTokenInfo = findTokenInspection(tokenInspection.items, 'claude-code');
  const codexTokenInfo = findTokenInspection(tokenInspection.items, 'codex');
  const antigravityTokenInfo = findTokenInspection(tokenInspection.items, 'antigravity');

  const tokenFailures: string[] = [];
  const tokenWarnings: string[] = [];

  if (!tokenInspection.storeExists) {
    tokenFailures.push(`tokens.json missing at "${daemonPaths.tokenStorePath}"`);
  } else if (!tokenInspection.storeSecurePermissions || tokenInspection.storeError !== null) {
    tokenFailures.push(tokenInspection.storeError ?? 'tokens.json has insecure permissions');
  }

  if (cliTokenInfo === undefined || !cliTokenInfo.valid) {
    tokenFailures.push(`cli token invalid (${cliTokenInfo?.message ?? 'missing'})`);
  }

  const anyAgentConnected =
    claudeMcp.configured || codexMcp.configured || antigravityMcp.configured;

  for (const [label, info, isConfigured] of [
    ['claude-code', claudeTokenInfo, claudeMcp.configured],
    ['codex', codexTokenInfo, codexMcp.configured],
    ['antigravity', antigravityTokenInfo, antigravityMcp.configured],
  ] as const) {
    if (info === undefined) {
      continue;
    }
    if (info.exists && !info.securePermissions) {
      tokenFailures.push(`${label} token has insecure permissions ${info.modeOctal ?? 'unknown'}`);
    } else if (isConfigured && !info.valid) {
      tokenFailures.push(`${label} token invalid (${info.message})`);
    } else if (!info.exists && !isConfigured) {
      if (!anyAgentConnected) {
        tokenWarnings.push(`${label} token not provisioned (client not connected)`);
      }
    } else if (info.exists && !info.valid) {
      tokenFailures.push(`${label} token invalid (${info.message})`);
    }
  }

  const connectedTokenLabels = [
    'cli',
    ...(claudeMcp.configured ? ['claude-code'] : []),
    ...(codexMcp.configured ? ['codex'] : []),
    ...(antigravityMcp.configured ? ['antigravity'] : []),
  ];

  checks.push({
    id: 'tokens',
    label: 'Client tokens (0600)',
    status: tokenFailures.length > 0 ? 'fail' : tokenWarnings.length > 0 ? 'warn' : 'pass',
    message:
      tokenFailures.length > 0
        ? tokenFailures.join('; ')
        : tokenWarnings.length > 0
          ? `Store OK (${tokenInspection.storeModeOctal ?? '0600'}); ${tokenWarnings.join('; ')}`
          : `Store (${tokenInspection.storeModeOctal ?? '0600'}) and ${connectedTokenLabels.join('/')} tokens valid`,
    details: {
      store_path: daemonPaths.tokenStorePath,
      store_mode: tokenInspection.storeModeOctal,
      clients: tokenInspection.items,
    },
  });

  // 4. Daemon UDS socket & health
  const cliTokenResolved = await resolveCliToken({
    defaultTokenFile: resolveClientTokenPath(daemonPaths.runDir, 'cli'),
    cwd: io.cwd,
    env: io.env,
  });
  const daemonStatus = await getDaemonStatus({
    socketPath: daemonPaths.socketPath,
    pidFilePath: daemonPaths.pidFilePath,
    cliToken: cliTokenResolved.ok ? cliTokenResolved.value : null,
  });

  if (!daemonStatus.running) {
    checks.push({
      id: 'daemon_socket',
      label: 'Local Daemon & UDS socket',
      status: 'fail',
      message: daemonStatus.socketExists
        ? `Socket "${daemonPaths.socketPath}" exists but is not responding (run "mb daemon start")`
        : `Daemon is not running at "${daemonPaths.socketPath}" (run "mb daemon start")`,
      details: {
        running: false,
        socket_path: daemonPaths.socketPath,
        pid_file_stale: daemonStatus.pidFileStale,
      },
    });
  } else if (!daemonStatus.socketSecurePermissions) {
    checks.push({
      id: 'daemon_socket',
      label: 'Local Daemon & UDS socket',
      status: 'fail',
      message: `Socket "${daemonPaths.socketPath}" has insecure mode ${daemonStatus.socketModeOctal ?? 'unknown'} (expected 0600)`,
      details: {
        running: true,
        pid: daemonStatus.pid,
        socket_mode: daemonStatus.socketModeOctal,
      },
    });
  } else if (daemonStatus.health === null) {
    checks.push({
      id: 'daemon_socket',
      label: 'Local Daemon & UDS socket',
      status: 'fail',
      message: `Daemon socket active (${daemonStatus.socketModeOctal ?? '0600'}) but health check failed: ${daemonStatus.healthError ?? 'missing valid CLI token'}`,
      details: {
        running: true,
        pid: daemonStatus.pid,
        socket_mode: daemonStatus.socketModeOctal,
      },
    });
  } else {
    checks.push({
      id: 'daemon_socket',
      label: 'Local Daemon & UDS socket',
      status: 'pass',
      message: `Running (pid=${daemonStatus.health.pid}, mode=${daemonStatus.socketModeOctal ?? '0600'}, uptime=${daemonStatus.health.uptime_ms}ms)`,
      details: {
        running: true,
        pid: daemonStatus.health.pid,
        uptime_ms: daemonStatus.health.uptime_ms,
        socket_path: daemonPaths.socketPath,
        socket_mode: daemonStatus.socketModeOctal,
      },
    });
  }

  // 5. SQLite WAL & FTS5 integrity (Invariant 1: via UDS health when Daemon is running!)
  if (daemonStatus.running) {
    if (daemonStatus.health === null) {
      checks.push({
        id: 'sqlite_integrity',
        label: 'SQLite WAL & FTS5',
        status: 'fail',
        message:
          'Cannot inspect SQLite while Daemon is running without a valid CLI health response (Invariant 1)',
      });
    } else {
      const p = daemonStatus.health.sqlite_pragmas;
      const integrity = daemonStatus.health.sqlite_integrity;
      const pragmasOk =
        p.journal_mode.toLowerCase() === 'wal' &&
        p.synchronous === 1 &&
        p.foreign_keys === 1 &&
        p.busy_timeout === 5000;
      const quickOk = integrity?.quick_check_ok ?? true;
      const ftsOk = integrity?.fts5_ready ?? true;

      checks.push({
        id: 'sqlite_integrity',
        label: 'SQLite WAL & FTS5',
        status: pragmasOk && quickOk && ftsOk ? 'pass' : 'fail',
        message:
          pragmasOk && quickOk && ftsOk
            ? `WAL/PRAGMAs OK, quick_check=ok, FTS5 ready (${integrity?.item_count ?? 0} indexed item(s), via Daemon UDS)`
            : `SQLite check failed (journal_mode=${p.journal_mode}, sync=${p.synchronous}, fk=${p.foreign_keys}, busy=${p.busy_timeout}, quick_check=${String(quickOk)}, fts5=${String(ftsOk)})`,
        details: {
          mode: 'daemon-uds',
          pragmas: p,
          integrity: integrity ?? null,
        },
      });
    }
  } else {
    const dbExists = await fileExists(daemonPaths.dbPath);
    if (!dbExists) {
      checks.push({
        id: 'sqlite_integrity',
        label: 'SQLite WAL & FTS5',
        status: 'warn',
        message: `Database not created yet at "${daemonPaths.dbPath}" (start Daemon or run "mb reindex")`,
        details: { mode: 'offline', db_path: daemonPaths.dbPath },
      });
    } else {
      const opened = LocalStorage.open({
        vaultDir: daemonPaths.vaultDir,
        dbPath: daemonPaths.dbPath,
      });
      if (!opened.ok) {
        checks.push({
          id: 'sqlite_integrity',
          label: 'SQLite WAL & FTS5',
          status: 'fail',
          message: `Failed to open SQLite offline: ${opened.error.message}`,
          details: { mode: 'offline', db_path: daemonPaths.dbPath },
        });
      } else {
        try {
          const p = opened.value.getPragmaStatus();
          const integrity = opened.value.checkIntegrity();
          const pragmasOk =
            p.journal_mode.toLowerCase() === 'wal' &&
            p.synchronous === 1 &&
            p.foreign_keys === 1 &&
            p.busy_timeout === 5000;
          checks.push({
            id: 'sqlite_integrity',
            label: 'SQLite WAL & FTS5',
            status: pragmasOk && integrity.quick_check_ok && integrity.fts5_ready ? 'pass' : 'fail',
            message:
              pragmasOk && integrity.quick_check_ok && integrity.fts5_ready
                ? `WAL/PRAGMAs OK, quick_check=ok, FTS5 ready (${integrity.item_count} indexed item(s), offline check)`
                : `SQLite offline integrity check failed`,
            details: {
              mode: 'offline',
              pragmas: p,
              integrity,
            },
          });
        } finally {
          opened.value.close();
        }
      }
    }
  }

  // 6. Claude Code configuration
  if (claudeMcp.parseError !== null) {
    checks.push({
      id: 'claude_code',
      label: 'Claude Code config',
      status: 'fail',
      message: claudeMcp.parseError,
      details: { config_path: claudeConfigPath },
    });
  } else if (!claudeMcp.configured) {
    checks.push({
      id: 'claude_code',
      label: 'Claude Code config',
      status: anyAgentConnected ? 'pass' : 'warn',
      message: anyAgentConnected
        ? `Not connected (optional — run "mb connect --claude" to enable)`
        : `Not connected in "${claudeConfigPath}" (run "mb connect --claude")`,
      details: { config_path: claudeConfigPath, configured: false },
    });
  } else {
    const issues: string[] = [];
    if (claudeMcp.command === null || !(await fileExists(claudeMcp.command))) {
      issues.push(`command not found (${claudeMcp.command ?? 'missing'})`);
    }
    const shimArg = claudeMcp.args[0];
    if (shimArg === undefined || !(await fileExists(shimArg))) {
      issues.push(`mcp-shim not found (${shimArg ?? 'missing'})`);
    }
    const configuredSocket = claudeMcp.env['MEMORYBOX_SOCKET_PATH'];
    if (
      configuredSocket !== undefined &&
      path.resolve(configuredSocket) !== path.resolve(daemonPaths.socketPath)
    ) {
      issues.push(`socket mismatch (${configuredSocket} != ${daemonPaths.socketPath})`);
    }
    const configuredTokenFile = claudeMcp.env['MEMORYBOX_TOKEN_FILE'];
    if (configuredTokenFile === undefined || !(await fileExists(configuredTokenFile))) {
      issues.push(`token file missing (${configuredTokenFile ?? 'unset'})`);
    } else if (claudeTokenInfo !== undefined && !claudeTokenInfo.valid) {
      issues.push(`token invalid (${claudeTokenInfo.message})`);
    }
    if (claudeHook.parseError !== null) {
      issues.push(`settings.json error: ${claudeHook.parseError}`);
    }

    checks.push({
      id: 'claude_code',
      label: 'Claude Code config',
      status: issues.length > 0 ? 'fail' : 'pass',
      message:
        issues.length > 0
          ? issues.join('; ')
          : `Connected in "${claudeConfigPath}" (hooks: SessionStart=${claudeHook.sessionStartConfigured ? 'installed' : 'not installed'}, Stop=${claudeHook.stopConfigured ? 'installed' : 'not installed'})`,
      details: {
        config_path: claudeConfigPath,
        settings_path: claudeSettingsPath,
        command: claudeMcp.command,
        args: claudeMcp.args,
        hook_installed: claudeHook.configured,
        session_start_hook_installed: claudeHook.sessionStartConfigured,
        stop_hook_installed: claudeHook.stopConfigured,
      },
    });
  }

  // 7. OpenAI Codex configuration
  if (!codexMcp.configured) {
    checks.push({
      id: 'codex',
      label: 'OpenAI Codex config',
      status: anyAgentConnected ? 'pass' : 'warn',
      message: anyAgentConnected
        ? `Not connected (optional — run "mb connect --codex" to enable)`
        : `Not connected in "${codexConfigPath}" (run "mb connect --codex")`,
      details: { config_path: codexConfigPath, hooks_path: codexHooksPath, configured: false },
    });
  } else {
    const issues: string[] = [];
    if (codexMcp.command === null || !(await fileExists(codexMcp.command))) {
      issues.push(`command not found (${codexMcp.command ?? 'missing'})`);
    }
    const shimArg = codexMcp.args[0];
    if (shimArg === undefined || !(await fileExists(shimArg))) {
      issues.push(`mcp-shim not found (${shimArg ?? 'missing'})`);
    }
    const configuredSocket = codexMcp.env['MEMORYBOX_SOCKET_PATH'];
    if (
      configuredSocket !== undefined &&
      path.resolve(configuredSocket) !== path.resolve(daemonPaths.socketPath)
    ) {
      issues.push(`socket mismatch (${configuredSocket} != ${daemonPaths.socketPath})`);
    }
    const configuredTokenFile = codexMcp.env['MEMORYBOX_TOKEN_FILE'];
    if (configuredTokenFile === undefined || !(await fileExists(configuredTokenFile))) {
      issues.push(`token file missing (${configuredTokenFile ?? 'unset'})`);
    } else if (codexTokenInfo !== undefined && !codexTokenInfo.valid) {
      issues.push(`token invalid (${codexTokenInfo.message})`);
    }
    if (codexHook.parseError !== null) {
      issues.push(`hooks.json error: ${codexHook.parseError}`);
    }

    checks.push({
      id: 'codex',
      label: 'OpenAI Codex config',
      status: issues.length > 0 ? 'fail' : 'pass',
      message:
        issues.length > 0
          ? issues.join('; ')
          : `Connected in "${codexConfigPath}" (hooks: SessionStart=${codexHook.sessionStartConfigured ? 'installed' : 'not installed'}, Stop=${codexHook.stopConfigured ? 'installed' : 'not installed'})`,
      details: {
        config_path: codexConfigPath,
        hooks_path: codexHooksPath,
        command: codexMcp.command,
        args: codexMcp.args,
        hook_installed: codexHook.configured,
        session_start_hook_installed: codexHook.sessionStartConfigured,
        stop_hook_installed: codexHook.stopConfigured,
      },
    });
  }

  // 8. Antigravity CLI configuration
  if (antigravityMcp.parseError !== null) {
    checks.push({
      id: 'antigravity',
      label: 'Antigravity CLI config',
      status: 'fail',
      message: antigravityMcp.parseError,
      details: { config_path: antigravityMcpPath, hooks_path: antigravityHooksPath },
    });
  } else if (!antigravityMcp.configured) {
    checks.push({
      id: 'antigravity',
      label: 'Antigravity CLI config',
      status: anyAgentConnected ? 'pass' : 'warn',
      message: anyAgentConnected
        ? `Not connected (optional — run "mb connect --antigravity" to enable)`
        : `Not connected in "${antigravityMcpPath}" (run "mb connect --antigravity")`,
      details: {
        config_path: antigravityMcpPath,
        hooks_path: antigravityHooksPath,
        configured: false,
      },
    });
  } else {
    const issues: string[] = [];
    if (antigravityMcp.command === null || !(await fileExists(antigravityMcp.command))) {
      issues.push(`command not found (${antigravityMcp.command ?? 'missing'})`);
    }
    const shimArg = antigravityMcp.args[0];
    if (shimArg === undefined || !(await fileExists(shimArg))) {
      issues.push(`mcp-shim not found (${shimArg ?? 'missing'})`);
    }
    const configuredSocket = antigravityMcp.env['MEMORYBOX_SOCKET_PATH'];
    if (
      configuredSocket !== undefined &&
      path.resolve(configuredSocket) !== path.resolve(daemonPaths.socketPath)
    ) {
      issues.push(`socket mismatch (${configuredSocket} != ${daemonPaths.socketPath})`);
    }
    const configuredTokenFile = antigravityMcp.env['MEMORYBOX_TOKEN_FILE'];
    if (configuredTokenFile === undefined || !(await fileExists(configuredTokenFile))) {
      issues.push(`token file missing (${configuredTokenFile ?? 'unset'})`);
    } else if (antigravityTokenInfo !== undefined && !antigravityTokenInfo.valid) {
      issues.push(`token invalid (${antigravityTokenInfo.message})`);
    }
    if (antigravityHook.parseError !== null) {
      issues.push(`hooks.json error: ${antigravityHook.parseError}`);
    }

    checks.push({
      id: 'antigravity',
      label: 'Antigravity CLI config',
      status: issues.length > 0 ? 'fail' : 'pass',
      message:
        issues.length > 0
          ? issues.join('; ')
          : `Connected in "${antigravityMcpPath}" (hooks: SessionStart=${antigravityHook.sessionStartConfigured ? 'installed' : 'not installed'}, Stop=${antigravityHook.stopConfigured ? 'installed' : 'not installed'})`,
      details: {
        config_path: antigravityMcpPath,
        hooks_path: antigravityHooksPath,
        command: antigravityMcp.command,
        args: antigravityMcp.args,
        eager_tools: antigravityMcp.eagerTools,
        hook_installed: antigravityHook.configured,
        session_start_hook_installed: antigravityHook.sessionStartConfigured,
        stop_hook_installed: antigravityHook.stopConfigured,
      },
    });
  }

  // 8. Corporate cache & 7-day Ed25519 lease status
  const cacheExists = await fileExists(daemonPaths.cacheDir);
  let leaseSummaries: LeaseStatusSummary[] = [];
  let leaseInspectionMode: 'daemon-uds' | 'offline' = 'offline';
  let fileKeyStoreActive = isFileKeyStoreOptIn(io.env);
  let keystoreBackend: string | null = null;
  let leaseInspectionError: string | null = null;

  if (daemonStatus.running) {
    leaseInspectionMode = 'daemon-uds';
    if (daemonStatus.health !== null) {
      leaseSummaries = daemonStatus.health.leases ?? [];
      fileKeyStoreActive = daemonStatus.health.file_keystore_opt_in === true || fileKeyStoreActive;
      keystoreBackend = daemonStatus.health.keystore_backend ?? null;
    } else {
      leaseInspectionError =
        'Cannot inspect corporate lease state while Daemon is running without a valid CLI health response (Invariant 1)';
    }
  } else if (await fileExists(daemonPaths.dbPath)) {
    const syncConfigResult = await loadSyncConfig({
      baseDir: daemonPaths.baseDir,
      env: io.env,
    });
    const hubPublicKey = syncConfigResult.ok ? syncConfigResult.value.hubPublicKeyPem : null;
    const opened = LocalStorage.open({
      vaultDir: daemonPaths.vaultDir,
      dbPath: daemonPaths.dbPath,
    });
    if (opened.ok) {
      try {
        const listed = opened.value.listLeaseStates();
        if (listed.ok) {
          leaseSummaries = listed.value.map((record) =>
            summarizeLeaseState(record, { hubPublicKey }),
          );
        } else {
          leaseInspectionError = listed.error.message;
        }
      } finally {
        opened.value.close();
      }
    } else {
      leaseInspectionError = opened.error.message;
    }
  }

  if (leaseInspectionError !== null) {
    checks.push({
      id: 'corporate_lease',
      label: 'Corporate lease & cache',
      status: 'fail',
      message: leaseInspectionError,
      details: {
        mode: leaseInspectionMode,
        cache_dir: daemonPaths.cacheDir,
      },
    });
  } else if (leaseSummaries.length === 0) {
    const baseMsg = cacheExists
      ? `Local-only mode (no corporate lease recorded; cache dir present at "${daemonPaths.cacheDir}")`
      : 'Local-only mode (no corporate tenant configured; personal vault operates offline indefinitely)';
    checks.push({
      id: 'corporate_lease',
      label: 'Corporate lease & cache',
      status: fileKeyStoreActive ? 'warn' : 'pass',
      message: fileKeyStoreActive
        ? `${baseMsg}; MEMORYBOX_ALLOW_FILE_KEYSTORE=1 opt-in file keystore active`
        : baseMsg,
      details: {
        mode: leaseInspectionMode,
        cache_dir: daemonPaths.cacheDir,
        local_only: true,
        file_keystore_opt_in: fileKeyStoreActive,
        keystore_backend: keystoreBackend,
        leases: [],
      },
    });
  } else {
    const failedLeases = leaseSummaries.filter(
      (lease) =>
        lease.state === 'lease_expired' ||
        lease.state === 'lease_revoked' ||
        lease.state === 'clock_rollback' ||
        lease.state === 'lease_invalid',
    );
    const expiringLeases = leaseSummaries.filter((lease) => lease.state === 'expiring_soon');

    const leaseStatus: DoctorCheckStatus =
      failedLeases.length > 0
        ? 'fail'
        : expiringLeases.length > 0 || fileKeyStoreActive
          ? 'warn'
          : 'pass';

    const parts = leaseSummaries.map((lease) => `${lease.tenant_id}: ${lease.message}`);
    if (fileKeyStoreActive) {
      parts.push('MEMORYBOX_ALLOW_FILE_KEYSTORE=1 opt-in file keystore active');
    }
    if (failedLeases.length > 0) {
      parts.push('personal vault remains operational offline');
    }

    checks.push({
      id: 'corporate_lease',
      label: 'Corporate lease & cache',
      status: leaseStatus,
      message: parts.join('; '),
      details: {
        mode: leaseInspectionMode,
        cache_dir: daemonPaths.cacheDir,
        local_only: false,
        file_keystore_opt_in: fileKeyStoreActive,
        keystore_backend: keystoreBackend,
        leases: leaseSummaries,
      },
    });
  }

  try {
    const cache = new SkillPackCache(daemonPaths.baseDir);
    const installed = await cache.selected();
    const lock = await loadProjectSkillLock(io.cwd);
    if (lock !== undefined) await cache.selected(lock);
    checks.push({
      id: 'skill_packs',
      label: 'Skill Pack integrity',
      status: 'pass',
      message:
        installed.length === 0
          ? 'No installed packs'
          : `Verified ${installed.length} active pack(s)`,
    });
  } catch (error) {
    checks.push({
      id: 'skill_packs',
      label: 'Skill Pack integrity',
      status: 'fail',
      message: safeSkillError(error),
    });
  }

  // 9. Local opt-in telemetry status (100% local, zero phone-home)
  if (daemonStatus.running && daemonStatus.health !== null) {
    const enabled = daemonStatus.health.telemetry_enabled === true;
    const warning = daemonStatus.health.telemetry_config_warning ?? null;
    checks.push({
      id: 'local_telemetry',
      label: 'Local telemetry',
      status: warning !== null ? 'warn' : 'pass',
      message:
        warning !== null
          ? `disabled (${warning})`
          : enabled
            ? 'enabled (local-only, zero phone-home)'
            : 'disabled (opt-in; run "mb telemetry enable" to collect local metrics)',
      details: {
        mode: 'daemon-uds',
        enabled,
        local_only: true,
        phone_home: false,
        config_path: daemonPaths.telemetryConfigPath,
        warning,
      },
    });
  } else {
    const telemetryLoaded = await loadTelemetryConfig(daemonPaths.telemetryConfigPath);
    checks.push({
      id: 'local_telemetry',
      label: 'Local telemetry',
      status: telemetryLoaded.warning !== null ? 'warn' : 'pass',
      message:
        telemetryLoaded.warning !== null
          ? `disabled (${telemetryLoaded.warning})`
          : telemetryLoaded.config.enabled
            ? `enabled (local-only, zero phone-home; retention=${telemetryLoaded.config.retention_days}d, max=${telemetryLoaded.config.max_events})`
            : 'disabled (opt-in; run "mb telemetry enable" to collect local metrics)',
      details: {
        mode: 'offline',
        enabled: telemetryLoaded.config.enabled,
        local_only: true,
        phone_home: false,
        config_path: telemetryLoaded.configPath,
        warning: telemetryLoaded.warning,
      },
    });
  }

  const hasFail = checks.some((c) => c.status === 'fail');
  const hasWarn = checks.some((c) => c.status === 'warn');
  const okOverall = !hasFail && (!strict || !hasWarn);

  if (jsonOutput) {
    io.stdout(
      `${JSON.stringify(
        {
          ok: okOverall,
          strict,
          base_dir: daemonPaths.baseDir,
          checks,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    io.stdout(formatDoctorHuman(checks, okOverall));
  }

  return okOverall ? EXIT_OK : EXIT_FAILURE;
}
