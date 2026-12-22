import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { FakeCheckerAdapter } from '@memorybox/orch-adapters';
import { runGit } from '@memorybox/orch-runtime';
import { runOrchCli } from '../src/cli.js';

it('replays the corpus in detached worktrees and replays the resulting frozen artifact', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-cli-replay-test-'));
  try {
    const repo = path.join(root, 'repo');
    await fs.mkdir(repo);
    await runGit(repo, ['init']);
    await runGit(repo, [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.test',
      'commit',
      '--allow-empty',
      '-m',
      'Frozen review base',
    ]);
    const base = (await runGit(repo, ['rev-parse', 'HEAD'])).stdout.trim();
    const worktreesBefore = (await runGit(repo, ['worktree', 'list', '--porcelain'])).stdout;
    const corpus = fileURLToPath(
      new URL('../../../tests/replay/checker-defects.json', import.meta.url),
    );
    const candidate = path.join(root, 'candidate.json');
    const repeated = path.join(root, 'repeated.json');
    const seen: string[] = [];
    const warnings: string[] = [];
    const checker = new FakeCheckerAdapter({
      provider: 'codex',
      handler: async (ctx) => {
        expect(ctx.baseSha).toBe(base);
        expect(ctx.worktreePath).not.toBe(repo);
        expect(ctx.compiledBriefing).toContain('Versioned Checker defect corpus');
        expect(ctx.task.acceptance[0]?.description).toBeTruthy();
        expect(ctx.changes).toHaveLength(1);
        const file = ctx.changes[0]!.path;
        await fs.access(path.join(ctx.worktreePath, file));
        seen.push(file);
        return {
          inputTokens: 5,
          outputTokens: 2,
          result: {
            verdict: 'APPROVED',
            scope_compliant: true,
            summary: 'Tested',
            evidence: [],
            concerns: [],
          },
        };
      },
    });
    const options = {
      checkerOverride: checker,
      io: { stdout: () => undefined, stderr: (chunk: string) => warnings.push(chunk) },
    };
    expect(
      await runOrchCli(
        [
          'eval',
          'replay',
          '--corpus',
          corpus,
          '--repo',
          repo,
          '--output',
          candidate,
          '--checker',
          'codex',
        ],
        options,
      ),
    ).toBe(0);
    expect(
      await runOrchCli(
        ['eval', 'replay', '--input', candidate, '--output', repeated, '--checker', 'codex'],
        options,
      ),
    ).toBe(0);
    expect(seen).toHaveLength(8);
    expect(seen.slice(0, 4)).toEqual(seen.slice(4));
    const artifact = JSON.parse(await fs.readFile(repeated, 'utf8')) as {
      runs: Array<{ base_commit: string; tokens: number; checker_results: unknown[] }>;
    };
    expect(artifact.runs).toHaveLength(4);
    expect(artifact.runs[0]).toMatchObject({
      base_commit: base,
      tokens: 7,
      checker_results: [{ verdict: 'APPROVED' }],
    });
    expect((await runGit(repo, ['worktree', 'list', '--porcelain'])).stdout).toBe(worktreesBefore);
    expect(warnings).toEqual([]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
