import { err, ok, type Result } from '@memorybox/core';
import {
  DEFAULT_HOOK_TIMEOUT_SECONDS,
  isMemoryBoxHookCommand,
  type HookLifecycleEvent,
} from './antigravity-config.js';

export interface CodexHooksConfigError {
  readonly code: 'CODEX_HOOKS_INVALID_JSON' | 'CODEX_HOOKS_INVALID_SHAPE';
  readonly message: string;
}

export interface CodexHooksInspection {
  readonly configured: boolean;
  readonly sessionStartConfigured: boolean;
  readonly stopConfigured: boolean;
  readonly sessionStartCommand: string | null;
  readonly stopCommand: string | null;
  readonly parseError: string | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonObject(
  rawContent: string | null,
  fileLabel: string,
): Result<Record<string, unknown>, CodexHooksConfigError> {
  if (rawContent === null || rawContent.trim().length === 0) {
    return ok({});
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent) as unknown;
  } catch (cause) {
    return err({
      code: 'CODEX_HOOKS_INVALID_JSON',
      message: `${fileLabel} contains invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }

  if (!isPlainRecord(parsed)) {
    return err({
      code: 'CODEX_HOOKS_INVALID_SHAPE',
      message: `${fileLabel} root must be a JSON object`,
    });
  }

  return ok({ ...parsed });
}

function isCodexMemoryBoxRule(rule: unknown, event: HookLifecycleEvent): boolean {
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
      isMemoryBoxHookCommand(hook['command'], { event, agent: 'codex' }),
  );
}

function upsertEventRule(
  hooksObj: Record<string, unknown>,
  eventKey: 'SessionStart' | 'Stop',
  event: HookLifecycleEvent,
  managedRule: Record<string, unknown>,
): Result<void, CodexHooksConfigError> {
  const existing = hooksObj[eventKey];
  if (existing !== undefined && !Array.isArray(existing)) {
    return err({
      code: 'CODEX_HOOKS_INVALID_SHAPE',
      message: `Codex hooks field "hooks.${eventKey}" must be a JSON array`,
    });
  }

  const entries = existing !== undefined ? [...existing] : [];
  const existingIdx = entries.findIndex((rule) => isCodexMemoryBoxRule(rule, event));
  if (existingIdx >= 0) {
    entries[existingIdx] = managedRule;
  } else {
    entries.push(managedRule);
  }
  hooksObj[eventKey] = entries;
  return ok(undefined);
}

function removeEventRule(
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
    if (!isCodexMemoryBoxRule(rule, event)) {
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
          isMemoryBoxHookCommand(hook['command'], { event, agent: 'codex' })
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

export function upsertCodexHooksConfig(
  rawContent: string | null,
  commands: {
    readonly sessionStartCommand: string;
    readonly stopCommand: string;
    readonly timeoutSeconds?: number;
  },
): Result<{ readonly content: string; readonly changed: boolean }, CodexHooksConfigError> {
  const parsed = parseJsonObject(rawContent, 'Codex hooks (~/.codex/hooks.json)');
  if (!parsed.ok) {
    return parsed;
  }

  const root = parsed.value;
  const existingHooks = root['hooks'];
  if (existingHooks !== undefined && !isPlainRecord(existingHooks)) {
    return err({
      code: 'CODEX_HOOKS_INVALID_SHAPE',
      message: 'Codex hooks field "hooks" must be a JSON object',
    });
  }

  const timeout = commands.timeoutSeconds ?? DEFAULT_HOOK_TIMEOUT_SECONDS;
  const hooksObj: Record<string, unknown> = { ...(existingHooks ?? {}) };

  const startRes = upsertEventRule(hooksObj, 'SessionStart', 'session-start', {
    matcher: 'startup|resume|clear',
    hooks: [
      {
        type: 'command',
        command: commands.sessionStartCommand,
        timeout,
      },
    ],
  });
  if (!startRes.ok) {
    return startRes;
  }

  const stopRes = upsertEventRule(hooksObj, 'Stop', 'stop', {
    hooks: [
      {
        type: 'command',
        command: commands.stopCommand,
        timeout,
      },
    ],
  });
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

export function removeCodexHooksConfig(
  rawContent: string,
): Result<
  { readonly content: string; readonly removed: boolean; readonly isEmptyObject: boolean },
  CodexHooksConfigError
> {
  const parsed = parseJsonObject(rawContent, 'Codex hooks (~/.codex/hooks.json)');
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
  const removedStart = removeEventRule(nextHooks, 'SessionStart', 'session-start');
  const removedStop = removeEventRule(nextHooks, 'Stop', 'stop');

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

function findCodexHookCommand(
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
        isMemoryBoxHookCommand(hook['command'], { event, agent: 'codex' })
      ) {
        return hook['command'];
      }
    }
  }
  return null;
}

export function inspectCodexHooksConfig(rawContent: string | null): CodexHooksInspection {
  if (rawContent === null) {
    return {
      configured: false,
      sessionStartConfigured: false,
      stopConfigured: false,
      sessionStartCommand: null,
      stopCommand: null,
      parseError: null,
    };
  }

  const parsed = parseJsonObject(rawContent, 'Codex hooks');
  if (!parsed.ok) {
    return {
      configured: false,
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
      sessionStartConfigured: false,
      stopConfigured: false,
      sessionStartCommand: null,
      stopCommand: null,
      parseError: null,
    };
  }

  const sessionStartCommand = findCodexHookCommand(hooks, 'SessionStart', 'session-start');
  const stopCommand = findCodexHookCommand(hooks, 'Stop', 'stop');

  return {
    configured: sessionStartCommand !== null && stopCommand !== null,
    sessionStartConfigured: sessionStartCommand !== null,
    stopConfigured: stopCommand !== null,
    sessionStartCommand,
    stopCommand,
    parseError: null,
  };
}
