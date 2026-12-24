import { SKILL_LOCK_FILENAME, type AuthorizedEffect, type PlanTask } from '@memorybox/contracts';

export type FileChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export interface WorktreeFileChange {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: FileChangeStatus;
}

export type ScopeViolationCode =
  | 'EMPTY_DIFF'
  | 'INVALID_PATH'
  | 'OUTSIDE_TOUCHES_PATHS'
  | 'FORBIDDEN_PATH_TOUCHED'
  | 'PROTECTED_TEST_MODIFIED'
  | 'AGENT_INSTRUCTIONS_MODIFIED'
  | 'GATE_CONFIG_MODIFIED'
  | 'UNAUTHORIZED_DEPENDENCY_CHANGE'
  | 'UNAUTHORIZED_SCHEMA_MIGRATION'
  | 'UNAUTHORIZED_SETUP_SCRIPT_CHANGE';

export interface ScopeViolation {
  readonly code: ScopeViolationCode;
  readonly path: string;
  readonly level3: boolean;
  readonly message: string;
}

export interface ScopeGuardResult {
  readonly compliant: boolean;
  readonly requiresHumanApproval: boolean;
  readonly violations: readonly ScopeViolation[];
}

const GATE_CONFIG_PATTERNS: readonly string[] = [
  'eslint.config.*',
  '.eslintrc*',
  'tsconfig.json',
  'tsconfig.*.json',
  '**/tsconfig.json',
  '**/tsconfig.*.json',
  'vitest.config.*',
  'vitest.*.config.*',
  '**/vitest.config.*',
  '.prettierrc*',
  '.prettierignore',
  '.github/workflows/**',
  'pnpm-workspace.yaml',
  '.orch/**',
  'pytest.ini',
  'mypy.ini',
  '.mypy.ini',
  'ruff.toml',
  '.ruff.toml',
];

const SETUP_SCRIPT_PATTERNS: readonly string[] = [
  'install.sh',
  '**/install.sh',
  'setup.sh',
  '**/setup.sh',
  'bootstrap.sh',
  '**/bootstrap.sh',
  'scripts/install*',
  'scripts/setup*',
  'scripts/bootstrap*',
  '**/scripts/install*',
  '**/scripts/setup*',
  '**/scripts/bootstrap*',
  'setup.py',
  '**/setup.py',
  'postinstall.*',
  '**/postinstall.*',
  'preinstall.*',
  '**/preinstall.*',
];

const PROTECTED_TEST_PATTERNS: readonly string[] = [
  '**/*.test.ts',
  '**/*.test.tsx',
  '**/*.test.js',
  '**/*.test.mjs',
  '**/*.spec.ts',
  '**/*.spec.tsx',
  '**/*.spec.js',
  '**/__snapshots__/**',
  'tests/architecture/**',
  'tests/replay/**',
  'tests/recovery/**',
  'tests/spikes/**',
];

const DEPENDENCY_MANIFEST_PATTERNS: readonly string[] = [
  'package.json',
  '**/package.json',
  'pnpm-lock.yaml',
];

const SCHEMA_MIGRATION_PATTERNS: readonly string[] = [
  '**/migrations/**',
  '**/migrations.ts',
  '**/*.sql',
];

/**
 * Normalizes a repository-relative POSIX path and rejects traversal, absolute paths, or `.git`.
 */
export function normalizeRepoRelativePath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) {
    return null;
  }
  const posix = trimmed.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (posix.length === 0 || posix.startsWith('/') || posix.startsWith('~')) {
    return null;
  }
  const segments = posix.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..' || seg === '.git') {
      return null;
    }
  }
  return segments.join('/');
}

function globPatternToRegex(pattern: string): RegExp {
  let regexStr = '^';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          // `**/` matches zero or more directories
          regexStr += '(?:.*/)?';
          i += 3;
        } else {
          regexStr += '.*';
          i += 2;
        }
      } else {
        regexStr += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regexStr += `\\${ch}`;
      i += 1;
    } else {
      regexStr += ch;
      i += 1;
    }
  }
  regexStr += '$';
  return new RegExp(regexStr);
}

/**
 * Matches a normalized repository-relative path against a glob or directory/file prefix pattern.
 */
export function matchesPathPattern(filePath: string, rawPattern: string): boolean {
  const normalizedPath = normalizeRepoRelativePath(filePath);
  const normalizedPattern = normalizeRepoRelativePath(rawPattern);
  if (normalizedPath === null || normalizedPattern === null) {
    return false;
  }

  if (normalizedPath === normalizedPattern) {
    return true;
  }

  // Treat plain directory paths (without wildcards) as matching anything underneath them.
  if (!/[*?]/.test(normalizedPattern)) {
    return normalizedPath.startsWith(`${normalizedPattern}/`);
  }

  return globPatternToRegex(normalizedPattern).test(normalizedPath);
}

export function matchesAnyPattern(filePath: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => matchesPathPattern(filePath, pattern));
}

function staticPrefixBeforeWildcard(pattern: string): string {
  const normalized = normalizeRepoRelativePath(pattern) ?? '';
  const wildcardIdx = normalized.search(/[*?]/);
  if (wildcardIdx === -1) {
    return normalized;
  }
  const before = normalized.slice(0, wildcardIdx).replace(/\/+$/, '');
  return before;
}

/**
 * Conservative overlap detector between two path patterns (used by Spec Linter to prevent
 * `touches_paths` from overlapping `forbidden_paths`).
 */
export function pathPatternsOverlap(patternA: string, patternB: string): boolean {
  const normA = normalizeRepoRelativePath(patternA);
  const normB = normalizeRepoRelativePath(patternB);
  if (normA === null || normB === null) {
    return false;
  }

  if (normA === normB) {
    return true;
  }

  const aHasWildcard = /[*?]/.test(normA);
  const bHasWildcard = /[*?]/.test(normB);

  if (!aHasWildcard && !bHasWildcard) {
    return normA.startsWith(`${normB}/`) || normB.startsWith(`${normA}/`);
  }

  if (!aHasWildcard && bHasWildcard) {
    return (
      matchesPathPattern(normA, normB) ||
      staticPrefixBeforeWildcard(normB).startsWith(`${normA}/`) ||
      staticPrefixBeforeWildcard(normB) === normA
    );
  }

  if (aHasWildcard && !bHasWildcard) {
    return (
      matchesPathPattern(normB, normA) ||
      staticPrefixBeforeWildcard(normA).startsWith(`${normB}/`) ||
      staticPrefixBeforeWildcard(normA) === normB
    );
  }

  // Both contain wildcards: compare static directory prefixes.
  const prefixA = staticPrefixBeforeWildcard(normA);
  const prefixB = staticPrefixBeforeWildcard(normB);
  if (prefixA === '' || prefixB === '') {
    // At least one wildcard starts at repo root (e.g. `**/*.ts`).
    // If both share a concrete suffix extension (e.g. `.ts` vs `.md`), distinguish them; otherwise conservative overlap.
    const extA = normA.match(/(\.[a-z0-9]+)$/i)?.[1];
    const extB = normB.match(/(\.[a-z0-9]+)$/i)?.[1];
    if (extA !== undefined && extB !== undefined && extA !== extB) {
      return false;
    }
    return true;
  }

  return (
    prefixA === prefixB || prefixA.startsWith(`${prefixB}/`) || prefixB.startsWith(`${prefixA}/`)
  );
}

export function isAgentInstructionPath(filePath: string): boolean {
  const segments = filePath.split('/');
  return segments.some((segment) =>
    [
      'AGENTS.md',
      'AGENTS.override.md',
      'CLAUDE.md',
      '.agents',
      '.claude',
      SKILL_LOCK_FILENAME,
    ].includes(segment),
  );
}

export function isGateConfigPath(filePath: string): boolean {
  return matchesAnyPattern(filePath, GATE_CONFIG_PATTERNS);
}

export function isProtectedTestPath(filePath: string): boolean {
  return matchesAnyPattern(filePath, PROTECTED_TEST_PATTERNS);
}

export function isDependencyManifestPath(filePath: string): boolean {
  return matchesAnyPattern(filePath, DEPENDENCY_MANIFEST_PATTERNS);
}

export function isSchemaMigrationPath(filePath: string): boolean {
  return matchesAnyPattern(filePath, SCHEMA_MIGRATION_PATTERNS);
}

export function isSetupScriptPath(filePath: string): boolean {
  return matchesAnyPattern(filePath, SETUP_SCRIPT_PATTERNS);
}

export interface EvaluateScopeGuardInput {
  readonly task: PlanTask;
  readonly planAuthorizedEffects?: readonly AuthorizedEffect[];
  readonly changes: readonly WorktreeFileChange[];
  readonly allowEmptyDiff?: boolean;
  readonly agentInstructionsApproved?: boolean;
}

/**
 * Deterministic scope_guard (SEC-005 / ORCHESTRATOR_SPEC §3-§4):
 * - Every modified file must lie within `task.touches_paths`.
 * - Zero files may touch `task.forbidden_paths` (Level 3 block).
 * - Modifying/deleting gate configs is blocked unless `modify_gate_config` is authorized.
 * - Adding a NEW test file inside `touches_paths` is ALLOWED; modifying/deleting/renaming an
 *   existing protected test is blocked (Level 3) unless `modify_protected_test` is authorized.
 */
export function evaluateScopeGuard(input: EvaluateScopeGuardInput): ScopeGuardResult {
  const violations: ScopeViolation[] = [];
  const authorized = new Set<string>([
    ...(input.planAuthorizedEffects ?? []),
    ...input.task.authorized_effects,
  ]);

  if (input.changes.length === 0 && input.allowEmptyDiff !== true) {
    violations.push({
      code: 'EMPTY_DIFF',
      path: '.',
      level3: false,
      message: 'Maker produced an empty diff with no file changes',
    });
  }

  for (const change of input.changes) {
    const affectedPaths =
      change.oldPath !== undefined ? [change.oldPath, change.path] : [change.path];

    for (const rawTarget of affectedPaths) {
      const target = normalizeRepoRelativePath(rawTarget);
      if (target === null) {
        violations.push({
          code: 'INVALID_PATH',
          path: rawTarget,
          level3: true,
          message: `Invalid or forbidden repository path "${rawTarget}"`,
        });
        continue;
      }

      if (isAgentInstructionPath(target) && input.agentInstructionsApproved !== true) {
        violations.push({
          code: 'AGENT_INSTRUCTIONS_MODIFIED',
          path: target,
          level3: true,
          message: 'Agent instruction changes require explicit human approval for this diff',
        });
      }

      if (matchesAnyPattern(target, input.task.forbidden_paths)) {
        violations.push({
          code: 'FORBIDDEN_PATH_TOUCHED',
          path: target,
          level3: true,
          message: `Path "${target}" matches forbidden_paths (SEC-005)`,
        });
        continue;
      }

      if (!matchesAnyPattern(target, input.task.touches_paths)) {
        violations.push({
          code: 'OUTSIDE_TOUCHES_PATHS',
          path: target,
          level3: false,
          message: `Path "${target}" is outside task touches_paths`,
        });
      }

      if (isGateConfigPath(target) && !authorized.has('modify_gate_config')) {
        violations.push({
          code: 'GATE_CONFIG_MODIFIED',
          path: target,
          level3: true,
          message: `Gate/tooling configuration "${target}" cannot be modified without authorized_effects: ["modify_gate_config"] (SEC-005)`,
        });
      }

      // SEC-005 test policy: adding a brand-new test file is permitted; modifying, deleting, or
      // renaming an existing test file is Level 3 unless explicitly authorized.
      if (
        isProtectedTestPath(target) &&
        change.status !== 'added' &&
        !authorized.has('modify_protected_test')
      ) {
        violations.push({
          code: 'PROTECTED_TEST_MODIFIED',
          path: target,
          level3: true,
          message: `Protected test "${target}" (${change.status}) cannot be altered without authorized_effects: ["modify_protected_test"] (SEC-005)`,
        });
      }

      if (isDependencyManifestPath(target) && !authorized.has('add_dependency')) {
        violations.push({
          code: 'UNAUTHORIZED_DEPENDENCY_CHANGE',
          path: target,
          level3: true,
          message: `Dependency manifest "${target}" cannot be modified without authorized_effects: ["add_dependency"]`,
        });
      }

      if (isSchemaMigrationPath(target) && !authorized.has('schema_migration')) {
        violations.push({
          code: 'UNAUTHORIZED_SCHEMA_MIGRATION',
          path: target,
          level3: true,
          message: `Schema/migration path "${target}" cannot be modified without authorized_effects: ["schema_migration"]`,
        });
      }

      if (isSetupScriptPath(target) && !authorized.has('modify_setup_script')) {
        violations.push({
          code: 'UNAUTHORIZED_SETUP_SCRIPT_CHANGE',
          path: target,
          level3: true,
          message: `Setup/installation script "${target}" cannot be modified without authorized_effects: ["modify_setup_script"] (SEC-005)`,
        });
      }
    }
  }

  return {
    compliant: violations.length === 0,
    requiresHumanApproval: violations.some((v) => v.level3),
    violations,
  };
}
