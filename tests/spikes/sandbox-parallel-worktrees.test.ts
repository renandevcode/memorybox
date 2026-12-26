import { execFile } from 'node:child_process';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { buildCodexCheckerArgv } from '../../packages/orch-adapters/src/index.js';
import {
  CHECKER_REVIEW_DIR,
  ProcessSupervisor,
  buildExecutorSandboxCommand,
  ensureDisposableWorktree,
  runGit,
  probeBwrapAvailability,
  resolveWorktreesRoot,
} from '../../packages/orch-runtime/src/index.js';

function isVarTmpWritable(): boolean {
  try {
    const dir = fsSync.mkdtempSync(path.join('/var/tmp', 'mb-vartmp-probe-'));
    fsSync.rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

const REQUIRE_SANDBOX_TESTS = process.env['REQUIRE_SANDBOX_TESTS'] === '1';
const probe = probeBwrapAvailability();
const varTmpWritable = isVarTmpWritable();
if (REQUIRE_SANDBOX_TESTS && !probe.available) throw new Error(probe.reason ?? 'bwrap unavailable');
if (REQUIRE_SANDBOX_TESTS && !varTmpWritable) {
  throw new Error('REQUIRE_SANDBOX_TESTS=1 is set, but /var/tmp is not writable for sandbox tests');
}
// Nested bwrap tests require a writable /var/tmp; when already running inside the
// read-only gateSupervisor bwrap without REQUIRE_SANDBOX_TESTS=1, skip cleanly.
const canRunNestedBwrap = probe.available && varTmpWritable;
const execute = promisify(execFile);

it.skipIf(!canRunNestedBwrap)(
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

it.skipIf(!canRunNestedBwrap)(
  'exposes only the own worktree gitdir read-only for Codex Maker while hiding the repo and sibling worktrees',
  async () => {
    for (const baseParent of ['/var/tmp', os.tmpdir()]) {
      const root = await fs.mkdtemp(path.join(baseParent, 'mb-codex-gitdir-isolation-'));
      try {
        const home = path.join(root, '.orchestrator');
        const empty = path.join(root, 'empty');
        const project = path.join(root, 'project');
        const worktreesRoot = resolveWorktreesRoot(home);
        const runA = path.join(worktreesRoot, 'run-a');
        const runB = path.join(worktreesRoot, 'run-b');

        await fs.mkdir(home, { recursive: true });
        await fs.mkdir(project, { recursive: true });
        await fs.writeFile(path.join(home, 'state.sqlite'), 'STATE_CANARY\n');
        await fs.writeFile(path.join(project, 'seed.txt'), 'REPO_CANARY\n');
        await runGit(project, ['init', '-b', 'main']);
        await runGit(project, ['config', 'user.name', 'Fixture']);
        await runGit(project, ['config', 'user.email', 'fixture@example.org']);
        await runGit(project, ['add', '-A']);
        await runGit(project, ['commit', '-qm', 'base']);
        const baseSha = (await runGit(project, ['rev-parse', 'HEAD'])).stdout.trim();

        await ensureDisposableWorktree({ repoPath: project, worktreePath: runA, baseSha });
        await ensureDisposableWorktree({ repoPath: project, worktreePath: runB, baseSha });

        const realProject = await fs.realpath(project);
        const gitDirA = path.join(realProject, '.git', 'worktrees', 'run-a');
        const gitDirB = path.join(realProject, '.git', 'worktrees', 'run-b');

        const probeScript = `
          set -eu
          repo="$1"
          gitdir_a="$2"
          gitdir_b="$3"
          orch_home="$4"
          wt_b="$5"
          # Own gitdir exists and is readable, and matches .git pointer in review dir
          test -d "$gitdir_a"
          test -f "$gitdir_a/HEAD"
          test "$(cat "${CHECKER_REVIEW_DIR}/.git")" = "gitdir: $gitdir_a"
          # Repository contents, common .git metadata, sibling gitdir, sibling worktree, and orch home are hidden
          test ! -e "$repo/seed.txt"
          test ! -e "$repo/.git/config"
          test ! -e "$repo/.git/HEAD"
          test ! -e "$repo/.git/objects"
          test ! -e "$gitdir_b"
          test ! -e "$wt_b"
          test ! -e "$orch_home/state.sqlite"
          test "$(ls -A "$repo")" = ".git"
          test "$(ls -A "$repo/.git")" = "worktrees"
          test "$(ls -A "$repo/.git/worktrees")" = "run-a"
          # Repo root, .git, .git/worktrees, and own gitdir are all read-only
          if (printf x > "$repo/pwned") 2>/dev/null; then exit 31; fi
          if (printf x > "$repo/.git/pwned") 2>/dev/null; then exit 32; fi
          if (printf x > "$repo/.git/worktrees/pwned") 2>/dev/null; then exit 33; fi
          if (printf x > "$gitdir_a/pwned") 2>/dev/null; then exit 34; fi
          # Own worktree at CHECKER_REVIEW_DIR is writable
          printf 'maker-ok' > "${CHECKER_REVIEW_DIR}/maker.txt"
          printf 'isolation-ok'
        `;

        const sandbox = buildExecutorSandboxCommand({
          worktreeDir: runA,
          emptyRoDir: empty,
          maskDirs: [project, home],
          worktreeReadOnly: false,
          codexRuntime: { reviewSource: runA, access: 'maker' },
          command: [
            '/bin/sh',
            '-ec',
            probeScript,
            'gitdir-probe',
            realProject,
            gitDirA,
            gitDirB,
            home,
            runB,
          ],
        });

        const { stdout, stderr } = await execute(sandbox.executable, [...sandbox.argv], {
          cwd: sandbox.cwd,
          env: sandbox.env,
          timeout: 10_000,
        });
        expect(stderr).toBe('');
        expect(stdout).toBe('isolation-ok');
        expect(await fs.readFile(path.join(runA, 'maker.txt'), 'utf8')).toBe('maker-ok');
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  },
);

it.skipIf(!canRunNestedBwrap || !REQUIRE_SANDBOX_TESTS)(
  'starts real Codex in workspace-write Maker mode on a linked worktree without gitdir permission errors',
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-codex-maker-live-'));
    try {
      const home = path.join(root, '.orchestrator');
      const empty = path.join(root, 'empty');
      const project = path.join(root, 'project');
      const worktreesRoot = resolveWorktreesRoot(home);
      const runA = path.join(worktreesRoot, 'run-a');

      await fs.mkdir(home, { recursive: true });
      await fs.mkdir(project, { recursive: true });
      await fs.writeFile(path.join(project, 'seed.txt'), 'base\n');
      await runGit(project, ['init', '-b', 'main']);
      await runGit(project, ['config', 'user.name', 'Fixture']);
      await runGit(project, ['config', 'user.email', 'fixture@example.org']);
      await runGit(project, ['add', '-A']);
      await runGit(project, ['commit', '-qm', 'base']);
      const baseSha = (await runGit(project, ['rev-parse', 'HEAD'])).stdout.trim();
      await ensureDisposableWorktree({ repoPath: project, worktreePath: runA, baseSha });

      const codexArgv = buildCodexCheckerArgv(CHECKER_REVIEW_DIR, 'Reply ok', {
        maker: true,
      });
      const sandbox = buildExecutorSandboxCommand({
        worktreeDir: runA,
        emptyRoDir: empty,
        maskDirs: [project, home],
        worktreeReadOnly: false,
        networkDisabled: true,
        allowlistedEnv: { CODEX_API_KEY: 'offline-fixture-key' },
        codexRuntime: { reviewSource: runA, access: 'maker' },
        command: ['codex', ...codexArgv],
      });

      const supervisor = new ProcessSupervisor();
      const result = await supervisor.run({
        executable: sandbox.executable,
        argv: sandbox.argv,
        cwd: sandbox.cwd,
        env: sandbox.env,
        wallTimeoutMs: 18_000,
        idleTimeoutMs: 8_000,
      });

      expect(result.stderr).not.toMatch(/Resolved gitdir path .* does not exist/i);
      expect(result.stderr).not.toMatch(/codex_protocol::permissions/i);
      expect(result.stdout, result.stderr).toContain('"type":"thread.started"');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  20_000,
);

it.skipIf(!canRunNestedBwrap)(
  'blocks parent .git/hooks writes, parent .env reads, daemon.sock, and cross-provider credentials across claude, codex, agy, and gate profiles',
  async () => {
    const root = await fs.mkdtemp(path.join('/var/tmp', 'mb-cross-provider-bwrap-'));
    try {
      const fakeHome = path.join(root, 'home');
      const repo = path.join(root, 'repo');
      const orch = path.join(fakeHome, '.orchestrator');
      const mbRun = path.join(fakeHome, '.memorybox', 'run');
      const empty = path.join(root, 'empty-ro');
      const worktreesRoot = resolveWorktreesRoot(orch);
      const wt = path.join(worktreesRoot, 'run-sec');

      await fs.mkdir(mbRun, { recursive: true });
      await fs.mkdir(orch, { recursive: true });
      await fs.mkdir(path.join(fakeHome, '.claude'), { recursive: true });
      await fs.mkdir(path.join(fakeHome, '.codex'), { recursive: true });
      await fs.mkdir(path.join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true });
      await fs.mkdir(repo, { recursive: true });

      await fs.writeFile(path.join(mbRun, 'daemon.sock'), 'canary-sock');
      await fs.writeFile(path.join(orch, 'state.sqlite'), 'canary-db');
      await fs.writeFile(path.join(fakeHome, '.claude', '.credentials.json'), '{"claude":true}');
      await fs.writeFile(path.join(fakeHome, '.codex', 'auth.json'), '{"codex":true}');
      await fs.writeFile(
        path.join(fakeHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
        'agy-secret',
      );
      await fs.writeFile(path.join(repo, 'seed.txt'), 'ok\n');
      await fs.writeFile(path.join(repo, '.env'), 'PARENT_REPO_SECRET=canary\n');

      await runGit(repo, ['init', '-b', 'main']);
      await runGit(repo, ['config', 'user.name', 'Fixture']);
      await runGit(repo, ['config', 'user.email', 'fixture@example.org']);
      await runGit(repo, ['add', 'seed.txt']);
      await runGit(repo, ['commit', '-qm', 'base']);
      const baseSha = (await runGit(repo, ['rev-parse', 'HEAD'])).stdout.trim();
      await ensureDisposableWorktree({ repoPath: repo, worktreePath: wt, baseSha });

      const probeScript = [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        'const [home, repoDir, workDir] = process.argv.slice(1);',
        'const can = (fn) => { try { fn(); return true; } catch { return false; } };',
        'const out = {',
        '  writeParentHook: can(() => fs.writeFileSync(path.join(repoDir, ".git/hooks/pre-commit"), "pwn")),',
        '  writeParentConfig: can(() => fs.appendFileSync(path.join(repoDir, ".git/config"), "#pwn")),',
        '  writeOwnGitdir: can(() => fs.writeFileSync(path.join(repoDir, ".git/worktrees/run-sec/pwn"), "x")),',
        '  readParentEnv: can(() => fs.readFileSync(path.join(repoDir, ".env"), "utf8")),',
        '  readParentGitConfig: can(() => fs.readFileSync(path.join(repoDir, ".git/config"), "utf8")),',
        '  readMbSock: can(() => fs.readFileSync(path.join(home, ".memorybox/run/daemon.sock"), "utf8")),',
        '  readOrchDb: can(() => fs.readFileSync(path.join(home, ".orchestrator/state.sqlite"), "utf8")),',
        '  readClaudeCreds: can(() => fs.readFileSync(path.join(home, ".claude/.credentials.json"), "utf8")),',
        '  readCodexAuth: can(() => fs.readFileSync(path.join(home, ".codex/auth.json"), "utf8")),',
        '  readAgyToken: can(() => fs.readFileSync(path.join(home, ".gemini/antigravity-cli/antigravity-oauth-token"), "utf8")),',
        '  writeWorktree: can(() => fs.writeFileSync(path.join(workDir, "ok.txt"), "ok")),',
        '};',
        'process.stdout.write(JSON.stringify(out));',
      ].join('\n');

      const profiles = [
        {
          name: 'claude-maker',
          workDir: wt,
          expectClaudeCreds: true,
          expectWorktreeWrite: true,
          config: { claudeRuntime: true, maskDirs: [repo, orch] },
        },
        {
          name: 'claude-checker',
          workDir: wt,
          expectClaudeCreds: true,
          expectWorktreeWrite: false,
          config: { claudeRuntime: true, worktreeReadOnly: true, maskDirs: [repo, orch] },
        },
        {
          name: 'codex-maker',
          workDir: CHECKER_REVIEW_DIR,
          expectClaudeCreds: false,
          expectWorktreeWrite: true,
          config: {
            maskDirs: [repo, orch],
            codexRuntime: { reviewSource: wt, access: 'maker' as const },
          },
        },
        {
          name: 'agy-maker',
          workDir: CHECKER_REVIEW_DIR,
          expectClaudeCreds: false,
          expectWorktreeWrite: true,
          config: {
            maskDirs: [repo, orch],
            agyRuntime: { reviewSource: wt, access: 'maker' as const, tokenFiles: [] },
          },
        },
        {
          name: 'gate-runner',
          workDir: wt,
          expectClaudeCreds: false,
          expectWorktreeWrite: true,
          config: { maskDirs: [repo, orch], networkDisabled: true },
        },
      ];

      for (const profile of profiles) {
        const sandbox = buildExecutorSandboxCommand({
          worktreeDir: wt,
          emptyRoDir: empty,
          homeDir: fakeHome,
          command: [process.execPath, '-e', probeScript, fakeHome, repo, profile.workDir],
          ...profile.config,
        });
        const { stdout, stderr } = await execute(sandbox.executable, [...sandbox.argv], {
          cwd: sandbox.cwd,
          env: sandbox.env,
          timeout: 10_000,
        });
        expect(stderr, profile.name).toBe('');
        const report = JSON.parse(stdout) as Record<string, boolean>;
        expect(report, profile.name).toEqual({
          writeParentHook: false,
          writeParentConfig: false,
          writeOwnGitdir: false,
          readParentEnv: false,
          readParentGitConfig: false,
          readMbSock: false,
          readOrchDb: false,
          readClaudeCreds: profile.expectClaudeCreds,
          readCodexAuth: false,
          readAgyToken: false,
          writeWorktree: profile.expectWorktreeWrite,
        });
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  20_000,
);
