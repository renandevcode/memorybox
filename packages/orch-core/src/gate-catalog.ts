import type { AcceptanceCheck, GateId } from '@memorybox/contracts';

const SAFE_FILTER_REGEX = /^@?[a-zA-Z0-9._/@-]+$/;
const SHELL_META_REGEX = /[;&|`$<>\\!\n\r]/;

export type GateArgValue = string | number | boolean;
export type GateArgs = Readonly<Record<string, GateArgValue>>;

export type RepoStackKind = 'node' | 'python' | 'go' | 'unknown';

export interface DetectedRepoStack {
  readonly kind: RepoStackKind;
  readonly directoryExists: boolean;
  readonly isEmptyRepo?: boolean;
  readonly packageManager?: 'pnpm' | 'npm';
  readonly nodeScripts?: readonly string[];
  readonly isWorkspace?: boolean;
  readonly pythonTestRunner?: 'pytest' | 'unittest';
  readonly pythonTestsDir?: string;
  readonly hasPythonTypecheck?: boolean;
  readonly hasPythonLint?: boolean;
  readonly hasGoMod?: boolean;
}

export interface CommandGateDefinition {
  readonly id: GateId;
  readonly kind: 'command';
  readonly description: string;
  readonly defaultTimeoutMs: number;
  readonly allowedArgs?: readonly string[];
  readonly buildCommand: (args?: GateArgs) => {
    readonly executable: string;
    readonly argv: readonly string[];
  };
  readonly validateArgs?: (args: GateArgs) => string | null;
}

export interface BuiltinGateDefinition {
  readonly id: GateId;
  readonly kind: 'builtin';
  readonly builtin: 'file_exists' | 'grep';
  readonly description: string;
  readonly defaultTimeoutMs: number;
  readonly allowedArgs: readonly string[];
  readonly validateArgs: (args: GateArgs) => string | null;
}

export type GateDefinition = CommandGateDefinition | BuiltinGateDefinition;

export type GateCatalog = Readonly<Record<string, GateDefinition>>;

function validateSafeRelativePathArg(value: unknown, fieldName: string): string | null {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return `Gate arg "${fieldName}" must be a non-empty string`;
  }
  if (value.startsWith('/') || value.startsWith('~') || value.includes('\0')) {
    return `Gate arg "${fieldName}" must be a relative repository path`;
  }
  if (SHELL_META_REGEX.test(value)) {
    return `Gate arg "${fieldName}" contains forbidden shell metacharacters`;
  }
  const segments = value.replace(/\\/g, '/').split('/');
  if (segments.some((seg) => seg === '..' || seg === '.git')) {
    return `Gate arg "${fieldName}" cannot traverse outside repository or access .git`;
  }
  return null;
}

function validateOptionalFilterArg(args: GateArgs): string | null {
  const filter = args['filter'];
  if (filter === undefined) {
    return null;
  }
  if (typeof filter !== 'string' || !SAFE_FILTER_REGEX.test(filter) || filter.includes('..')) {
    return `Gate arg "filter" must match a safe workspace package filter (got "${String(filter)}")`;
  }
  return null;
}

function buildPnpmScriptCommand(
  script: string,
  args?: GateArgs,
): { readonly executable: string; readonly argv: readonly string[] } {
  const filter = args?.['filter'];
  if (typeof filter === 'string' && filter.length > 0) {
    return {
      executable: 'pnpm',
      argv: ['--filter', filter, script],
    };
  }
  return {
    executable: 'pnpm',
    argv: [script],
  };
}

function buildNodeScriptCommand(
  packageManager: 'pnpm' | 'npm',
  script: string,
  args?: GateArgs,
): { readonly executable: string; readonly argv: readonly string[] } {
  if (packageManager === 'npm') {
    const filter = args?.['filter'];
    if (typeof filter === 'string' && filter.length > 0) {
      return {
        executable: 'npm',
        argv: ['--workspace', filter, 'run', script],
      };
    }
    return {
      executable: 'npm',
      argv: ['run', script],
    };
  }
  return buildPnpmScriptCommand(script, args);
}

const BUILTIN_GATES: Readonly<Record<'file_exists' | 'grep', BuiltinGateDefinition>> =
  Object.freeze({
    file_exists: {
      id: 'file_exists',
      kind: 'builtin',
      builtin: 'file_exists',
      description: 'Verify that a repository-relative file exists inside the worktree',
      defaultTimeoutMs: 5_000,
      allowedArgs: ['path'],
      validateArgs: (args) => validateSafeRelativePathArg(args['path'], 'path'),
    },
    grep: {
      id: 'grep',
      kind: 'builtin',
      builtin: 'grep',
      description: 'Verify that a file matches (or does not match) a bounded regex pattern',
      defaultTimeoutMs: 5_000,
      allowedArgs: ['path', 'pattern', 'negate'],
      validateArgs: (args) => {
        const pathErr = validateSafeRelativePathArg(args['path'], 'path');
        if (pathErr !== null) return pathErr;
        const pattern = args['pattern'];
        if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > 256) {
          return 'Gate arg "pattern" must be a non-empty string up to 256 chars';
        }
        try {
          // Validate regex syntax eagerly during lint
          new RegExp(pattern);
        } catch (err) {
          return `Gate arg "pattern" is not a valid regex: ${err instanceof Error ? err.message : String(err)}`;
        }
        const negate = args['negate'];
        if (negate !== undefined && typeof negate !== 'boolean') {
          return 'Gate arg "negate" must be a boolean';
        }
        return null;
      },
    },
  });

/**
 * Closed named gate catalog (SEC-005).
 * PlanSpec acceptance checks may ONLY reference registered gate_ids from this catalog;
 * arbitrary AI-generated shell strings are strictly forbidden.
 */
export const DEFAULT_GATE_CATALOG: GateCatalog = Object.freeze({
  typecheck: {
    id: 'typecheck',
    kind: 'command',
    description: 'Run TypeScript strict typecheck across workspace or filtered package',
    defaultTimeoutMs: 180_000,
    allowedArgs: ['filter'],
    validateArgs: validateOptionalFilterArg,
    buildCommand: (args) => buildPnpmScriptCommand('typecheck', args),
  },
  lint: {
    id: 'lint',
    kind: 'command',
    description: 'Run ESLint across repository or filtered package',
    defaultTimeoutMs: 180_000,
    allowedArgs: ['filter'],
    validateArgs: validateOptionalFilterArg,
    buildCommand: (args) => buildPnpmScriptCommand('lint', args),
  },
  test: {
    id: 'test',
    kind: 'command',
    description: 'Run Vitest test suite across workspace or filtered package',
    defaultTimeoutMs: 300_000,
    allowedArgs: ['filter'],
    validateArgs: validateOptionalFilterArg,
    buildCommand: (args) => buildPnpmScriptCommand('test', args),
  },
  build: {
    id: 'build',
    kind: 'command',
    description: 'Run TypeScript package builds across workspace or filtered package',
    defaultTimeoutMs: 180_000,
    allowedArgs: ['filter'],
    validateArgs: validateOptionalFilterArg,
    buildCommand: (args) => buildPnpmScriptCommand('build', args),
  },
  format_check: {
    id: 'format_check',
    kind: 'command',
    description: 'Verify Prettier formatting without modifying files',
    defaultTimeoutMs: 120_000,
    allowedArgs: [],
    buildCommand: () => ({ executable: 'pnpm', argv: ['format:check'] }),
  },
  eval: {
    id: 'eval',
    kind: 'command',
    description: 'Run Memory Box v1 golden-30 regression evaluation',
    defaultTimeoutMs: 180_000,
    allowedArgs: [],
    buildCommand: () => ({ executable: 'pnpm', argv: ['eval'] }),
  },
  ...BUILTIN_GATES,
});

/**
 * Builds a closed, stack-compatible `GateCatalog` (SEC-005) from a deterministically detected
 * repository stack so inapplicable commands (`pnpm`, `typecheck`, etc.) are never validated as
 * default gates or executed on non-matching stacks (Node, Python, Go, unknown).
 */
export function buildGateCatalogForStack(stack: DetectedRepoStack): GateCatalog {
  if (stack.kind === 'node') {
    const pm = stack.packageManager ?? 'pnpm';
    const scripts = stack.nodeScripts !== undefined ? new Set(stack.nodeScripts) : null;
    const hasScript = (scriptName: string): boolean => scripts === null || scripts.has(scriptName);

    const gates: Record<string, GateDefinition> = { ...BUILTIN_GATES };
    const nodeScriptDefs: ReadonlyArray<{
      readonly id: GateId;
      readonly script: string;
      readonly description: string;
      readonly defaultTimeoutMs: number;
      readonly allowFilter: boolean;
    }> = [
      {
        id: 'typecheck',
        script: 'typecheck',
        description: `Run ${pm} typecheck script`,
        defaultTimeoutMs: 180_000,
        allowFilter: true,
      },
      {
        id: 'lint',
        script: 'lint',
        description: `Run ${pm} lint script`,
        defaultTimeoutMs: 180_000,
        allowFilter: true,
      },
      {
        id: 'test',
        script: 'test',
        description: `Run ${pm} test script`,
        defaultTimeoutMs: 300_000,
        allowFilter: true,
      },
      {
        id: 'build',
        script: 'build',
        description: `Run ${pm} build script`,
        defaultTimeoutMs: 180_000,
        allowFilter: true,
      },
      {
        id: 'format_check',
        script: 'format:check',
        description: `Run ${pm} format:check script`,
        defaultTimeoutMs: 120_000,
        allowFilter: false,
      },
      {
        id: 'eval',
        script: 'eval',
        description: `Run ${pm} eval script`,
        defaultTimeoutMs: 180_000,
        allowFilter: false,
      },
    ];

    for (const def of nodeScriptDefs) {
      if (!hasScript(def.script)) continue;
      gates[def.id] = {
        id: def.id,
        kind: 'command',
        description: def.description,
        defaultTimeoutMs: def.defaultTimeoutMs,
        allowedArgs: def.allowFilter ? ['filter'] : [],
        validateArgs: def.allowFilter ? validateOptionalFilterArg : undefined,
        buildCommand: (args) => buildNodeScriptCommand(pm, def.script, args),
      };
    }

    return Object.freeze(gates);
  }

  if (stack.kind === 'python') {
    const runner = stack.pythonTestRunner ?? 'unittest';
    const testsDir = stack.pythonTestsDir;
    const gates: Record<string, GateDefinition> = {
      test: {
        id: 'test',
        kind: 'command',
        description:
          runner === 'pytest'
            ? 'Run Python test suite via python3 -B -m pytest (no cache writes)'
            : 'Run Python test suite via python3 -B -m unittest discover',
        defaultTimeoutMs: 300_000,
        allowedArgs: [],
        buildCommand: () =>
          runner === 'pytest'
            ? {
                executable: 'python3',
                argv: ['-B', '-m', 'pytest', '-p', 'no:cacheprovider'],
              }
            : {
                executable: 'python3',
                argv:
                  testsDir !== undefined && testsDir.length > 0
                    ? ['-B', '-m', 'unittest', 'discover', '-s', testsDir]
                    : ['-B', '-m', 'unittest', 'discover'],
              },
      },
      ...BUILTIN_GATES,
    };

    if (stack.hasPythonTypecheck === true) {
      gates['typecheck'] = {
        id: 'typecheck',
        kind: 'command',
        description: 'Run Python static typecheck via python3 -B -m mypy',
        defaultTimeoutMs: 180_000,
        allowedArgs: [],
        buildCommand: () => ({
          executable: 'python3',
          argv: ['-B', '-m', 'mypy', '--no-incremental', '.'],
        }),
      };
    }

    if (stack.hasPythonLint === true) {
      gates['lint'] = {
        id: 'lint',
        kind: 'command',
        description: 'Run Python linter via ruff check',
        defaultTimeoutMs: 180_000,
        allowedArgs: [],
        buildCommand: () => ({
          executable: 'ruff',
          argv: ['check', '--no-cache', '.'],
        }),
      };
    }

    return Object.freeze(gates);
  }

  if (stack.kind === 'go') {
    return Object.freeze({
      test: {
        id: 'test',
        kind: 'command',
        description: 'Run Go test suite via go test ./...',
        defaultTimeoutMs: 300_000,
        allowedArgs: [],
        buildCommand: () => ({ executable: 'go', argv: ['test', './...'] }),
      },
      build: {
        id: 'build',
        kind: 'command',
        description: 'Verify Go package compilation via go build ./...',
        defaultTimeoutMs: 180_000,
        allowedArgs: [],
        buildCommand: () => ({ executable: 'go', argv: ['build', './...'] }),
      },
      lint: {
        id: 'lint',
        kind: 'command',
        description: 'Run Go static analysis via go vet ./...',
        defaultTimeoutMs: 180_000,
        allowedArgs: [],
        buildCommand: () => ({ executable: 'go', argv: ['vet', './...'] }),
      },
      ...BUILTIN_GATES,
    });
  }

  // Unknown stack: expose only builtin file_exists/grep gates (fail-closed if no valid check exists)
  return Object.freeze({ ...BUILTIN_GATES });
}

export function extendGateCatalog(
  extra: Readonly<Record<string, GateDefinition>>,
  base: GateCatalog = DEFAULT_GATE_CATALOG,
): GateCatalog {
  return Object.freeze({
    ...base,
    ...extra,
  });
}

export interface GateValidationIssue {
  readonly code: 'UNKNOWN_GATE_ID' | 'DISALLOWED_GATE_ARG' | 'INVALID_GATE_ARG';
  readonly message: string;
}

export function validateAcceptanceCheckAgainstCatalog(
  check: AcceptanceCheck,
  catalog: GateCatalog = DEFAULT_GATE_CATALOG,
): readonly GateValidationIssue[] {
  const def = catalog[check.cmd];
  if (def === undefined) {
    return [
      {
        code: 'UNKNOWN_GATE_ID',
        message: `Acceptance check references unregistered gate_id "${check.cmd}" (SEC-005)`,
      },
    ];
  }

  const issues: GateValidationIssue[] = [];
  const args = check.args ?? {};
  const allowed = new Set(def.allowedArgs ?? []);

  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      issues.push({
        code: 'DISALLOWED_GATE_ARG',
        message: `Gate "${check.cmd}" does not allow argument "${key}"`,
      });
    }
  }

  if (def.validateArgs !== undefined) {
    const err = def.validateArgs(args);
    if (err !== null) {
      issues.push({
        code: 'INVALID_GATE_ARG',
        message: err,
      });
    }
  }

  return issues;
}

/**
 * Detects false-green zero-test executions from Python `unittest` (`Ran 0 tests in 0.000s`
 * exits 0 in Python stdlib) so an empty/broken test suite never passes a required `test` gate.
 */
export function detectZeroTestsExecuted(
  gateId: string,
  executable: string,
  argv: readonly string[],
  output: string,
): string | null {
  if (gateId !== 'test') return null;
  const binName = executable.split(/[\\/]/).pop() ?? executable;
  const isPythonUnittest = /^python(?:\d+(?:\.\d+)*)?$/i.test(binName) && argv.includes('unittest');
  if (!isPythonUnittest) return null;
  if (/^\s*Ran\s+0\s+tests?\s+in\b/m.test(output)) {
    return 'Python unittest collected 0 tests (Ran 0 tests) — refusing false-green test gate';
  }
  return null;
}
