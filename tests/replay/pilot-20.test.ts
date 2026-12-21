import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MANIFEST_PATH = path.join(REPO_ROOT, 'tests', 'replay', 'pilot-20.manifest.json');

const GIT_SHA_REGEX = /^[0-9a-f]{40}$/;
const TASK_ID_REGEX = /^pilot-(?:0[1-9]|1\d|20)$/;
const VALID_CATEGORIES = new Set([
  'relevant_prior_memory',
  'greenfield_new',
  'stale_or_noisy_history',
] as const);

type PilotCategory = 'relevant_prior_memory' | 'greenfield_new' | 'stale_or_noisy_history';

interface PilotTask {
  readonly task_id: string;
  readonly category: PilotCategory;
  readonly base_sha: string;
  readonly reference_sha: string;
  readonly objective: string;
  readonly touches_paths: readonly string[];
  readonly acceptance_cmd: string;
  readonly rationale?: string;
}

interface PilotManifest {
  readonly schema_version: 1;
  readonly repo: 'memorybox';
  readonly frozen_at_baseline_sha: string;
  readonly category_quotas: {
    readonly relevant_prior_memory: 8;
    readonly greenfield_new: 6;
    readonly stale_or_noisy_history: 6;
  };
  readonly tasks: readonly PilotTask[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNonEmptyString(value: unknown, label: string, minLen = 1): string {
  if (typeof value !== 'string' || value.trim().length < minLen) {
    throw new Error(`${label} must be a string with length >= ${String(minLen)}`);
  }
  return value;
}

function assertGitSha(value: unknown, label: string): string {
  const str = assertNonEmptyString(value, label, 40);
  if (!GIT_SHA_REGEX.test(str)) {
    throw new Error(`${label} must be a 40-char lowercase hex git SHA, got: ${str}`);
  }
  return str;
}

function parsePilotManifest(raw: unknown): PilotManifest {
  if (!isRecord(raw)) {
    throw new Error('Manifest root must be a JSON object');
  }
  if (raw['schema_version'] !== 1) {
    throw new Error(`Expected schema_version=1, got ${String(raw['schema_version'])}`);
  }
  if (raw['repo'] !== 'memorybox') {
    throw new Error(`Expected repo="memorybox", got ${String(raw['repo'])}`);
  }
  const frozenAt = assertGitSha(raw['frozen_at_baseline_sha'], 'frozen_at_baseline_sha');

  if (!isRecord(raw['category_quotas'])) {
    throw new Error('category_quotas must be an object');
  }
  const quotas = raw['category_quotas'];
  if (
    quotas['relevant_prior_memory'] !== 8 ||
    quotas['greenfield_new'] !== 6 ||
    quotas['stale_or_noisy_history'] !== 6
  ) {
    throw new Error('category_quotas must be exactly 8 / 6 / 6');
  }

  if (!Array.isArray(raw['tasks']) || raw['tasks'].length !== 20) {
    throw new Error('tasks must be an array of exactly 20 entries');
  }

  const tasks: PilotTask[] = raw['tasks'].map((entry, idx) => {
    const prefix = `tasks[${String(idx)}]`;
    if (!isRecord(entry)) {
      throw new Error(`${prefix} must be an object`);
    }
    const task_id = assertNonEmptyString(entry['task_id'], `${prefix}.task_id`);
    if (!TASK_ID_REGEX.test(task_id)) {
      throw new Error(`${prefix}.task_id must match pilot-01..pilot-20, got ${task_id}`);
    }
    const categoryRaw = assertNonEmptyString(entry['category'], `${prefix}.category`);
    if (!VALID_CATEGORIES.has(categoryRaw as PilotCategory)) {
      throw new Error(`${prefix}.category invalid: ${categoryRaw}`);
    }
    const category = categoryRaw as PilotCategory;
    const base_sha = assertGitSha(entry['base_sha'], `${prefix}.base_sha`);
    const reference_sha = assertGitSha(entry['reference_sha'], `${prefix}.reference_sha`);
    if (base_sha === reference_sha) {
      throw new Error(`${prefix} base_sha and reference_sha must differ`);
    }
    const objective = assertNonEmptyString(entry['objective'], `${prefix}.objective`, 20);
    const acceptance_cmd = assertNonEmptyString(
      entry['acceptance_cmd'],
      `${prefix}.acceptance_cmd`,
      5,
    );
    if (!Array.isArray(entry['touches_paths']) || entry['touches_paths'].length === 0) {
      throw new Error(`${prefix}.touches_paths must be a non-empty array`);
    }
    const touches_paths = entry['touches_paths'].map((p, pIdx) =>
      assertNonEmptyString(p, `${prefix}.touches_paths[${String(pIdx)}]`),
    );

    const rationale =
      entry['rationale'] !== undefined
        ? assertNonEmptyString(entry['rationale'], `${prefix}.rationale`, 10)
        : undefined;

    return {
      task_id,
      category,
      base_sha,
      reference_sha,
      objective,
      touches_paths,
      acceptance_cmd,
      ...(rationale !== undefined ? { rationale } : {}),
    };
  });

  return {
    schema_version: 1,
    repo: 'memorybox',
    frozen_at_baseline_sha: frozenAt,
    category_quotas: {
      relevant_prior_memory: 8,
      greenfield_new: 6,
      stale_or_noisy_history: 6,
    },
    tasks,
  };
}

function git(args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function isShallowRepo(): boolean {
  try {
    return git(['rev-parse', '--is-shallow-repository']) === 'true';
  } catch {
    return true;
  }
}

describe('P0.2 — Frozen Pilot-20 Replay Manifest (tests/replay/pilot-20.manifest.json)', () => {
  it('conforms to schema with 20 unique tasks distributed 8 / 6 / 6', async () => {
    const raw = await fs.readFile(MANIFEST_PATH, 'utf8');
    const parsed = parsePilotManifest(JSON.parse(raw));

    const taskIds = new Set(parsed.tasks.map((t) => t.task_id));
    expect(taskIds.size).toBe(20);

    const refShas = new Set(parsed.tasks.map((t) => t.reference_sha));
    expect(refShas.size).toBe(20);

    const counts: Record<PilotCategory, number> = {
      relevant_prior_memory: 0,
      greenfield_new: 0,
      stale_or_noisy_history: 0,
    };

    for (const task of parsed.tasks) {
      counts[task.category] += 1;
      for (const touchedPath of task.touches_paths) {
        expect(touchedPath).not.toMatch(/^docs\/v2\//);
        expect(touchedPath).not.toBe('AGENTS.md');
        expect(touchedPath).not.toBe('CLAUDE.md');
      }
    }

    expect(counts.relevant_prior_memory).toBe(8);
    expect(counts.greenfield_new).toBe(6);
    expect(counts.stale_or_noisy_history).toBe(6);
  });

  it('verifies every base_sha, reference_sha, parent link, and touched path exists in local Git history', async () => {
    const raw = await fs.readFile(MANIFEST_PATH, 'utf8');
    const parsed = parsePilotManifest(JSON.parse(raw));

    if (isShallowRepo() && process.env['REQUIRE_FULL_GIT_HISTORY'] !== '1') {
      return;
    }

    expect(git(['cat-file', '-t', parsed.frozen_at_baseline_sha])).toBe('commit');

    for (const task of parsed.tasks) {
      expect(git(['cat-file', '-t', task.base_sha])).toBe('commit');
      expect(git(['cat-file', '-t', task.reference_sha])).toBe('commit');

      const directParent = git(['rev-parse', `${task.reference_sha}^`]);
      expect(directParent).toBe(task.base_sha);

      const diffPaths = new Set(
        git(['diff-tree', '--no-commit-id', '--name-only', '-r', task.base_sha, task.reference_sha])
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line.length > 0),
      );

      for (const expectedPath of task.touches_paths) {
        expect(diffPaths.has(expectedPath)).toBe(true);
      }
    }
  });
});
