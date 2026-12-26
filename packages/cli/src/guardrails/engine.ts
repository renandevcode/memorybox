import * as fs from 'node:fs';
import * as path from 'node:path';
import { redactText } from '@memorybox/redaction';
import { STAGE1_RULE_DATA as STAGE1_GUARDRAIL_RULES } from './rules-data.js';
import type {
  DeclarativeGuardrailRule,
  DeclarativePatternSpec,
  GuardrailEvaluationResult,
  GuardrailWarning,
} from './schema.js';

interface ParsedDiffFile {
  readonly filePath: string;
  readonly addedLines: readonly { readonly lineNumber: number; readonly text: string }[];
  readonly fullAddedText: string;
}

function compileRegex(spec: DeclarativePatternSpec): RegExp {
  return new RegExp(spec.regex, spec.flags ?? '');
}

function matchesAny(text: string, specs: readonly DeclarativePatternSpec[] | undefined): boolean {
  if (specs === undefined || specs.length === 0) {
    return false;
  }
  return specs.some((spec) => compileRegex(spec).test(text));
}

function normalizePosixPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function globToRegExp(glob: string): RegExp {
  const normalized = normalizePosixPath(glob);
  let pattern = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i] ?? '';
    if (ch === '*' && normalized[i + 1] === '*') {
      if (normalized[i + 2] === '/') {
        pattern += '(?:.*/)?';
        i += 3;
      } else {
        pattern += '.*';
        i += 2;
      }
      continue;
    }
    if (ch === '*') {
      pattern += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      pattern += '[^/]';
      i += 1;
      continue;
    }
    if (/[.+^${}()|[\]\\]/.test(ch)) {
      pattern += `\\${ch}`;
    } else {
      pattern += ch;
    }
    i += 1;
  }
  pattern += '$';
  return new RegExp(pattern);
}

function pathMatchesGlobs(filePath: string, globs: readonly string[] | undefined): boolean {
  if (globs === undefined || globs.length === 0) {
    return true;
  }
  const normalized = normalizePosixPath(filePath);
  return globs.some((glob) => globToRegExp(glob).test(normalized));
}

function sanitizeSnippet(raw: string, maxLen = 140): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  const redacted = redactText(collapsed).redacted;
  if (redacted.length <= maxLen) {
    return redacted;
  }
  return `${redacted.slice(0, maxLen - 1)}…`;
}

export function parseUnifiedGitDiff(diffText: string): readonly ParsedDiffFile[] {
  const files: ParsedDiffFile[] = [];
  let currentPath: string | null = null;
  let currentLine = 0;
  let currentAdded: Array<{ readonly lineNumber: number; readonly text: string }> = [];

  const flush = (): void => {
    if (currentPath !== null) {
      files.push({
        filePath: currentPath,
        addedLines: currentAdded,
        fullAddedText: currentAdded.map((entry) => entry.text).join('\n'),
      });
    }
  };

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith('diff --git ')) {
      flush();
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(rawLine);
      currentPath = match !== null ? normalizePosixPath(match[2] ?? '') : null;
      currentLine = 0;
      currentAdded = [];
      continue;
    }

    if (rawLine.startsWith('+++ b/')) {
      currentPath = normalizePosixPath(rawLine.slice(6));
      continue;
    }

    if (rawLine.startsWith('+++ /dev/null')) {
      currentPath = null;
      continue;
    }

    const hunkMatch = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine);
    if (hunkMatch !== null) {
      currentLine = Number.parseInt(hunkMatch[1] ?? '0', 10);
      continue;
    }

    if (currentPath === null) {
      continue;
    }

    if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      currentAdded.push({ lineNumber: currentLine, text: rawLine.slice(1) });
      currentLine += 1;
      continue;
    }

    if (rawLine.startsWith(' ')) {
      currentLine += 1;
    }
  }

  flush();
  return files;
}

export interface ShellCommandGuardrailInput {
  readonly command: string;
  readonly repoPath?: string;
  readonly hasPackageJson?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly rules?: readonly DeclarativeGuardrailRule[];
}

export function evaluateShellCommandGuardrails(
  input: ShellCommandGuardrailInput,
): GuardrailEvaluationResult {
  const rules = (input.rules ?? STAGE1_GUARDRAIL_RULES).filter((rule) =>
    rule.surfaces.includes('shell_command'),
  );
  const command = input.command.trim();
  if (command.length === 0) {
    return {
      surface: 'shell_command',
      mode: 'warn',
      rules_checked: rules.length,
      warnings: [],
    };
  }

  let hasPackageJson = input.hasPackageJson;
  if (hasPackageJson === undefined && input.repoPath !== undefined) {
    try {
      hasPackageJson = fs.existsSync(path.join(input.repoPath, 'package.json'));
    } catch {
      hasPackageJson = true;
    }
  }

  const warnings: GuardrailWarning[] = [];

  for (const rule of rules) {
    if (rule.require_missing_package_json === true && hasPackageJson !== false) {
      continue;
    }

    if (
      rule.id === 'G2_PYTHON_BYTECODE_WORKTREE' &&
      input.env?.['PYTHONDONTWRITEBYTECODE'] === '1'
    ) {
      continue;
    }

    const matchedCommand = matchesAny(command, rule.command_patterns);
    if (!matchedCommand) {
      continue;
    }

    if (matchesAny(command, rule.command_allow_patterns)) {
      continue;
    }

    warnings.push({
      rule_id: rule.id,
      kind: rule.kind,
      mode: 'warn',
      surface: 'shell_command',
      file_path: null,
      line_number: null,
      snippet_redacted: sanitizeSnippet(command),
      message: rule.message,
      remediation: rule.remediation,
    });
  }

  return {
    surface: 'shell_command',
    mode: 'warn',
    rules_checked: rules.length,
    warnings,
  };
}

export interface GitDiffGuardrailInput {
  readonly diffText: string;
  readonly changedPaths?: readonly string[];
  readonly rules?: readonly DeclarativeGuardrailRule[];
}

export function evaluateGitDiffGuardrails(input: GitDiffGuardrailInput): GuardrailEvaluationResult {
  const rules = (input.rules ?? STAGE1_GUARDRAIL_RULES).filter((rule) =>
    rule.surfaces.includes('git_diff'),
  );
  const parsedFiles = parseUnifiedGitDiff(input.diffText);
  const allPaths = new Set<string>(parsedFiles.map((file) => file.filePath));
  for (const extraPath of input.changedPaths ?? []) {
    const normalized = normalizePosixPath(extraPath.trim());
    if (normalized.length > 0) {
      allPaths.add(normalized);
    }
  }

  const warnings: GuardrailWarning[] = [];
  const emittedKeys = new Set<string>();

  for (const rule of rules) {
    // 1. Protected path checks across all changed/untracked paths
    if (rule.forbidden_paths !== undefined && rule.forbidden_paths.length > 0) {
      for (const candidatePath of allPaths) {
        if (!pathMatchesGlobs(candidatePath, rule.path_globs)) {
          continue;
        }
        if (matchesAny(candidatePath, rule.forbidden_paths)) {
          const dedupeKey = `${rule.id}:path:${candidatePath}`;
          if (emittedKeys.has(dedupeKey)) {
            continue;
          }
          emittedKeys.add(dedupeKey);
          warnings.push({
            rule_id: rule.id,
            kind: rule.kind,
            mode: 'warn',
            surface: 'git_diff',
            file_path: sanitizeSnippet(candidatePath, 160),
            line_number: null,
            snippet_redacted: sanitizeSnippet(candidatePath, 140),
            message: rule.message,
            remediation: rule.remediation,
          });
        }
      }
    }

    // 2. Added-line declarative pattern checks scoped to matching path globs
    if (rule.diff_added_patterns === undefined || rule.diff_added_patterns.length === 0) {
      continue;
    }

    for (const file of parsedFiles) {
      if (!pathMatchesGlobs(file.filePath, rule.path_globs)) {
        continue;
      }

      if (matchesAny(file.fullAddedText, rule.diff_file_allow_patterns)) {
        continue;
      }

      for (const added of file.addedLines) {
        if (!matchesAny(added.text, rule.diff_added_patterns)) {
          continue;
        }
        if (matchesAny(added.text, rule.diff_line_allow_patterns)) {
          continue;
        }

        const dedupeKey = `${rule.id}:${file.filePath}:${added.lineNumber}`;
        if (emittedKeys.has(dedupeKey)) {
          continue;
        }
        emittedKeys.add(dedupeKey);

        warnings.push({
          rule_id: rule.id,
          kind: rule.kind,
          mode: 'warn',
          surface: 'git_diff',
          file_path: sanitizeSnippet(file.filePath, 160),
          line_number: added.lineNumber,
          snippet_redacted: sanitizeSnippet(added.text),
          message: rule.message,
          remediation: rule.remediation,
        });
      }
    }
  }

  return {
    surface: 'git_diff',
    mode: 'warn',
    rules_checked: rules.length,
    warnings,
  };
}

export function formatGuardrailWarningsText(warnings: readonly GuardrailWarning[]): string {
  if (warnings.length === 0) {
    return '';
  }

  const lines: string[] = [`[Memory Box Guardrails — warn mode (${warnings.length} aviso(s))]`];
  for (const warning of warnings) {
    const location =
      warning.file_path !== null
        ? warning.line_number !== null
          ? ` (${warning.file_path}:${warning.line_number})`
          : ` (${warning.file_path})`
        : '';
    lines.push(`- [${warning.rule_id}${location}] ${warning.message}`);
    lines.push(`  Trecho: ${warning.snippet_redacted}`);
    lines.push(`  Sugestão: ${warning.remediation}`);
  }
  return redactText(lines.join('\n')).redacted;
}
