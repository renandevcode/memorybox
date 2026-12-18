import { err, ok, type Result } from '@memorybox/core';
import {
  DEFAULT_HOOK_TIMEOUT_SECONDS,
  buildMemoryBoxHookCommand,
  isMemoryBoxHookCommand,
  type HookLifecycleEvent,
} from './antigravity-config.js';

export const MEMORYBOX_MCP_SERVER_NAME = 'memorybox';

export interface ClaudeMcpServerEntry {
  readonly type: 'stdio';
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export interface ClaudeConfigError {
  readonly code: 'CLAUDE_CONFIG_INVALID_JSON' | 'CLAUDE_CONFIG_INVALID_SHAPE';
  readonly message: string;
}

export interface ClaudeMcpInspection {
  readonly configured: boolean;
  readonly command: string | null;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly parseError: string | null;
}

export interface ClaudeHookInspection {
  readonly configured: boolean;
  readonly command: string | null;
  readonly sessionStartConfigured: boolean;
  readonly stopConfigured: boolean;
  readonly sessionStartCommand: string | null;
  readonly stopCommand: string | null;
  readonly parseError: string | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function buildClaudeSessionStartHookCommand(options: {
  readonly nodeBin: string;
  readonly cliBin: string;
  readonly baseDir: string;
}): string {
  return buildMemoryBoxHookCommand({
    nodeBin: options.nodeBin,
    cliBin: options.cliBin,
    baseDir: options.baseDir,
    event: 'session-start',
    agent: 'claude-code',
  });
}

export function buildClaudeStopHookCommand(options: {
  readonly nodeBin: string;
  readonly cliBin: string;
  readonly baseDir: string;
}): string {
  return buildMemoryBoxHookCommand({
    nodeBin: options.nodeBin,
    cliBin: options.cliBin,
    baseDir: options.baseDir,
    event: 'stop',
    agent: 'claude-code',
  });
}

export function isMemoryBoxStopHookCommand(command: string): boolean {
  return isMemoryBoxHookCommand(command, { event: 'stop', agent: 'claude-code' });
}

export function isMemoryBoxSessionStartHookCommand(command: string): boolean {
  return isMemoryBoxHookCommand(command, { event: 'session-start', agent: 'claude-code' });
}

export function buildClaudeMcpServerEntry(options: {
  readonly nodeBin: string;
  readonly shimBin: string;
  readonly baseDir: string;
  readonly socketPath: string;
  readonly tokenFilePath: string;
}): ClaudeMcpServerEntry {
  return {
    type: 'stdio',
    command: options.nodeBin,
    args: [options.shimBin],
    env: {
      MEMORYBOX_HOME: options.baseDir,
      MEMORYBOX_SOCKET_PATH: options.socketPath,
      MEMORYBOX_TOKEN_FILE: options.tokenFilePath,
    },
  };
}

function parseJsonObject(
  rawContent: string | null,
  fileLabel: string,
): Result<Record<string, unknown>, ClaudeConfigError> {
  if (rawContent === null || rawContent.trim().length === 0) {
    return ok({});
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent) as unknown;
  } catch (cause) {
    return err({
      code: 'CLAUDE_CONFIG_INVALID_JSON',
      message: `${fileLabel} contains invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }

  if (!isPlainRecord(parsed)) {
    return err({
      code: 'CLAUDE_CONFIG_INVALID_SHAPE',
      message: `${fileLabel} root must be a JSON object`,
    });
  }

  return ok({ ...parsed });
}

export function upsertClaudeMcpConfig(
  rawContent: string | null,
  entry: ClaudeMcpServerEntry,
): Result<{ readonly content: string; readonly changed: boolean }, ClaudeConfigError> {
  const parsed = parseJsonObject(rawContent, 'Claude config (~/.claude.json)');
  if (!parsed.ok) {
    return parsed;
  }

  const root = parsed.value;
  const existingServers = root['mcpServers'];
  if (existingServers !== undefined && !isPlainRecord(existingServers)) {
    return err({
      code: 'CLAUDE_CONFIG_INVALID_SHAPE',
      message: 'Claude config field "mcpServers" must be a JSON object',
    });
  }

  const nextServers: Record<string, unknown> = {
    ...(existingServers ?? {}),
    [MEMORYBOX_MCP_SERVER_NAME]: entry,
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

export function removeClaudeMcpConfig(
  rawContent: string,
): Result<
  { readonly content: string; readonly removed: boolean; readonly isEmptyObject: boolean },
  ClaudeConfigError
> {
  const parsed = parseJsonObject(rawContent, 'Claude config (~/.claude.json)');
  if (!parsed.ok) {
    return parsed;
  }

  const root = parsed.value;
  const existingServers = root['mcpServers'];
  if (!isPlainRecord(existingServers) || !(MEMORYBOX_MCP_SERVER_NAME in existingServers)) {
    return ok({
      content: rawContent,
      removed: false,
      isEmptyObject: Object.keys(root).length === 0,
    });
  }

  const nextServers: Record<string, unknown> = { ...existingServers };
  delete nextServers[MEMORYBOX_MCP_SERVER_NAME];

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

function isMemoryBoxClaudeHookRule(rule: unknown, event: HookLifecycleEvent): boolean {
  if (!isPlainRecord(rule)) {
    return false;
  }
  const innerHooks = rule['hooks'];
  if (!Array.isArray(innerHooks)) {
    return false;
  }
  return innerHooks.some(
    (hook) =>
      isPlainRecord(hook) &&
      hook['type'] === 'command' &&
      typeof hook['command'] === 'string' &&
      isMemoryBoxHookCommand(hook['command'], { event, agent: 'claude-code' }),
  );
}

function upsertClaudeEventHook(
  hooksObj: Record<string, unknown>,
  eventKey: 'SessionStart' | 'Stop',
  event: HookLifecycleEvent,
  command: string,
  timeoutSeconds: number,
): Result<void, ClaudeConfigError> {
  const existing = hooksObj[eventKey];
  if (existing !== undefined && !Array.isArray(existing)) {
    return err({
      code: 'CLAUDE_CONFIG_INVALID_SHAPE',
      message: `Claude settings field "hooks.${eventKey}" must be a JSON array`,
    });
  }

  const managedRule = {
    matcher: '',
    hooks: [
      {
        type: 'command',
        command,
        timeout: timeoutSeconds,
      },
    ],
  };

  const entries = existing !== undefined ? [...existing] : [];
  const existingIdx = entries.findIndex((rule) => isMemoryBoxClaudeHookRule(rule, event));
  if (existingIdx >= 0) {
    entries[existingIdx] = managedRule;
  } else {
    entries.push(managedRule);
  }

  hooksObj[eventKey] = entries;
  return ok(undefined);
}

function removeClaudeEventHook(
  hooksObj: Record<string, unknown>,
  eventKey: 'SessionStart' | 'Stop',
  event: HookLifecycleEvent,
): boolean {
  const existing = hooksObj[eventKey];
  if (!Array.isArray(existing)) {
    return false;
  }

  const filtered: unknown[] = [];
  let removed = false;

  for (const rule of existing) {
    if (!isMemoryBoxClaudeHookRule(rule, event)) {
      filtered.push(rule);
      continue;
    }

    const ruleObj = rule as Record<string, unknown>;
    const inner = (ruleObj['hooks'] as unknown[]).filter(
      (hook) =>
        !(
          isPlainRecord(hook) &&
          hook['type'] === 'command' &&
          typeof hook['command'] === 'string' &&
          isMemoryBoxHookCommand(hook['command'], { event, agent: 'claude-code' })
        ),
    );
    removed = true;
    if (inner.length > 0) {
      filtered.push({ ...ruleObj, hooks: inner });
    }
  }

  if (!removed) {
    return false;
  }

  if (filtered.length === 0) {
    delete hooksObj[eventKey];
  } else {
    hooksObj[eventKey] = filtered;
  }
  return true;
}

export function upsertClaudeHooks(
  rawContent: string | null,
  commands: {
    readonly sessionStartCommand: string;
    readonly stopCommand: string;
    readonly timeoutSeconds?: number;
  },
): Result<{ readonly content: string; readonly changed: boolean }, ClaudeConfigError> {
  const parsed = parseJsonObject(rawContent, 'Claude settings (~/.claude/settings.json)');
  if (!parsed.ok) {
    return parsed;
  }

  const root = parsed.value;
  const existingHooks = root['hooks'];
  if (existingHooks !== undefined && !isPlainRecord(existingHooks)) {
    return err({
      code: 'CLAUDE_CONFIG_INVALID_SHAPE',
      message: 'Claude settings field "hooks" must be a JSON object',
    });
  }

  const timeout = commands.timeoutSeconds ?? DEFAULT_HOOK_TIMEOUT_SECONDS;
  const hooksObj: Record<string, unknown> = { ...(existingHooks ?? {}) };

  const startRes = upsertClaudeEventHook(
    hooksObj,
    'SessionStart',
    'session-start',
    commands.sessionStartCommand,
    timeout,
  );
  if (!startRes.ok) {
    return startRes;
  }

  const stopRes = upsertClaudeEventHook(hooksObj, 'Stop', 'stop', commands.stopCommand, timeout);
  if (!stopRes.ok) {
    return stopRes;
  }

  const nextRoot: Record<string, unknown> = {
    ...root,
    hooks: hooksObj,
  };

  const nextContent = `${JSON.stringify(nextRoot, null, 2)}\n`;
  return ok({
    content: nextContent,
    changed: rawContent !== nextContent,
  });
}

export function upsertClaudeStopHook(
  rawContent: string | null,
  command: string,
): Result<{ readonly content: string; readonly changed: boolean }, ClaudeConfigError> {
  const parsed = parseJsonObject(rawContent, 'Claude settings (~/.claude/settings.json)');
  if (!parsed.ok) {
    return parsed;
  }

  const root = parsed.value;
  const existingHooks = root['hooks'];
  if (existingHooks !== undefined && !isPlainRecord(existingHooks)) {
    return err({
      code: 'CLAUDE_CONFIG_INVALID_SHAPE',
      message: 'Claude settings field "hooks" must be a JSON object',
    });
  }

  const hooksObj: Record<string, unknown> = { ...(existingHooks ?? {}) };
  const stopRes = upsertClaudeEventHook(
    hooksObj,
    'Stop',
    'stop',
    command,
    DEFAULT_HOOK_TIMEOUT_SECONDS,
  );
  if (!stopRes.ok) {
    return stopRes;
  }

  const nextRoot: Record<string, unknown> = {
    ...root,
    hooks: hooksObj,
  };

  const nextContent = `${JSON.stringify(nextRoot, null, 2)}\n`;
  return ok({
    content: nextContent,
    changed: rawContent !== nextContent,
  });
}

export function removeClaudeHooks(
  rawContent: string,
): Result<
  { readonly content: string; readonly removed: boolean; readonly isEmptyObject: boolean },
  ClaudeConfigError
> {
  const parsed = parseJsonObject(rawContent, 'Claude settings (~/.claude/settings.json)');
  if (!parsed.ok) {
    return parsed;
  }

  const root = parsed.value;
  const existingHooks = root['hooks'];
  if (!isPlainRecord(existingHooks)) {
    return ok({
      content: rawContent,
      removed: false,
      isEmptyObject: Object.keys(root).length === 0,
    });
  }

  const nextHooks: Record<string, unknown> = { ...existingHooks };
  const removedStart = removeClaudeEventHook(nextHooks, 'SessionStart', 'session-start');
  const removedStop = removeClaudeEventHook(nextHooks, 'Stop', 'stop');

  if (!removedStart && !removedStop) {
    return ok({
      content: rawContent,
      removed: false,
      isEmptyObject: Object.keys(root).length === 0,
    });
  }

  const nextRoot: Record<string, unknown> = { ...root };
  if (Object.keys(nextHooks).length === 0) {
    delete nextRoot['hooks'];
  } else {
    nextRoot['hooks'] = nextHooks;
  }

  const nextContent = `${JSON.stringify(nextRoot, null, 2)}\n`;
  return ok({
    content: nextContent,
    removed: true,
    isEmptyObject: Object.keys(nextRoot).length === 0,
  });
}

export function removeClaudeStopHook(
  rawContent: string,
): Result<
  { readonly content: string; readonly removed: boolean; readonly isEmptyObject: boolean },
  ClaudeConfigError
> {
  return removeClaudeHooks(rawContent);
}

export function inspectClaudeMcpConfig(rawContent: string | null): ClaudeMcpInspection {
  if (rawContent === null) {
    return { configured: false, command: null, args: [], env: {}, parseError: null };
  }

  const parsed = parseJsonObject(rawContent, 'Claude config');
  if (!parsed.ok) {
    return {
      configured: false,
      command: null,
      args: [],
      env: {},
      parseError: parsed.error.message,
    };
  }

  const servers = parsed.value['mcpServers'];
  if (!isPlainRecord(servers)) {
    return { configured: false, command: null, args: [], env: {}, parseError: null };
  }

  const entry = servers[MEMORYBOX_MCP_SERVER_NAME];
  if (!isPlainRecord(entry)) {
    return { configured: false, command: null, args: [], env: {}, parseError: null };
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

  return {
    configured: true,
    command,
    args,
    env,
    parseError: null,
  };
}

function findClaudeHookCommand(
  hooks: Record<string, unknown>,
  eventKey: 'SessionStart' | 'Stop',
  event: HookLifecycleEvent,
): string | null {
  const entries = hooks[eventKey];
  if (!Array.isArray(entries)) {
    return null;
  }
  for (const rule of entries) {
    if (!isPlainRecord(rule) || !Array.isArray(rule['hooks'])) {
      continue;
    }
    for (const hook of rule['hooks']) {
      if (
        isPlainRecord(hook) &&
        hook['type'] === 'command' &&
        typeof hook['command'] === 'string' &&
        isMemoryBoxHookCommand(hook['command'], { event, agent: 'claude-code' })
      ) {
        return hook['command'];
      }
    }
  }
  return null;
}

export function inspectClaudeHooks(rawContent: string | null): ClaudeHookInspection {
  if (rawContent === null) {
    return {
      configured: false,
      command: null,
      sessionStartConfigured: false,
      stopConfigured: false,
      sessionStartCommand: null,
      stopCommand: null,
      parseError: null,
    };
  }

  const parsed = parseJsonObject(rawContent, 'Claude settings');
  if (!parsed.ok) {
    return {
      configured: false,
      command: null,
      sessionStartConfigured: false,
      stopConfigured: false,
      sessionStartCommand: null,
      stopCommand: null,
      parseError: parsed.error.message,
    };
  }

  const hooks = parsed.value['hooks'];
  if (!isPlainRecord(hooks)) {
    return {
      configured: false,
      command: null,
      sessionStartConfigured: false,
      stopConfigured: false,
      sessionStartCommand: null,
      stopCommand: null,
      parseError: null,
    };
  }

  const sessionStartCommand = findClaudeHookCommand(hooks, 'SessionStart', 'session-start');
  const stopCommand = findClaudeHookCommand(hooks, 'Stop', 'stop');

  return {
    configured: stopCommand !== null,
    command: stopCommand,
    sessionStartConfigured: sessionStartCommand !== null,
    stopConfigured: stopCommand !== null,
    sessionStartCommand,
    stopCommand,
    parseError: null,
  };
}

export function inspectClaudeStopHook(rawContent: string | null): ClaudeHookInspection {
  return inspectClaudeHooks(rawContent);
}
