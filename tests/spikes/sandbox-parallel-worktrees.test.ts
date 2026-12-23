import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import {
  buildExecutorSandboxCommand,
  ensureDisposableWorktree,
  runGit,
  probeBwrapAvailability,
  resolveWorktreesRoot,
} from '../../packages/orch-runtime/src/index.js';

const probe = probeBwrapAvailability();
if (process.env['REQUIRE_SANDBOX_TESTS'] === '1' && !probe.available) throw new Error(probe.reason);
const execute = promisify(execFile);

it.skipIf(!probe.available)(
  'isolates two simultaneous writable worktrees mounted below the same root',
  async () => {
    // /tmp is hidden wholesale by bwrap. Use /var/tmp so the worktree parent must
    // actually be masked by the new root-specific mount rather than the default /tmp mask.
    const root = await fs.mkdtemp(path.join('/var/tmp', 'mb-worktree-isolation-'));
    try {
      const home = path.join(root, '.orchestrator');
      const empty = path.join(root, 'empty');
      const worktreesRoot = resolveWorktreesRoot(home);
      const runs = ['run-a', 'run-b'].map((run) => path.join(worktreesRoot, run));
      const project = path.join(root, 'project');
      await fs.mkdir(home);
      await fs.mkdir(project);
      await runGit(project, ['init', '-q']);
      await runGit(project, [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.org',
        'commit',
        '--allow-empty',
        '-qm',
        'base',
      ]);
      const baseSha = (await runGit(project, ['rev-parse', 'HEAD'])).stdout.trim();
      for (const run of runs) {
        await ensureDisposableWorktree({ repoPath: project, worktreePath: run, baseSha });
        await fs.writeFile(path.join(run, 'canary'), path.basename(run));
      }
      const results = await Promise.all(
        runs.map((run, index) => {
          const sibling = runs[1 - index]!;
          const sandbox = buildExecutorSandboxCommand({
            worktreeDir: run,
            emptyRoDir: empty,
            maskDirs: [home],
            command: [
              '/bin/sh',
              '-ec',
              'test "$(ls -1 "$1")" = "$2"; test ! -e "$3"; test ! -r "$3/canary"; test ! -w "$3"; printf "%s" "$2" > own-write; sleep 0.1; cat canary',
              'worktree-isolation',
              worktreesRoot,
              path.basename(run),
              sibling,
            ],
          });
          return execute(sandbox.executable, [...sandbox.argv], {
            cwd: sandbox.cwd,
            env: sandbox.env,
            timeout: 5_000,
          });
        }),
      );
      expect(results.map(({ stdout }) => stdout)).toEqual(['run-a', 'run-b']);
      for (const run of runs)
        expect(await fs.readFile(path.join(run, 'own-write'), 'utf8')).toBe(path.basename(run));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);
