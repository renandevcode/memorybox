import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { redactText } from '@memorybox/redaction';
import { evaluateGitDiffGuardrails, evaluateShellCommandGuardrails } from './engine.js';
import { STAGE1_RULE_DATA as STAGE1_GUARDRAIL_RULES } from './rules-data.js';
import type { GuardrailWarning } from './schema.js';

export const CONSTITUTION_REL_DIR = path.join('.memorybox', 'constitution');
const BRIEFING_MAX_CHARS = 4000;
const GIT_TIMEOUT_MS = 1500;

/** Fail-open parse: any malformed stdin yields an empty object, never an exception. */
export function parseHookPayload(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Deterministic briefing body: the repo constitution (sorted, redacted) plus the closed
 * list of Stage 1 guardrail titles. No timestamps, so output is reproducible.
 */
export function buildGuardBriefingBody(repoPath: string): string {
  const parts: string[] = [];
  const dir = path.join(repoPath, CONSTITUTION_REL_DIR);
  let files: string[] = [];
  try {
    files = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith('.md'))
      .sort();
  } catch {
    files = [];
  }
  for (const name of files) {
    try {
      const content = fs.readFileSync(path.join(dir, name), 'utf8').trim();
      if (content.length > 0) {
        parts.push(`### ${name}\n${content}`);
      }
    } catch {
      // Unreadable constitution file: skip it (fail-open).
    }
  }

  const ruleLines = STAGE1_GUARDRAIL_RULES.map((rule) => `- ${rule.id}: ${rule.title}`);
  parts.push(`### Guardrails (modo warn)\n${ruleLines.join('\n')}`);

  return redactText(parts.join('\n\n')).redacted;
}

export function buildSessionStartAdditionalContext(repoPath: string): string {
  const body = buildGuardBriefingBody(repoPath);
  const clipped =
    body.length > BRIEFING_MAX_CHARS ? `${body.slice(0, BRIEFING_MAX_CHARS - 1)}…` : body;
  return `[Memory Box — briefing]\n${clipped}`;
}

export function collectShellWarnings(command: string, repoPath: string): GuardrailWarning[] {
  return evaluateShellCommandGuardrails({ command, repoPath }).warnings.slice();
}

/**
 * Evaluates the end-of-turn working-tree diff (tracked changes vs HEAD plus untracked
 * files). Read-only Git plumbing via argument arrays; any Git failure yields no warnings.
 */
export function collectStopWarnings(repoPath: string): GuardrailWarning[] {
  const diff = runGit(repoPath, ['diff', 'HEAD', '--unified=0', '--no-color', '--no-ext-diff']);
  if (diff === null) {
    return [];
  }
  const untracked = runGit(repoPath, ['ls-files', '--others', '--exclude-standard']);
  const changedPaths = untracked === null ? [] : untracked.split('\n').filter((p) => p.length > 0);
  return evaluateGitDiffGuardrails({ diffText: diff, changedPaths }).warnings.slice();
}

function runGit(repoPath: string, args: readonly string[]): string | null {
  const res = spawnSync('git', ['-C', repoPath, ...args], {
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (res.error !== undefined || res.status !== 0) {
    return null;
  }
  return res.stdout;
}

export function formatWarningsForHook(warnings: readonly GuardrailWarning[]): string | null {
  if (warnings.length === 0) {
    return null;
  }
  const lines = [
    `[Memory Box Guardrails — warn (${warnings.length} aviso(s), nada foi bloqueado)]`,
  ];
  for (const warning of warnings) {
    const location =
      warning.file_path !== null
        ? warning.line_number !== null
          ? ` (${warning.file_path}:${warning.line_number})`
          : ` (${warning.file_path})`
        : '';
    lines.push(`- [${warning.rule_id}${location}] ${warning.message}`);
    lines.push(`  Sugestão: ${warning.remediation}`);
  }
  return redactText(lines.join('\n')).redacted;
}
