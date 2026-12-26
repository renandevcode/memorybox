/**
 * Pure helpers that build and remove the Memory Box guardrail hook entries inside a
 * Claude Code `settings.local.json` object. No I/O here: callers read/write the file.
 *
 * Every managed command starts with `MB_GUARD_MANAGED=1 ` so uninstall can remove exactly
 * the entries this module created and nothing else (user hooks are preserved verbatim).
 */

export const GUARD_MANAGED_MARKER = 'MB_GUARD_MANAGED=1 ';

export type GuardHookEvent = 'SessionStart' | 'PreToolUse' | 'Stop';

export interface GuardHookSpec {
  readonly event: GuardHookEvent;
  readonly matcher?: string;
  readonly subcommand: 'session-start' | 'pre-tool-use' | 'stop';
  readonly timeoutSeconds: number;
}

/** Fixed, closed set of managed hook entries (declarative data only). */
export const GUARD_HOOK_SPECS: readonly GuardHookSpec[] = Object.freeze([
  {
    event: 'SessionStart',
    matcher: 'startup|resume|clear',
    subcommand: 'session-start',
    timeoutSeconds: 3,
  },
  { event: 'SessionStart', matcher: 'compact', subcommand: 'session-start', timeoutSeconds: 3 },
  { event: 'PreToolUse', matcher: 'Bash', subcommand: 'pre-tool-use', timeoutSeconds: 2 },
  { event: 'Stop', subcommand: 'stop', timeoutSeconds: 5 },
]);

export interface ClaudeHookGroup {
  matcher?: string;
  hooks: Array<{ type: 'command'; command: string; timeout?: number }>;
}

export type ClaudeSettingsObject = Record<string, unknown> & {
  hooks?: Record<string, ClaudeHookGroup[] | unknown>;
};

export function isGuardManagedCommand(command: unknown): boolean {
  return typeof command === 'string' && command.startsWith(GUARD_MANAGED_MARKER);
}

/**
 * Builds the managed command line. `nodeBin` and `cliBin` are shell-quoted so paths with
 * spaces are safe; `repoPath` is passed explicitly so hooks never depend on process cwd.
 */
export function buildGuardHookCommand(options: {
  readonly nodeBin: string;
  readonly cliBin: string;
  readonly repoPath: string;
  readonly subcommand: GuardHookSpec['subcommand'];
  readonly shellQuote: (value: string) => string;
}): string {
  return [
    GUARD_MANAGED_MARKER.trimEnd(),
    options.shellQuote(options.nodeBin),
    options.shellQuote(options.cliBin),
    options.subcommand,
    '--repo',
    options.shellQuote(options.repoPath),
  ].join(' ');
}

/**
 * Removes every managed hook command from the settings object (returns a new object).
 * Empty groups/events created by the removal are pruned; unrelated entries are untouched.
 */
export function removeGuardHooks(settings: ClaudeSettingsObject): {
  readonly settings: ClaudeSettingsObject;
  readonly removed: number;
} {
  const next: ClaudeSettingsObject = { ...settings };
  const hooks = settings.hooks;
  if (hooks === undefined || typeof hooks !== 'object' || hooks === null) {
    return { settings: next, removed: 0 };
  }

  let removed = 0;
  const nextHooks: Record<string, unknown> = {};
  for (const [eventName, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) {
      nextHooks[eventName] = groups;
      continue;
    }
    const keptGroups: unknown[] = [];
    for (const group of groups as ClaudeHookGroup[]) {
      if (typeof group !== 'object' || group === null || !Array.isArray(group.hooks)) {
        keptGroups.push(group);
        continue;
      }
      const keptHooks = group.hooks.filter((hook) => {
        const managed = isGuardManagedCommand((hook as { command?: unknown }).command);
        if (managed) {
          removed += 1;
        }
        return !managed;
      });
      if (keptHooks.length > 0) {
        keptGroups.push({ ...group, hooks: keptHooks });
      }
    }
    if (keptGroups.length > 0) {
      nextHooks[eventName] = keptGroups;
    }
  }

  if (Object.keys(nextHooks).length > 0) {
    next.hooks = nextHooks;
  } else {
    delete next.hooks;
  }
  return { settings: next, removed };
}

/**
 * Installs the managed entries, replacing any previous managed entries first so repeated
 * installs are idempotent. User entries are preserved in their original order.
 */
export function applyGuardHooks(
  settings: ClaudeSettingsObject,
  commandsBySubcommand: Readonly<Record<GuardHookSpec['subcommand'], string>>,
): ClaudeSettingsObject {
  const { settings: base } = removeGuardHooks(settings);
  const hooks: Record<string, unknown[]> = {};
  const existing = (base.hooks ?? {}) as Record<string, unknown>;
  for (const [eventName, groups] of Object.entries(existing)) {
    hooks[eventName] = Array.isArray(groups) ? [...groups] : [groups];
  }

  for (const spec of GUARD_HOOK_SPECS) {
    const group: ClaudeHookGroup = {
      ...(spec.matcher !== undefined ? { matcher: spec.matcher } : {}),
      hooks: [
        {
          type: 'command',
          command: commandsBySubcommand[spec.subcommand],
          timeout: spec.timeoutSeconds,
        },
      ],
    };
    const bucket = hooks[spec.event] ?? [];
    bucket.push(group);
    hooks[spec.event] = bucket;
  }

  return { ...base, hooks };
}

/** Reports which managed hook specs are present (by event + matcher + subcommand). */
export function inspectGuardHooks(settings: ClaudeSettingsObject): {
  readonly installed: readonly string[];
  readonly missing: readonly string[];
} {
  const hooks = (settings.hooks ?? {}) as Record<string, unknown>;
  const installed: string[] = [];
  const missing: string[] = [];
  for (const spec of GUARD_HOOK_SPECS) {
    const label = `${spec.event}${spec.matcher !== undefined ? `:${spec.matcher}` : ''}`;
    const groups = Array.isArray(hooks[spec.event]) ? (hooks[spec.event] as ClaudeHookGroup[]) : [];
    const found = groups.some(
      (group) =>
        typeof group === 'object' &&
        group !== null &&
        (spec.matcher === undefined || group.matcher === spec.matcher) &&
        Array.isArray(group.hooks) &&
        group.hooks.some(
          (hook) =>
            isGuardManagedCommand(hook.command) &&
            String(hook.command).includes(` ${spec.subcommand} --repo `),
        ),
    );
    (found ? installed : missing).push(label);
  }
  return { installed, missing };
}
