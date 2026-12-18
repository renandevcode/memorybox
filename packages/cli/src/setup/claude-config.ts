import { err, ok, type Result } from '@memorybox/core';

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
  readonly parseError: string | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function shellQuotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildClaudeStopHookCommand(options: {
  readonly nodeBin: string;
  readonly cliBin: string;
  readonly baseDir: string;
}): string {
  return `${shellQuotePosix(options.nodeBin)} ${shellQuotePosix(options.cliBin)} handoff --from claude-code --base-dir ${shellQuotePosix(options.baseDir)}`;
}

export function isMemoryBoxStopHookCommand(command: string): boolean {
  return (
    command.includes('handoff --from claude-code') &&
    (command.includes('memorybox') || command.includes('--base-dir'))
  );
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

function isMemoryBoxHookRule(rule: unknown): boolean {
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
      isMemoryBoxStopHookCommand(hook['command']),
  );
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
  const existingStop = hooksObj['Stop'];
  if (existingStop !== undefined && !Array.isArray(existingStop)) {
    return err({
      code: 'CLAUDE_CONFIG_INVALID_SHAPE',
      message: 'Claude settings field "hooks.Stop" must be a JSON array',
    });
  }

  const managedRule = {
    matcher: '',
    hooks: [
      {
        type: 'command',
        command,
      },
    ],
  };

  const stopEntries = existingStop !== undefined ? [...existingStop] : [];
  const existingIdx = stopEntries.findIndex((rule) => isMemoryBoxHookRule(rule));
  if (existingIdx >= 0) {
    stopEntries[existingIdx] = managedRule;
  } else {
    stopEntries.push(managedRule);
  }

  hooksObj['Stop'] = stopEntries;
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

export function removeClaudeStopHook(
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
  if (!isPlainRecord(existingHooks) || !Array.isArray(existingHooks['Stop'])) {
    return ok({
      content: rawContent,
      removed: false,
      isEmptyObject: Object.keys(root).length === 0,
    });
  }

  const stopEntries = existingHooks['Stop'];
  const filtered: unknown[] = [];
  let removed = false;

  for (const rule of stopEntries) {
    if (!isMemoryBoxHookRule(rule)) {
      filtered.push(rule);
      continue;
    }

    // If a rule mixes our hook with other hooks, remove only our hook entry.
    const ruleObj = rule as Record<string, unknown>;
    const inner = (ruleObj['hooks'] as unknown[]).filter(
      (hook) =>
        !(
          isPlainRecord(hook) &&
          hook['type'] === 'command' &&
          typeof hook['command'] === 'string' &&
          isMemoryBoxStopHookCommand(hook['command'])
        ),
    );
    removed = true;
    if (inner.length > 0) {
      filtered.push({ ...ruleObj, hooks: inner });
    }
  }

  if (!removed) {
    return ok({
      content: rawContent,
      removed: false,
      isEmptyObject: Object.keys(root).length === 0,
    });
  }

  const nextHooks: Record<string, unknown> = { ...existingHooks };
  if (filtered.length === 0) {
    delete nextHooks['Stop'];
  } else {
    nextHooks['Stop'] = filtered;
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

export function inspectClaudeStopHook(rawContent: string | null): ClaudeHookInspection {
  if (rawContent === null) {
    return { configured: false, command: null, parseError: null };
  }

  const parsed = parseJsonObject(rawContent, 'Claude settings');
  if (!parsed.ok) {
    return { configured: false, command: null, parseError: parsed.error.message };
  }

  const hooks = parsed.value['hooks'];
  if (!isPlainRecord(hooks) || !Array.isArray(hooks['Stop'])) {
    return { configured: false, command: null, parseError: null };
  }

  for (const rule of hooks['Stop']) {
    if (!isPlainRecord(rule) || !Array.isArray(rule['hooks'])) {
      continue;
    }
    for (const hook of rule['hooks']) {
      if (
        isPlainRecord(hook) &&
        hook['type'] === 'command' &&
        typeof hook['command'] === 'string' &&
        isMemoryBoxStopHookCommand(hook['command'])
      ) {
        return { configured: true, command: hook['command'], parseError: null };
      }
    }
  }

  return { configured: false, command: null, parseError: null };
}
