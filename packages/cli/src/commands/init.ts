import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import type { AgentKind } from '@memorybox/core';
import {
  DEFAULT_CONSTITUTION_DIR,
  DEFAULT_CONSTITUTION_TARGETS,
  GitHandoffMetadataProvider,
  LOCAL_HANDOFF_REL_PATH,
  PassiveHandoffEngine,
  compileConstitution,
  ensureGitInfoExclude,
  hasGitStateChanged,
  type ConstitutionCompileReport,
} from '@memorybox/daemon';
import { LocalStorage } from '@memorybox/storage-local';
import {
  resolveAntigravityHooksPath,
  resolveAntigravityMcpConfigPath,
  resolveClaudeConfigPath,
  resolveClaudeSettingsPath,
  resolveClientTokenPath,
  resolveCodexConfigPath,
  resolveCodexHooksPath,
  resolveDaemonPaths,
  resolveHomeDir,
  writeFileAtomic,
} from '../setup/index.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CliExitCode, type CliIo } from '../types.js';
import { callDaemonHandoff, isDaemonSocketActive, resolveCliToken } from '../uds-client.js';
import { runConnectCommand } from './connect.js';

const STARTER_CONSTITUTION_FILENAME = '00-core.md';
const STARTER_CONSTITUTION_CONTENT = `# Project Constitution

Add durable repository rules, architectural constraints, and commit/testing standards here.
Run \`mb compile\` after editing files in \`.memorybox/constitution/\` to refresh \`AGENTS.md\` and \`CLAUDE.md\`.
`;

const INIT_HELP = `Usage: mb init [options]

One-time, idempotent repository onboarding for Memory Box:
  1. Ensures .memorybox/constitution/ and .git/info/exclude (never touches .gitignore)
  2. Compiles & injects the Constitution + natural-usage protocol into AGENTS.md / CLAUDE.md
  3. Auto-detects installed agents (or connects requested targets) and validates MCP + hooks
  4. Captures an initial passive HandoffPacket if missing or drifted

Agent Connection Targets (optional — default auto-detects installed CLIs in $HOME):
      --all                       Connect Claude Code, OpenAI Codex, and Antigravity CLI
      --claude                    Connect Claude Code
      --codex                     Connect OpenAI Codex
      --antigravity               Connect Antigravity CLI (agy)
      --no-connect                Skip global agent MCP/hooks connection step

Options:
  -r, --repo <dir>                Repository root directory (default: current directory)
  -t, --targets <list>            Comma-separated constitution targets (default: ${DEFAULT_CONSTITUTION_TARGETS.join(',')})
      --no-hooks                  Skip installing agent hooks during connection
      --no-handoff                Skip initial passive handoff capture
      --dry-run                   Preview actions without writing files
      --base-dir <dir>            Memory Box base directory (default: ~/.memorybox)
      --home <dir>                Home directory override (default: $HOME)
      --claude-config <file>      Override Claude MCP config path
      --claude-settings <file>    Override Claude settings path
      --codex-config <file>       Override Codex config path
      --codex-hooks <file>        Override Codex hooks path
      --antigravity-mcp <file>    Override Antigravity MCP config path
      --antigravity-hooks <file>  Override Antigravity hooks path
      --node-bin <path>           Override Node.js executable path
      --shim-bin <path>           Override memorybox-mcp-shim entrypoint path
      --cli-bin <path>            Override mb CLI entrypoint path
      --socket <path>             Daemon Unix Domain Socket path override
      --token-file <file>         CLI auth token file override
      --json                      Print machine-readable JSON output
  -h, --help                      Show this help message
`;

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function listConstitutionMarkdownFiles(constitutionDir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(constitutionDir, { withFileTypes: true });
    return entries
      .filter(
        (entry) => entry.isFile() && !entry.name.startsWith('.') && entry.name.endsWith('.md'),
      )
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

async function detectInstalledAgents(options: {
  readonly io: CliIo;
  readonly homeDir: string;
  readonly claudeConfigFlag?: string;
  readonly claudeSettingsFlag?: string;
  readonly codexConfigFlag?: string;
  readonly codexHooksFlag?: string;
  readonly antigravityMcpFlag?: string;
  readonly antigravityHooksFlag?: string;
}): Promise<AgentKind[]> {
  const detected: AgentKind[] = [];

  const claudeCandidates = [
    resolveClaudeConfigPath(options.io, options.homeDir, options.claudeConfigFlag),
    path.dirname(
      resolveClaudeSettingsPath(options.io, options.homeDir, options.claudeSettingsFlag),
    ),
  ];
  for (const candidate of claudeCandidates) {
    if (await pathExists(candidate)) {
      detected.push('claude-code');
      break;
    }
  }

  const codexCandidates = [
    path.dirname(resolveCodexConfigPath(options.io, options.homeDir, options.codexConfigFlag)),
    resolveCodexConfigPath(options.io, options.homeDir, options.codexConfigFlag),
    resolveCodexHooksPath(options.io, options.homeDir, options.codexHooksFlag),
  ];
  for (const candidate of codexCandidates) {
    if (await pathExists(candidate)) {
      detected.push('codex');
      break;
    }
  }

  const agyMcpPath = resolveAntigravityMcpConfigPath(
    options.io,
    options.homeDir,
    options.antigravityMcpFlag,
  );
  const agyHooksPath = resolveAntigravityHooksPath(
    options.io,
    options.homeDir,
    options.antigravityHooksFlag,
  );
  const agyCandidates = [
    path.join(options.homeDir, '.gemini'),
    path.dirname(agyMcpPath),
    agyMcpPath,
    agyHooksPath,
  ];
  for (const candidate of agyCandidates) {
    if (await pathExists(candidate)) {
      detected.push('antigravity');
      break;
    }
  }

  return detected;
}

function emitError(io: CliIo, jsonOutput: boolean, code: string, message: string): CliExitCode {
  if (jsonOutput) {
    io.stderr(`${JSON.stringify({ ok: false, error: { code, message } })}\n`);
  } else {
    io.stderr(`[${code}] ${message}\n`);
  }
  return EXIT_FAILURE;
}

interface InitConnectSummary {
  readonly status: 'connected' | 'up_to_date' | 'skipped' | 'none_detected' | 'planned';
  readonly targets: readonly AgentKind[];
  readonly backup_dir: string | null;
  readonly changed_files: readonly string[];
}

interface InitHandoffSummary {
  readonly status: 'captured' | 'unchanged' | 'skipped' | 'planned';
  readonly mode: 'daemon-uds' | 'offline' | null;
  readonly packet_id: string | null;
  readonly handoff_file_path: string | null;
}

export async function runInitCommand(args: readonly string[], io: CliIo): Promise<CliExitCode> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        repo: { type: 'string', short: 'r' },
        targets: { type: 'string', short: 't' },
        all: { type: 'boolean', default: false },
        claude: { type: 'boolean', default: false },
        codex: { type: 'boolean', default: false },
        antigravity: { type: 'boolean', default: false },
        'no-connect': { type: 'boolean', default: false },
        'no-hooks': { type: 'boolean', default: false },
        'no-handoff': { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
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
        socket: { type: 'string' },
        'token-file': { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    io.stderr(
      `Invalid arguments for "mb init": ${error instanceof Error ? error.message : String(error)}\n`,
    );
    io.stderr(INIT_HELP);
    return EXIT_USAGE;
  }

  const values = parsed.values;
  if (values['help'] === true) {
    io.stdout(INIT_HELP);
    return EXIT_OK;
  }

  const jsonOutput = values['json'] === true;
  const dryRun = values['dry-run'] === true;
  const noConnect = values['no-connect'] === true;
  const noHooks = values['no-hooks'] === true;
  const noHandoff = values['no-handoff'] === true;

  const repoFlag = typeof values['repo'] === 'string' ? values['repo'] : undefined;
  const repoPath = path.resolve(io.cwd, repoFlag ?? '.');
  if (!(await pathExists(repoPath))) {
    return emitError(
      io,
      jsonOutput,
      'REPO_NOT_FOUND',
      `Repository path does not exist: "${repoPath}"`,
    );
  }

  let compileTargets: string[] | undefined;
  if (typeof values['targets'] === 'string') {
    compileTargets = values['targets']
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    if (compileTargets.length === 0) {
      io.stderr('Invalid --targets value: expected at least one target file\n');
      return EXIT_USAGE;
    }
  }

  const homeFlag = typeof values['home'] === 'string' ? values['home'] : undefined;
  const baseDirFlag = typeof values['base-dir'] === 'string' ? values['base-dir'] : undefined;
  const homeDir = resolveHomeDir(io, homeFlag);
  const daemonPaths = resolveDaemonPaths(io, { baseDirFlag, homeFlag });

  // 1. Ensure .memorybox/constitution/ and starter file + .git/info/exclude
  const constitutionDir = path.join(repoPath, DEFAULT_CONSTITUTION_DIR);
  const existingMdFiles = await listConstitutionMarkdownFiles(constitutionDir);
  let starterStatus: 'created' | 'existing' | 'planned' = 'existing';

  if (existingMdFiles.length === 0) {
    if (dryRun) {
      starterStatus = 'planned';
    } else {
      const starterPath = path.join(constitutionDir, STARTER_CONSTITUTION_FILENAME);
      const written = await writeFileAtomic(starterPath, STARTER_CONSTITUTION_CONTENT, 0o644);
      if (!written.ok) {
        return emitError(io, jsonOutput, written.error.code, written.error.message);
      }
      starterStatus = 'created';
    }
  }

  let gitExcludeUpdated = false;
  let gitExcludePath: string | null = null;
  if (!dryRun) {
    const excludeResult = await ensureGitInfoExclude(repoPath);
    if (!excludeResult.ok) {
      return emitError(io, jsonOutput, excludeResult.error.code, excludeResult.error.message);
    }
    gitExcludeUpdated = excludeResult.value.updated;
    gitExcludePath = excludeResult.value.excludePath;
  }

  // 2. Compile & inject Constitution (+ Memory Box natural-usage directive) into AGENTS.md / CLAUDE.md
  let compileReport: ConstitutionCompileReport | null = null;
  if (!(dryRun && starterStatus === 'planned')) {
    const compiled = await compileConstitution({
      repoPath,
      targets: compileTargets,
      dryRun,
    });
    if (!compiled.ok) {
      return emitError(io, jsonOutput, compiled.error.code, compiled.error.message);
    }
    compileReport = compiled.value;
  }

  // 3. Connect or validate global agent integrations & hooks
  let connectSummary: InitConnectSummary;
  if (noConnect) {
    connectSummary = {
      status: 'skipped',
      targets: [],
      backup_dir: null,
      changed_files: [],
    };
  } else {
    const explicitAll = values['all'] === true;
    const explicitTargets: AgentKind[] = [];
    if (explicitAll || values['claude'] === true) {
      explicitTargets.push('claude-code');
    }
    if (explicitAll || values['codex'] === true) {
      explicitTargets.push('codex');
    }
    if (explicitAll || values['antigravity'] === true) {
      explicitTargets.push('antigravity');
    }

    const targetsToConnect =
      explicitTargets.length > 0
        ? explicitTargets
        : await detectInstalledAgents({
            io,
            homeDir,
            claudeConfigFlag:
              typeof values['claude-config'] === 'string' ? values['claude-config'] : undefined,
            claudeSettingsFlag:
              typeof values['claude-settings'] === 'string' ? values['claude-settings'] : undefined,
            codexConfigFlag:
              typeof values['codex-config'] === 'string' ? values['codex-config'] : undefined,
            codexHooksFlag:
              typeof values['codex-hooks'] === 'string' ? values['codex-hooks'] : undefined,
            antigravityMcpFlag:
              typeof values['antigravity-mcp'] === 'string' ? values['antigravity-mcp'] : undefined,
            antigravityHooksFlag:
              typeof values['antigravity-hooks'] === 'string'
                ? values['antigravity-hooks']
                : undefined,
          });

    if (targetsToConnect.length === 0) {
      connectSummary = {
        status: 'none_detected',
        targets: [],
        backup_dir: null,
        changed_files: [],
      };
    } else {
      const connectArgs: string[] = ['--json'];
      if (targetsToConnect.includes('claude-code')) connectArgs.push('--claude');
      if (targetsToConnect.includes('codex')) connectArgs.push('--codex');
      if (targetsToConnect.includes('antigravity')) connectArgs.push('--antigravity');
      if (dryRun) connectArgs.push('--dry-run');
      if (noHooks) connectArgs.push('--no-hooks');

      const passthroughFlags = [
        'base-dir',
        'home',
        'claude-config',
        'claude-settings',
        'codex-config',
        'codex-hooks',
        'antigravity-mcp',
        'antigravity-hooks',
        'node-bin',
        'shim-bin',
        'cli-bin',
      ] as const;
      for (const flag of passthroughFlags) {
        const val = values[flag];
        if (typeof val === 'string' && val.length > 0) {
          connectArgs.push(`--${flag}`, val);
        }
      }

      let connectStdout = '';
      let connectStderr = '';
      const connectExit = await runConnectCommand(connectArgs, {
        ...io,
        stdout: (text: string) => {
          connectStdout += text;
        },
        stderr: (text: string) => {
          connectStderr += text;
        },
      });
      if (connectExit !== EXIT_OK) {
        return emitError(
          io,
          jsonOutput,
          'INIT_CONNECT_FAILED',
          connectStderr.trim() || 'Failed to connect detected AI agents during mb init',
        );
      }

      const payload = JSON.parse(connectStdout) as {
        backup_dir?: string | null;
        files?: Array<{ path: string; changed: boolean }>;
      };
      const changedFiles = (payload.files ?? []).filter((f) => f.changed).map((f) => f.path);
      connectSummary = {
        status: dryRun ? 'planned' : changedFiles.length > 0 ? 'connected' : 'up_to_date',
        targets: targetsToConnect,
        backup_dir: payload.backup_dir ?? null,
        changed_files: changedFiles,
      };
    }
  }

  // 4. Initial idempotent passive handoff capture
  let handoffSummary: InitHandoffSummary;
  if (noHandoff) {
    handoffSummary = {
      status: 'skipped',
      mode: null,
      packet_id: null,
      handoff_file_path: null,
    };
  } else if (dryRun) {
    handoffSummary = {
      status: 'planned',
      mode: null,
      packet_id: null,
      handoff_file_path: path.join(repoPath, LOCAL_HANDOFF_REL_PATH),
    };
  } else {
    const socketFlag = typeof values['socket'] === 'string' ? values['socket'] : undefined;
    const tokenFileFlag =
      typeof values['token-file'] === 'string' ? values['token-file'] : undefined;
    const socketPath =
      socketFlag !== undefined ? path.resolve(io.cwd, socketFlag) : daemonPaths.socketPath;
    const handoffFilePath = path.join(repoPath, LOCAL_HANDOFF_REL_PATH);
    const handoffFileExists = await pathExists(handoffFilePath);
    const liveMetadata = await new GitHandoffMetadataProvider().extractDetailed(repoPath);

    if (await isDaemonSocketActive(socketPath)) {
      const cliTokenRes = await resolveCliToken({
        explicitTokenFile: tokenFileFlag,
        defaultTokenFile: resolveClientTokenPath(path.dirname(socketPath), 'cli'),
        cwd: io.cwd,
        env: io.env,
      });
      if (!cliTokenRes.ok) {
        return emitError(io, jsonOutput, cliTokenRes.error.code, cliTokenRes.error.message);
      }

      const latestRes = await callDaemonHandoff(socketPath, cliTokenRes.value, {
        repo_path: repoPath,
        mode: 'show',
      });
      if (!latestRes.ok) {
        return emitError(
          io,
          jsonOutput,
          latestRes.error.remoteCode ?? latestRes.error.code,
          latestRes.error.message,
        );
      }

      const existingPacket = latestRes.value.packet;
      if (
        existingPacket !== null &&
        handoffFileExists &&
        !hasGitStateChanged(existingPacket, liveMetadata.metadata)
      ) {
        handoffSummary = {
          status: 'unchanged',
          mode: 'daemon-uds',
          packet_id: existingPacket.id,
          handoff_file_path: handoffFilePath,
        };
      } else {
        const capturedRes = await callDaemonHandoff(socketPath, cliTokenRes.value, {
          repo_path: repoPath,
          mode: 'capture',
          write_file: true,
        });
        if (!capturedRes.ok) {
          return emitError(
            io,
            jsonOutput,
            capturedRes.error.remoteCode ?? capturedRes.error.code,
            capturedRes.error.message,
          );
        }
        handoffSummary = {
          status: 'captured',
          mode: 'daemon-uds',
          packet_id: capturedRes.value.packet?.id ?? null,
          handoff_file_path: capturedRes.value.handoff_file_path,
        };
      }
    } else {
      const opened = LocalStorage.open({
        vaultDir: daemonPaths.vaultDir,
        dbPath: daemonPaths.dbPath,
      });
      if (!opened.ok) {
        return emitError(io, jsonOutput, opened.error.code, opened.error.message);
      }

      try {
        const engine = new PassiveHandoffEngine({ storage: opened.value });
        const latestRes = engine.getLatest(repoPath);
        if (!latestRes.ok) {
          return emitError(io, jsonOutput, latestRes.error.code, latestRes.error.message);
        }

        const existingPacket = latestRes.value;
        if (
          existingPacket !== null &&
          handoffFileExists &&
          !hasGitStateChanged(existingPacket, liveMetadata.metadata)
        ) {
          handoffSummary = {
            status: 'unchanged',
            mode: 'offline',
            packet_id: existingPacket.id,
            handoff_file_path: handoffFilePath,
          };
        } else {
          const capturedRes = await engine.captureCli({
            repoPath,
            writeFile: true,
          });
          if (!capturedRes.ok) {
            return emitError(io, jsonOutput, capturedRes.error.code, capturedRes.error.message);
          }
          handoffSummary = {
            status: 'captured',
            mode: 'offline',
            packet_id: capturedRes.value.packet.id,
            handoff_file_path: capturedRes.value.handoffFilePath,
          };
        }
      } finally {
        opened.value.close();
      }
    }
  }

  if (jsonOutput) {
    io.stdout(
      `${JSON.stringify(
        {
          ok: true,
          dry_run: dryRun,
          repo_path: repoPath,
          constitution: {
            starter: starterStatus,
            hash: compileReport?.constitutionHash ?? null,
            targets: compileReport?.targets ?? [],
          },
          git_exclude: {
            updated: gitExcludeUpdated,
            path: gitExcludePath,
          },
          connect: connectSummary,
          handoff: handoffSummary,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    const lines = [
      dryRun ? `Dry run for "mb init" in ${repoPath}:` : `Initialized Memory Box in ${repoPath}:`,
      `  [constitution] starter=${starterStatus}${compileReport !== null ? `, hash=${compileReport.constitutionHash}` : ''}`,
    ];
    if (compileReport !== null) {
      for (const target of compileReport.targets) {
        lines.push(`  [${target.status}] ${target.relativePhysicalPath}`);
      }
    }
    if (gitExcludePath !== null) {
      lines.push(`  [git-exclude] ${gitExcludeUpdated ? 'updated' : 'ok'} (${gitExcludePath})`);
    }
    lines.push(
      `  [agents] ${connectSummary.status}${connectSummary.targets.length > 0 ? ` (${connectSummary.targets.join(', ')})` : ''}`,
    );
    if (connectSummary.status === 'none_detected') {
      lines.push(
        '    Tip: run "mb connect --all" (or --claude / --codex / --antigravity) to connect your AI CLIs.',
      );
    }
    lines.push(
      `  [handoff] ${handoffSummary.status}${handoffSummary.packet_id !== null ? ` (${handoffSummary.packet_id})` : ''}`,
    );
    io.stdout(`${lines.join('\n')}\n`);
  }

  return EXIT_OK;
}
