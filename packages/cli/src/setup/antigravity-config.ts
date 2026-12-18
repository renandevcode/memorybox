import { err, ok, type AgentKind, type Result } from '@memorybox/core';

export const ANTIGRAVITY_MCP_SERVER_NAME = 'memorybox';
export const ANTIGRAVITY_HOOK_ENTRY_NAME = 'memorybox';
export const DEFAULT_HOOK_TIMEOUT_SECONDS = 5;

export const ANTIGRAVITY_EAGER_TOOLS = [
  'context_bootstrap',
  'memory_search',
  'memory_propose',
] as const;

export type HookLifecycleEvent = 'session-start' | 'stop';

export interface AntigravityMcpToolConfig {
  readonly eager: boolean;
}

export interface AntigravityMcpServerEntry {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly tools: Readonly<Record<string, AntigravityMcpToolConfig>>;
}

export interface AntigravityConfigError {
  readonly code: 'ANTIGRAVITY_CONFIG_INVALID_JSON' | 'ANTIGRAVITY_CONFIG_INVALID_SHAPE';
  readonly message: string;
}

export interface AntigravityMcpInspection {
  readonly configured: boolean;
  readonly command: string | null;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly eagerTools: readonly string[];
  readonly parseError: string | null;
}

export interface AntigravityHooksInspection {
  readonly configured: boolean;
  readonly sessionStartConfigured: boolean;
  readonly stopConfigured: boolean;
  readonly sessionStartCommand: string | null;
  readonly stopCommand: string | null;
  readonly enabled: boolean;
  readonly parseError: string | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function shellQuotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildMemoryBoxHookCommand(options: {
  readonly nodeBin: string;
  readonly cliBin: string;
  readonly baseDir: string;
  readonly event: HookLifecycleEvent;
  readonly agent: AgentKind;
}): string {
  return `${shellQuotePosix(options.nodeBin)} ${shellQuotePosix(options.cliBin)} hook ${options.event} --agent ${options.agent} --base-dir ${shellQuotePosix(options.baseDir)}`;
}

export function isMemoryBoxHookCommand(
  command: string,
  options?: { readonly event?: HookLifecycleEvent; readonly agent?: AgentKind },
): boolean {
  const hasMemoryBoxContext = command.includes('memorybox') || command.includes('--base-dir');
  if (!hasMemoryBoxContext) {
    return false;
  }

  // Legacy Sprint 1 Claude Code Stop hook format: `handoff --from claude-code`
  const isLegacyClaudeStop = command.includes('handoff --from claude-code');
  if (isLegacyClaudeStop) {
    if (options?.event !== undefined && options.event !== 'stop') {
      return false;
    }
    if (options?.agent !== undefined && options.agent !== 'claude-code') {
      return false;
    }
    return true;
  }

  if (options?.event !== undefined) {
    if (!command.includes(`hook ${options.event}`)) {
      return false;
    }
  } else if (!command.includes('hook session-start') && !command.includes('hook stop')) {
    return false;
  }

  if (options?.agent !== undefined && !command.includes(`--agent ${options.agent}`)) {
    return false;
  }

  return true;
}

export function buildAntigravityMcpServerEntry(options: {
  readonly nodeBin: string;
  readonly shimBin: string;
  readonly baseDir: string;
  readonly socketPath: string;
  readonly tokenFilePath: string;
}): AntigravityMcpServerEntry {
  const tools: Record<string, AntigravityMcpToolConfig> = {};
  for (const toolName of ANTIGRAVITY_EAGER_TOOLS) {
    tools[toolName] = { eager: true };
  }

  return {
    command: options.nodeBin,
    args: [options.shimBin],
    env: {
      MEMORYBOX_HOME: options.baseDir,
      MEMORYBOX_SOCKET_PATH: options.socketPath,
      MEMORYBOX_TOKEN_FILE: options.tokenFilePath,
    },
    tools,
  };
}

function parseJsonObject(
  rawContent: string | null,
  fileLabel: string,
): Result<Record<string, unknown>, AntigravityConfigError> {
  if (rawContent === null || rawContent.trim().length === 0) {
    return ok({});
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent) as unknown;
  } catch (cause) {
    return err({
      code: 'ANTIGRAVITY_CONFIG_INVALID_JSON',
      message: `${fileLabel} contains invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }

  if (!isPlainRecord(parsed)) {
    return err({
      code: 'ANTIGRAVITY_CONFIG_INVALID_SHAPE',
      message: `${fileLabel} root must be a JSON object`,
    });
  }

  return ok({ ...parsed });
}

export function upsertAntigravityMcpConfig(
  rawContent: string | null,
  entry: AntigravityMcpServerEntry,
): Result<{ readonly content: string; readonly changed: boolean }, AntigravityConfigError> {
  const parsed = parseJsonObject(
    rawContent,
    'Antigravity MCP config (~/.gemini/config/mcp_config.json)',
  );
  if (!parsed.ok) {
    return parsed;
  }

  const root = parsed.value;
  const existingServers = root['mcpServers'];
  if (existingServers !== undefined && !isPlainRecord(existingServers)) {
    return err({
      code: 'ANTIGRAVITY_CONFIG_INVALID_SHAPE',
      message: 'Antigravity MCP config field "mcpServers" must be a JSON object',
    });
  }

  const nextServers: Record<string, unknown> = {
    ...(existingServers ?? {}),
    [ANTIGRAVITY_MCP_SERVER_NAME]: entry,
  };

  const nextRoot: Record<string, unknown> = {
    ...root,
    mcpServers: nextServers,
  };

  const nextContent = `${JSON.stringify(nextRoot, null, 2)}\n`;
  return ok({
    content: nextContent,
    changed: rawContent !== nextContent,
  });
}

export function removeAntigravityMcpConfig(
  rawContent: string,
): Result<
  { readonly content: string; readonly removed: boolean; readonly isEmptyObject: boolean },
  AntigravityConfigError
> {
  const parsed = parseJsonObject(
    rawContent,
    'Antigravity MCP config (~/.gemini/config/mcp_config.json)',
  );
  if (!parsed.ok) {
    return parsed;
  }

  const root = parsed.value;
  const existingServers = root['mcpServers'];
  if (!isPlainRecord(existingServers) || !(ANTIGRAVITY_MCP_SERVER_NAME in existingServers)) {
    return ok({
      content: rawContent,
      removed: false,
      isEmptyObject: Object.keys(root).length === 0,
    });
  }

  const nextServers: Record<string, unknown> = { ...existingServers };
  delete nextServers[ANTIGRAVITY_MCP_SERVER_NAME];

  const nextRoot: Record<string, unknown> = { ...root };
  if (Object.keys(nextServers).length === 0) {
    delete nextRoot['mcpServers'];
  } else {
    nextRoot['mcpServers'] = nextServers;
  }

  const nextContent = `${JSON.stringify(nextRoot, null, 2)}\n`;
  return ok({
    content: nextContent,
    removed: true,
    isEmptyObject: Object.keys(nextRoot).length === 0,
  });
}

export function inspectAntigravityMcpConfig(rawContent: string | null): AntigravityMcpInspection {
  if (rawContent === null) {
    return {
      configured: false,
      command: null,
      args: [],
      env: {},
      eagerTools: [],
      parseError: null,
    };
  }

  const parsed = parseJsonObject(rawContent, 'Antigravity MCP config');
  if (!parsed.ok) {
    return {
      configured: false,
      command: null,
      args: [],
      env: {},
      eagerTools: [],
      parseError: parsed.error.message,
    };
  }

  const servers = parsed.value['mcpServers'];
  if (!isPlainRecord(servers)) {
    return {
      configured: false,
      command: null,
      args: [],
      env: {},
      eagerTools: [],
      parseError: null,
    };
  }

  const entry = servers[ANTIGRAVITY_MCP_SERVER_NAME];
  if (!isPlainRecord(entry)) {
    return {
      configured: false,
      command: null,
      args: [],
      env: {},
      eagerTools: [],
      parseError: null,
    };
  }

  const command = typeof entry['command'] === 'string' ? entry['command'] : null;
  const args = Array.isArray(entry['args'])
    ? entry['args'].filter((v): v is string => typeof v === 'string')
    : [];
  const env: Record<string, string> = {};
  if (isPlainRecord(entry['env'])) {
    for (const [k, v] of Object.entries(entry['env'])) {
      if (typeof v === 'string') {
        env[k] = v;
      }
    }
  }

  const eagerTools: string[] = [];
  if (isPlainRecord(entry['tools'])) {
    for (const [toolName, cfg] of Object.entries(entry['tools'])) {
      if (isPlainRecord(cfg) && cfg['eager'] === true) {
        eagerTools.push(toolName);
      }
    }
  }

  return {
    configured: true,
    command,
    args,
    env,
    eagerTools,
    parseError: null,
  };
}

/**
 * Upserts the official Antigravity CLI `~/.gemini/config/hooks.json` format:
 * top-level named hook ("memorybox") with flat handler arrays for SessionStart and Stop.
 */
export function upsertAntigravityHooksConfig(
  rawContent: string | null,
  commands: {
    readonly sessionStartCommand: string;
    readonly stopCommand: string;
    readonly timeoutSeconds?: number;
  },
): Result<{ readonly content: string; readonly changed: boolean }, AntigravityConfigError> {
  const parsed = parseJsonObject(rawContent, 'Antigravity hooks (~/.gemini/config/hooks.json)');
  if (!parsed.ok) {
    return parsed;
  }

  const root = parsed.value;
  const existingEntry = root[ANTIGRAVITY_HOOK_ENTRY_NAME];
  if (existingEntry !== undefined && !isPlainRecord(existingEntry)) {
    return err({
      code: 'ANTIGRAVITY_CONFIG_INVALID_SHAPE',
      message: `Antigravity hooks entry "${ANTIGRAVITY_HOOK_ENTRY_NAME}" must be a JSON object`,
    });
  }

  const timeout = commands.timeoutSeconds ?? DEFAULT_HOOK_TIMEOUT_SECONDS;
  const managedHookSpec = {
    SessionStart: [
      {
        type: 'command',
        command: commands.sessionStartCommand,
        timeout,
      },
    ],
    Stop: [
      {
        type: 'command',
        command: commands.stopCommand,
        timeout,
      },
    ],
  };

  const nextRoot: Record<string, unknown> = {
    ...root,
    [ANTIGRAVITY_HOOK_ENTRY_NAME]: managedHookSpec,
  };

  const nextContent = `${JSON.stringify(nextRoot, null, 2)}\n`;
  return ok({
    content: nextContent,
    changed: rawContent !== nextContent,
  });
}

export function removeAntigravityHooksConfig(
  rawContent: string,
): Result<
  { readonly content: string; readonly removed: boolean; readonly isEmptyObject: boolean },
  AntigravityConfigError
> {
  const parsed = parseJsonObject(rawContent, 'Antigravity hooks (~/.gemini/config/hooks.json)');
  if (!parsed.ok) {
    return parsed;
  }

  const root = parsed.value;
  if (!(ANTIGRAVITY_HOOK_ENTRY_NAME in root)) {
    return ok({
      content: rawContent,
      removed: false,
      isEmptyObject: Object.keys(root).length === 0,
    });
  }

  const nextRoot: Record<string, unknown> = { ...root };
  delete nextRoot[ANTIGRAVITY_HOOK_ENTRY_NAME];

  const nextContent = `${JSON.stringify(nextRoot, null, 2)}\n`;
  return ok({
    content: nextContent,
    removed: true,
    isEmptyObject: Object.keys(nextRoot).length === 0,
  });
}

function findFlatAntigravityHookCommand(
  handlers: unknown,
  event: HookLifecycleEvent,
): string | null {
  if (!Array.isArray(handlers)) {
    return null;
  }
  for (const handler of handlers) {
    if (
      isPlainRecord(handler) &&
      (handler['type'] === undefined || handler['type'] === 'command') &&
      typeof handler['command'] === 'string' &&
      isMemoryBoxHookCommand(handler['command'], { event, agent: 'antigravity' })
    ) {
      return handler['command'];
    }
  }
  return null;
}

export function inspectAntigravityHooksConfig(
  rawContent: string | null,
): AntigravityHooksInspection {
  if (rawContent === null) {
    return {
      configured: false,
      sessionStartConfigured: false,
      stopConfigured: false,
      sessionStartCommand: null,
      stopCommand: null,
      enabled: true,
      parseError: null,
    };
  }

  const parsed = parseJsonObject(rawContent, 'Antigravity hooks');
  if (!parsed.ok) {
    return {
      configured: false,
      sessionStartConfigured: false,
      stopConfigured: false,
      sessionStartCommand: null,
      stopCommand: null,
      enabled: false,
      parseError: parsed.error.message,
    };
  }

  const entry = parsed.value[ANTIGRAVITY_HOOK_ENTRY_NAME];
  if (!isPlainRecord(entry)) {
    return {
      configured: false,
      sessionStartConfigured: false,
      stopConfigured: false,
      sessionStartCommand: null,
      stopCommand: null,
      enabled: true,
      parseError: null,
    };
  }

  const enabled = entry['enabled'] !== false;
  const sessionStartCommand = findFlatAntigravityHookCommand(
    entry['SessionStart'],
    'session-start',
  );
  const stopCommand = findFlatAntigravityHookCommand(entry['Stop'], 'stop');

  return {
    configured: enabled && sessionStartCommand !== null && stopCommand !== null,
    sessionStartConfigured: sessionStartCommand !== null,
    stopConfigured: stopCommand !== null,
    sessionStartCommand,
    stopCommand,
    enabled,
    parseError: null,
  };
}
