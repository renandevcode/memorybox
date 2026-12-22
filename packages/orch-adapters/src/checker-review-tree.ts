import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isAgentInstructionPath } from '@memorybox/orch-core';
import { runGit, type CheckerInvocationContext } from '@memorybox/orch-runtime';

function localPath(root: string, gitPath: string): string {
  if (
    path.isAbsolute(gitPath) ||
    gitPath
      .split('/')
      .some((part) => part === '' || part === '.' || part === '..' || part === '.git')
  ) {
    throw new Error('Unsafe path in Checker review tree');
  }
  return path.join(root, gitPath);
}

async function writeFile(
  root: string,
  gitPath: string,
  contents: string | Buffer,
  mode = 0o600,
): Promise<void> {
  const target = localPath(root, gitPath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, contents, { flag: 'wx', mode });
}

/** Build the Checker checkout without candidate Git metadata or agent configuration. */
export async function populateCheckerReviewTree(
  ctx: CheckerInvocationContext,
  destination: string,
  ignoredNames: readonly string[] = [],
): Promise<void> {
  if (!/^[a-f0-9]{40}$/.test(ctx.baseSha)) throw new Error('Invalid Checker base commit');

  const noLocalConfig = (file: string): boolean =>
    !file.split('/').some((segment) => segment === '.codex' || ignoredNames.includes(segment));
  const worktree = await fs.realpath(ctx.worktreePath);
  const candidate = await runGit(worktree, ['ls-files', '-z', '-c', '-o', '--exclude-standard']);
  const base = await runGit(ctx.plan.repo_path, [
    '--no-replace-objects',
    'ls-tree',
    '-rz',
    ctx.baseSha,
  ]);
  for (const entry of base.stdout.split('\0').filter(Boolean)) {
    const separator = entry.indexOf('\t');
    const file = entry.slice(separator + 1);
    if (!isAgentInstructionPath(file) || !noLocalConfig(file)) continue;
    const [mode, type, oid] = entry.slice(0, separator).split(' ');
    if (type !== 'blob' || !/^100[67][0-7]{2}$/.test(mode ?? '') || oid === undefined) {
      throw new Error('Checker base instructions must be regular Git files');
    }
    const blob = await runGit(ctx.plan.repo_path, [
      '--no-replace-objects',
      'cat-file',
      'blob',
      oid,
    ]);
    await writeFile(destination, file, blob.stdout);
  }

  for (const file of new Set(candidate.stdout.split('\0').filter(Boolean))) {
    if (isAgentInstructionPath(file) || !noLocalConfig(file)) continue;
    const source = localPath(worktree, file);
    const stat = await fs.lstat(source).catch((error: unknown) => {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
        return undefined;
      throw error;
    });
    if (!stat?.isFile()) continue;
    if ((await fs.realpath(source)) !== source) {
      throw new Error('Checker candidate file traverses a symbolic link');
    }
    const handle = await fs.open(
      source,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      if (!(await handle.stat()).isFile())
        throw new Error('Checker candidate must be a regular file');
      await writeFile(destination, file, await handle.readFile(), stat.mode & 0o700);
    } finally {
      await handle.close();
    }
  }
}
