import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  SKILL_LOCK_FILENAME,
  SkillAgentSchema,
  SkillLockSchema,
  SkillResolveResponseSchema,
  type PlanSpec,
  type SkillAgent,
  type SkillLock,
  type SkillResolveResponse,
} from '@memorybox/contracts';
import { redactText } from '@memorybox/redaction';
import type { ContextCompilerPort } from './context-client.js';
import { runGit } from './git-worktree.js';

export const EXECUTOR_SKILL_DIR = '/tmp/memorybox-skill-guidance';

export interface PreparedSkillGuidance {
  readonly directory: string;
  readonly digests: readonly string[];
  readonly validationGuidance?: string;
}

export async function prepareSkillGuidance(input: {
  readonly plan: PlanSpec;
  readonly adapter: string;
  readonly contextClient?: ContextCompilerPort;
  readonly directory: string;
}): Promise<PreparedSkillGuidance | undefined> {
  const { plan, contextClient } = input;
  const result = await runGit(plan.repo_path, [
    '--no-replace-objects',
    'ls-tree',
    '--full-tree',
    plan.base_sha,
    '--',
    SKILL_LOCK_FILENAME,
  ]);
  if (result.stdout.length === 0) return undefined;
  const entry = /^100644 blob ([0-9a-f]+)\t/.exec(result.stdout);
  if (entry?.[1] === undefined)
    throw new Error('Project Skill Pack lockfile must be a regular Git blob');
  const blob = entry[1];
  const size = await runGit(plan.repo_path, ['--no-replace-objects', 'cat-file', '-s', blob]);
  if (Number(size.stdout) > 64 * 1024)
    throw new Error('Project Skill Pack lockfile exceeds 64 KiB');
  const contents = await runGit(plan.repo_path, ['--no-replace-objects', 'cat-file', 'blob', blob]);
  const lock = SkillLockSchema.parse(JSON.parse(contents.stdout));
  if (lock.packs.length === 0) return undefined;
  if (contextClient?.resolveSkills === undefined) {
    throw new Error('Pinned Skill Packs require a connected Memory Box daemon');
  }
  const agent = SkillAgentSchema.parse(input.adapter);
  const resolved = await contextClient.resolveSkills(lock, agent);
  return stageSkillGuidance(input.directory, lock, resolved);
}

export async function stageSkillGuidance(
  directory: string,
  lock: SkillLock,
  resolved: SkillResolveResponse,
): Promise<PreparedSkillGuidance | undefined> {
  const { skills } = SkillResolveResponseSchema.parse(resolved);
  if (skills.length === 0) return undefined;
  const pins = new Map(lock.packs.map((pack) => [pack.scope + '/' + pack.pack_id, pack]));
  const digests = new Set<string>();
  for (const skill of skills) {
    const { pack, text } = skill;
    const pin = pins.get(pack.scope + '/' + pack.pack_id);
    if (
      pin?.digest !== pack.digest ||
      pin.version !== pack.version ||
      redactText(text).redacted !== text
    ) {
      throw new Error('Memory Box returned unexpected Skill Pack guidance');
    }
    digests.add(pack.digest);
  }
  await fs.mkdir(path.dirname(directory), { mode: 0o700, recursive: true });
  await fs.mkdir(directory, { mode: 0o700 });
  try {
    for (const skill of skills) {
      await fs.writeFile(path.join(directory, skill.id + '.md'), skill.text, {
        mode: 0o400,
        flag: 'wx',
      });
    }
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    directory,
    digests: [...digests].sort(),
    validationGuidance: skills.find(({ id }) => id === 'validation-testing')?.text,
  };
}

export async function releaseSkillGuidance(
  guidance: PreparedSkillGuidance | undefined,
): Promise<void> {
  if (guidance !== undefined) {
    await fs.rm(guidance.directory, { recursive: true, force: true });
  }
}

export type ResolveSkillsPort = (
  lock: SkillLock,
  agent: SkillAgent,
) => Promise<SkillResolveResponse>;
