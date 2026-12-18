import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  BOOTSTRAP_MAX_TOKENS,
  ContextBootstrapOutputSchema,
  DaemonResponseSchema,
  MemoryHandoffOutputSchema,
  computeMemoryContentHash,
  generateUlid,
  type DaemonResponse,
  type MemoryItem,
} from '@memorybox/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GitHandoffMetadataProvider,
  LOCAL_CHECKS_REL_PATH,
  LOCAL_HANDOFF_REL_PATH,
  MemoryBoxDaemon,
  PLACEHOLDER_HEAD_SHA,
  deriveRepoId,
  ensureGitInfoExclude,
  estimateJsonTokens,
  writeLocalCheckStatus,
} from '../src/index.js';

const cleanupDirs: string[] = [];
const activeDaemons: MemoryBoxDaemon[] = [];

function execGit(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...args],
      {
        cwd,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          LC_ALL: 'C',
        },
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(new Error(`git ${args.join(' ')} failed: ${stderr || error.message}`));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

async function initTempGitRepo(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  await execGit(dir, ['init', '-b', 'main']);
  await execGit(dir, ['config', 'user.name', 'MemoryBox Test']);
  await execGit(dir, ['config', 'user.email', 'test@memorybox.local']);
  await execGit(dir, ['config', 'commit.gpgsign', 'false']);
  return dir;
}

function sendUdsRequest(
  socketPath: string,
  payload: Record<string, unknown>,
): Promise<DaemonResponse> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buf = Buffer.alloc(0);
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.write(`${JSON.stringify(payload)}\n`, 'utf8');
    });
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf(0x0a);
      if (idx !== -1) {
        const line = buf.subarray(0, idx).toString('utf8');
        socket.destroy();
        try {
          resolve(DaemonResponseSchema.parse(JSON.parse(line) as unknown));
        } catch (error) {
          reject(error);
        }
      }
    });
  });
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const daemon = activeDaemons.pop();
    if (daemon !== undefined) {
      await daemon.stop();
    }
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Deterministic Passive Handoff (Task 1.6)', () => {
  it('handles non-git directory, missing path, unborn HEAD, detached HEAD, PT-BR filenames, .gitignore, and local failing checks cleanly', async () => {
    const extractor = new GitHandoffMetadataProvider();

    // 1. Null / non-existent / non-git directory -> clean fallback without throwing
    const fromNull = await extractor.extract(null);
    expect(fromNull).toEqual({
      branch: 'unknown',
      head_sha: PLACEHOLDER_HEAD_SHA,
      diff_stat: '',
      modified_files: [],
      failing_checks: [],
    });

    const nonGitDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-nongit-'));
    cleanupDirs.push(nonGitDir);
    const fromNonGit = await extractor.extract(nonGitDir);
    expect(fromNonGit.branch).toBe('unknown');
    expect(fromNonGit.head_sha).toBe(PLACEHOLDER_HEAD_SHA);

    const fromMissing = await extractor.extract(path.join(nonGitDir, 'does-not-exist'));
    expect(fromMissing.branch).toBe('unknown');
    expect(fromMissing.head_sha).toBe(PLACEHOLDER_HEAD_SHA);

    // 2. Unborn HEAD (fresh `git init`, no commits yet, staged file)
    const repoDir = await initTempGitRepo('mb-git-ext-');
    await fs.writeFile(path.join(repoDir, '.gitignore'), 'ignored.log\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8');
    await execGit(repoDir, ['add', '.gitignore', 'README.md']);

    const unborn = await extractor.extractDetailed(repoDir);
    expect(unborn.isGitRepo).toBe(true);
    expect(unborn.hasHead).toBe(false);
    expect(unborn.metadata.branch).toBe('main');
    expect(unborn.metadata.head_sha).toBe(PLACEHOLDER_HEAD_SHA);
    expect(unborn.metadata.modified_files).toEqual(['.gitignore', 'README.md']);
    expect(unborn.metadata.diff_stat).toContain('README.md');

    // 3. Initial commit + staged, unstaged, untracked (with PT-BR accents & spaces), and ignored file
    await execGit(repoDir, ['commit', '-m', 'chore: initial commit']);
    const headSha = (await execGit(repoDir, ['rev-parse', 'HEAD'])).trim();

    await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(repoDir, 'README.md'), '# Repo\nUpdated line.\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'src', 'staged.ts'), 'export const x = 1;\n', 'utf8');
    await execGit(repoDir, ['add', 'src/staged.ts']);
    await fs.writeFile(
      path.join(repoDir, 'src', 'decisão técnica.ts'),
      'export const y = 2;\n',
      'utf8',
    );
    await fs.writeFile(path.join(repoDir, 'ignored.log'), 'should be ignored\n', 'utf8');

    const wroteChecks = await writeLocalCheckStatus(
      repoDir,
      ['pnpm test: failed in packages/daemon/tests/passive-handoff.test.ts'],
      headSha,
    );
    expect(wroteChecks.ok).toBe(true);

    const dirty = await extractor.extractDetailed(repoDir);
    expect(dirty.isGitRepo).toBe(true);
    expect(dirty.hasHead).toBe(true);
    expect(dirty.metadata.branch).toBe('main');
    expect(dirty.metadata.head_sha).toBe(headSha);
    expect(dirty.metadata.diff_stat).toContain('README.md');
    expect(dirty.metadata.diff_stat).toContain('src/staged.ts');
    expect(dirty.metadata.modified_files).toEqual([
      'README.md',
      'src/decisão técnica.ts',
      'src/staged.ts',
    ]);
    expect(dirty.metadata.modified_files).not.toContain('ignored.log');
    expect(dirty.metadata.modified_files).not.toContain(LOCAL_CHECKS_REL_PATH);
    expect(dirty.metadata.failing_checks).toEqual([
      'pnpm test: failed in packages/daemon/tests/passive-handoff.test.ts',
    ]);

    // 4. Detached HEAD -> returns detached@<shortSha> and full head_sha
    await execGit(repoDir, ['checkout', '--detach', headSha]);
    const detached = await extractor.extract(repoDir);
    expect(detached.branch).toBe(`detached@${headSha.slice(0, 7)}`);
    expect(detached.head_sha).toBe(headSha);
  });

  it('idempotently registers local handoff files in .git/info/exclude without touching .gitignore', async () => {
    const repoDir = await initTempGitRepo('mb-git-excl-');
    const gitignoreContent = 'node_modules/\ndist/\n';
    await fs.writeFile(path.join(repoDir, '.gitignore'), gitignoreContent, 'utf8');
    await execGit(repoDir, ['add', '.gitignore']);
    await execGit(repoDir, ['commit', '-m', 'chore: add gitignore']);

    const first = await ensureGitInfoExclude(repoDir);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.updated).toBe(true);
    expect(first.value.excludePath).not.toBeNull();

    const excludeContentFirst = await fs.readFile(first.value.excludePath!, 'utf8');
    expect(excludeContentFirst).toContain(LOCAL_HANDOFF_REL_PATH);
    expect(excludeContentFirst).toContain(LOCAL_CHECKS_REL_PATH);

    // Second invocation must be a no-op (idempotent)
    const second = await ensureGitInfoExclude(repoDir);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.updated).toBe(false);
    const excludeContentSecond = await fs.readFile(first.value.excludePath!, 'utf8');
    expect(excludeContentSecond).toBe(excludeContentFirst);

    // .gitignore must remain 100% untouched
    expect(await fs.readFile(path.join(repoDir, '.gitignore'), 'utf8')).toBe(gitignoreContent);
  });

  it('delivers passive HandoffPacket to codex via context_bootstrap (<= 1500 tokens) after claude-code crashes without calling memory_handoff, while keeping HANDOFF.local.md excluded from git status', async () => {
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-passive-e2e-'));
    cleanupDirs.push(workDir);
    const repoDir = await initTempGitRepo('mb-passive-repo-');

    // Seed constitution + initial repo commit on feature branch
    await fs.mkdir(path.join(repoDir, '.memorybox', 'constitution'), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, '.memorybox', 'constitution', '00-core.md'),
      '# Core\nSempre validar com Vitest.\n',
      'utf8',
    );
    await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(repoDir, 'src', 'engine.ts'), 'export const v = 1;\n', 'utf8');
    await execGit(repoDir, ['add', '.']);
    await execGit(repoDir, ['commit', '-m', 'feat: initial repo']);
    await execGit(repoDir, ['checkout', '-b', 'feat/passive-handoff']);
    const headSha = (await execGit(repoDir, ['rev-parse', 'HEAD'])).trim();

    const daemon = new MemoryBoxDaemon({
      vaultDir: path.join(workDir, 'personal'),
      dbPath: path.join(workDir, 'index.sqlite'),
      socketPath: path.join(workDir, 'run', 'd.sock'),
      tokenStorePath: path.join(workDir, 'run', 'tokens.json'),
    });
    activeDaemons.push(daemon);
    expect((await daemon.start()).ok).toBe(true);

    const claudeIssued = await daemon.tokenStore.issueToken({
      client_kind: 'claude-code',
      user_id: 'dev-handoff',
      allowed_scopes: ['personal', 'project'],
    });
    const codexIssued = await daemon.tokenStore.issueToken({
      client_kind: 'codex',
      user_id: 'dev-handoff',
      allowed_scopes: ['personal', 'project'],
    });
    expect(claudeIssued.ok && codexIssued.ok).toBe(true);
    if (!claudeIssued.ok || !codexIssued.ok) return;

    // Seed 25 personal memory items so token budget enforcement is actively exercised
    const storage = daemon.getStorage()!;
    const repoId = deriveRepoId(repoDir);
    const baseMs = Date.now() - 30_000;
    for (let i = 0; i < 25; i++) {
      const ts = new Date(baseMs + i * 100).toISOString();
      const title = `Decisão local ${i} sobre handoff passivo determinístico`;
      const summary =
        `Resumo compacto ${i} para validar limite duro de tokens no bootstrap.`.padEnd(
          180,
          ' detalhe',
        );
      const bodyMd = `Corpo completo da memória ${i}.\n`.repeat(4);
      const item: MemoryItem = {
        id: generateUlid(),
        tenant_id: null,
        project_id: repoId,
        scope: 'personal',
        epistemic_type: 'decision',
        lifecycle: 'active',
        origin: 'human',
        title,
        summary,
        body_md: bodyMd,
        valid_from: ts,
        valid_to: null,
        replaces_id: null,
        related_paths: ['src/engine.ts'],
        commit_sha: headSha,
        provenance: { author_id: 'dev-handoff', source_ref: 'seed', session_id: null },
        version: 1,
        content_hash: computeMemoryContentHash({ title, summary, body_md: bodyMd }),
        updated_at: ts,
      };
      expect((await storage.savePersonalItem(item)).ok).toBe(true);
    }

    // Step 1: Claude Code opens session on a clean repo
    const claudeBootRes = await sendUdsRequest(daemon.socketPath, {
      id: 'claude-boot',
      token: claudeIssued.value.rawToken,
      method: 'context_bootstrap',
      params: { repo_path: repoDir, agent: 'claude-code' },
    });
    expect(claudeBootRes.ok).toBe(true);
    if (!claudeBootRes.ok) return;
    const claudeBoot = ContextBootstrapOutputSchema.parse(claudeBootRes.result);
    // Clean first-ever session should not synthesize noise
    expect(claudeBoot.handoff).toBeUndefined();

    // Step 2: Claude Code edits tracked file, stages a new file, creates untracked file,
    // a test fails, and Claude Code CRASHES without ever calling memory_handoff!
    await fs.writeFile(
      path.join(repoDir, 'src', 'engine.ts'),
      'export const v = 2;\nexport const passive = true;\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(repoDir, 'src', 'parser.ts'),
      'export function parse() {}\n',
      'utf8',
    );
    await execGit(repoDir, ['add', 'src/parser.ts']);
    await fs.writeFile(path.join(repoDir, 'src', 'draft.ts'), '// WIP\n', 'utf8');
    expect(
      (await writeLocalCheckStatus(repoDir, ['vitest: src/parser.test.ts failed (2 assertions)']))
        .ok,
    ).toBe(true);

    // Step 3: Codex opens session in the same repo via context_bootstrap
    const codexBootRes = await sendUdsRequest(daemon.socketPath, {
      id: 'codex-boot',
      token: codexIssued.value.rawToken,
      method: 'context_bootstrap',
      params: { repo_path: repoDir, agent: 'codex' },
    });
    expect(codexBootRes.ok).toBe(true);
    if (!codexBootRes.ok) return;

    const codexBoot = ContextBootstrapOutputSchema.parse(codexBootRes.result);
    expect(codexBoot.token_estimate).toBeLessThanOrEqual(BOOTSTRAP_MAX_TOKENS);
    expect(estimateJsonTokens(codexBoot)).toBeLessThanOrEqual(BOOTSTRAP_MAX_TOKENS);
    expect(codexBoot.constitution_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(codexBoot.handoff).toBeDefined();
    expect(codexBoot.handoff?.agent_from).toBe('claude-code');
    expect(codexBoot.handoff?.branch).toBe('feat/passive-handoff');
    expect(codexBoot.handoff?.head_sha).toBe(headSha);
    expect(codexBoot.handoff?.modified_files).toEqual([
      'src/draft.ts',
      'src/engine.ts',
      'src/parser.ts',
    ]);
    expect(codexBoot.handoff?.failing_checks).toEqual([
      'vitest: src/parser.test.ts failed (2 assertions)',
    ]);
    expect(codexBoot.handoff?.summary).toContain('feat/passive-handoff');

    // Step 4: Verify SQLite persisted HandoffPacket with matching checksum + .memorybox/HANDOFF.local.md exists
    const latestPacket = storage.getLatestHandoffPacket(repoId);
    expect(latestPacket.ok).toBe(true);
    if (!latestPacket.ok || latestPacket.value === null) {
      throw new Error('Expected persisted HandoffPacket');
    }
    expect(latestPacket.value.id).toBe(codexBoot.handoff?.id);
    expect(latestPacket.value.checksum).toMatch(/^sha256:[0-9a-f]{64}$/);

    const handoffFileContent = await fs.readFile(
      path.join(repoDir, LOCAL_HANDOFF_REL_PATH),
      'utf8',
    );
    expect(handoffFileContent).toContain(`id: ${latestPacket.value.id}`);
    expect(handoffFileContent).toContain(`checksum: ${latestPacket.value.checksum}`);
    expect(handoffFileContent).toContain('agent_from: claude-code');
    expect(handoffFileContent).toContain('src/engine.ts');
    expect(handoffFileContent).toContain('vitest: src/parser.test.ts failed (2 assertions)');

    // Step 5: Confirm via `git status --porcelain` that HANDOFF.local.md & last-checks.local.json are ignored
    const porcelain = await execGit(repoDir, ['status', '--porcelain']);
    expect(porcelain).not.toContain('HANDOFF.local.md');
    expect(porcelain).not.toContain('last-checks.local.json');
    expect(porcelain).toContain('src/engine.ts');
    expect(porcelain).toContain('src/parser.ts');
    expect(porcelain).toContain('src/draft.ts');
  });

  it('syncs explicit memory_handoff to HANDOFF.local.md, preserves curated notes across subsequent Git drift, and blocks non-CLI cli_handoff calls', async () => {
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-drift-'));
    cleanupDirs.push(workDir);
    const repoDir = await initTempGitRepo('mb-drift-repo-');
    await fs.writeFile(path.join(repoDir, 'index.ts'), 'export const a = 1;\n', 'utf8');
    await execGit(repoDir, ['add', 'index.ts']);
    await execGit(repoDir, ['commit', '-m', 'chore: init']);

    const daemon = new MemoryBoxDaemon({
      vaultDir: path.join(workDir, 'personal'),
      dbPath: path.join(workDir, 'index.sqlite'),
      socketPath: path.join(workDir, 'run', 'd.sock'),
      tokenStorePath: path.join(workDir, 'run', 'tokens.json'),
    });
    activeDaemons.push(daemon);
    expect((await daemon.start()).ok).toBe(true);

    const claudeIssued = await daemon.tokenStore.issueToken({
      client_kind: 'claude-code',
      user_id: 'dev-drift',
      allowed_scopes: ['personal', 'project'],
    });
    const codexIssued = await daemon.tokenStore.issueToken({
      client_kind: 'codex',
      user_id: 'dev-drift',
      allowed_scopes: ['personal', 'project'],
    });
    expect(claudeIssued.ok && codexIssued.ok).toBe(true);
    if (!claudeIssued.ok || !codexIssued.ok) return;

    // Non-CLI session calling internal `cli_handoff` must be rejected with FORBIDDEN
    const forbiddenRes = await sendUdsRequest(daemon.socketPath, {
      id: 'forb-cli',
      token: claudeIssued.value.rawToken,
      method: 'cli_handoff',
      params: { repo_path: repoDir, mode: 'capture' },
    });
    expect(forbiddenRes.ok).toBe(false);
    if (!forbiddenRes.ok) {
      expect(forbiddenRes.error.code).toBe('FORBIDDEN');
    }

    // Explicit memory_handoff by claude-code writes SQLite + HANDOFF.local.md
    const explicitRes = await sendUdsRequest(daemon.socketPath, {
      id: 'exp-1',
      token: claudeIssued.value.rawToken,
      method: 'memory_handoff',
      params: {
        repo_path: repoDir,
        summary: 'Implementei a base do parser; falta validar edge case de rename.',
        next_steps: ['Adicionar teste de rename no Git'],
        open_questions: ['Confirmar limite de diff_stat'],
        blockers: ['Nenhum'],
      },
    });
    expect(explicitRes.ok).toBe(true);
    if (!explicitRes.ok) return;
    const explicit = MemoryHandoffOutputSchema.parse(explicitRes.result);

    const handoffFileAfterExplicit = await fs.readFile(
      path.join(repoDir, LOCAL_HANDOFF_REL_PATH),
      'utf8',
    );
    expect(handoffFileAfterExplicit).toContain('mode: explicit');
    expect(handoffFileAfterExplicit).toContain(`checksum: ${explicit.checksum}`);

    // Subsequent Git drift (editing index.ts without calling memory_handoff again)
    await fs.writeFile(path.join(repoDir, 'index.ts'), 'export const a = 2;\n', 'utf8');

    const codexBootRes = await sendUdsRequest(daemon.socketPath, {
      id: 'boot-drift',
      token: codexIssued.value.rawToken,
      method: 'context_bootstrap',
      params: { repo_path: repoDir, agent: 'codex' },
    });
    expect(codexBootRes.ok).toBe(true);
    if (!codexBootRes.ok) return;
    const codexBoot = ContextBootstrapOutputSchema.parse(codexBootRes.result);

    // Must refresh modified_files while preserving curated notes from explicit handoff!
    expect(codexBoot.handoff?.id).not.toBe(explicit.id);
    expect(codexBoot.handoff?.modified_files).toEqual(['index.ts']);
    expect(codexBoot.handoff?.summary).toBe(
      'Implementei a base do parser; falta validar edge case de rename.',
    );
    expect(codexBoot.handoff?.next_steps).toEqual(['Adicionar teste de rename no Git']);
    expect(codexBoot.handoff?.open_questions).toEqual(['Confirmar limite de diff_stat']);
    expect(codexBoot.handoff?.blockers).toEqual(['Nenhum']);

    const porcelain = await execGit(repoDir, ['status', '--porcelain']);
    expect(porcelain).not.toContain('HANDOFF.local.md');
  });
});
