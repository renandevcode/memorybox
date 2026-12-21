import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { runGit } from '@memorybox/orch-runtime';
import type { Task } from './manifest.js';

export interface Fixture {
  readonly file: string;
  readonly sha256: string;
}
function digest(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

export async function freezeVerifiers(
  source: string,
  output: string,
  task: Task,
): Promise<Fixture[]> {
  const files = task.gates.flatMap((g) => (g.argv[0] === 'test' ? g.argv.slice(1) : []));
  const fixtures: Fixture[] = [];
  for (const file of files) {
    const entry = (await runGit(source, ['ls-tree', task.reference, '--', file])).stdout;
    if (!/^100(?:644|755) blob /.test(entry))
      throw new Error(`Reference verifier missing or not a regular file for ${task.id}`);
    const { stdout } = await runGit(source, ['show', `${task.reference}:${file}`]);
    const sha256 = digest(stdout);
    const dest = path.join(output, 'verifiers', task.id, sha256);
    await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
    await writeFile(dest, stdout, { mode: 0o600 });
    fixtures.push({ file, sha256 });
  }
  return fixtures;
}

export async function verifierBindings(
  output: string,
  taskId: string,
  worktree: string,
  fixtures: readonly Fixture[],
) {
  const bindings = [];
  for (const fixture of fixtures) {
    const target = path.resolve(worktree, fixture.file);
    if (!target.startsWith(worktree + path.sep) || !/^[a-f0-9]{64}$/.test(fixture.sha256))
      throw new Error('Invalid historical verifier binding');
    const source = path.join(output, 'verifiers', taskId, fixture.sha256);
    if (digest(await readFile(source)) !== fixture.sha256)
      throw new Error('Historical verifier contents changed since estimate');
    bindings.push({ source, target });
  }
  return bindings;
}
