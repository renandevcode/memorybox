import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DaemonResponseSchema,
  computeMemoryContentHash,
  generateUlid,
  type ContextBootstrapOutput,
  type DaemonMethod,
  type DaemonResponse,
  type LintRepoOutput,
  type MemoryItem,
  type MemoryProposeOutput,
  type ReceiptGetOutput,
  type ReceiptListOutput,
} from '@memorybox/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FileTokenStore,
  MemoryBoxDaemon,
  deriveRepoId,
  lintRepositoryMemory,
  validateRelatedPath,
} from '../src/index.js';

const tempDirs: string[] = [];
const runningDaemons: MemoryBoxDaemon[] = [];

function runGit(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise<string>((resolve, reject) => {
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
          GIT_AUTHOR_NAME: 'MemoryBox Test',
          GIT_AUTHOR_EMAIL: 'test@memorybox.local',
          GIT_COMMITTER_NAME: 'MemoryBox Test',
          GIT_COMMITTER_EMAIL: 'test@memorybox.local',
        },
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(new Error(`git ${args.join(' ')} failed: ${stderr || error.message}`));
          return;
        }
        resolve(stdout.trim());
      },
    );
  });
}

async function createTempGitRepo(): Promise<{ repoDir: string; initialSha: string }> {
  const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-lint-git-'));
  tempDirs.push(repoDir);

  await runGit(repoDir, ['init', '-b', 'main']);
  await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
  await fs.writeFile(path.join(repoDir, 'README.md'), '# Sample Repo\n', 'utf8');
  await fs.writeFile(path.join(repoDir, 'src/auth.ts'), 'export const AUTH_V = 1;\n', 'utf8');
  await fs.writeFile(path.join(repoDir, 'src/legacy.ts'), 'export const LEGACY = true;\n', 'utf8');
  await fs.writeFile(path.join(repoDir, 'src/rename-me.ts'), 'export const RENAME = 1;\n', 'utf8');
  await runGit(repoDir, ['add', '.']);
  await runGit(repoDir, ['commit', '-m', 'chore: initial commit']);

  const initialSha = (await runGit(repoDir, ['rev-parse', 'HEAD'])).toLowerCase();
  return { repoDir, initialSha };
}

function sendUdsRequest(
  socketPath: string,
  token: string,
  method: DaemonMethod,
  params?: unknown,
): Promise<DaemonResponse> {
  return new Promise<DaemonResponse>((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    const req = { id: randomUUID(), token, method, params };
    let buffer = '';

    socket.once('connect', () => {
      socket.write(`${JSON.stringify(req)}\n`, 'utf8');
    });

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const idx = buffer.indexOf('\n');
      if (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        socket.end();
        const parsed = DaemonResponseSchema.safeParse(JSON.parse(line));
        if (!parsed.success) {
          reject(new Error(`Invalid daemon response: ${parsed.error.message}`));
          return;
        }
        resolve(parsed.data);
      }
    });

    socket.once('error', reject);
  });
}

async function startTestDaemon(): Promise<{
  daemon: MemoryBoxDaemon;
  socketPath: string;
  vaultDir: string;
  claudeToken: string;
  codexToken: string;
  cliToken: string;
}> {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-lint-daemon-'));
  tempDirs.push(baseDir);

  const socketPath = path.join(baseDir, 'daemon.sock');
  const tokensPath = path.join(baseDir, 'tokens.json');
  const vaultDir = path.join(baseDir, 'personal');
  const dbPath = path.join(baseDir, 'index.sqlite');

  const tokenStore = new FileTokenStore(tokensPath);
  const claude = await tokenStore.issueToken({
    user_id: 'usr_dev',
    client_kind: 'claude-code',
    allowed_scopes: ['personal', 'project'],
  });
  const codex = await tokenStore.issueToken({
    user_id: 'usr_dev',
    client_kind: 'codex',
    allowed_scopes: ['personal', 'project'],
  });
  const cli = await tokenStore.issueToken({
    user_id: 'usr_dev',
    client_kind: 'cli',
    allowed_scopes: ['personal', 'project', 'org'],
  });

  if (!claude.ok || !codex.ok || !cli.ok) {
    throw new Error('Failed to issue test tokens');
  }

  const daemon = new MemoryBoxDaemon({
    vaultDir,
    dbPath,
    socketPath,
    tokenStore,
  });

  const started = await daemon.start();
  if (!started.ok) {
    throw started.error;
  }
  runningDaemons.push(daemon);

  return {
    daemon,
    socketPath,
    vaultDir,
    claudeToken: claude.value.rawToken,
    codexToken: codex.value.rawToken,
    cliToken: cli.value.rawToken,
  };
}

function makeMemoryItem(overrides: Partial<MemoryItem>): MemoryItem {
  const title = overrides.title ?? 'Regra técnica de teste';
  const summary = overrides.summary ?? 'Resumo compacto.';
  const bodyMd = overrides.body_md ?? 'Detalhes técnicos da memória.';
  return {
    id: overrides.id ?? generateUlid(),
    tenant_id: overrides.tenant_id !== undefined ? overrides.tenant_id : null,
    project_id: overrides.project_id !== undefined ? overrides.project_id : 'repo_test',
    scope: overrides.scope ?? 'project',
    epistemic_type: overrides.epistemic_type ?? 'gotcha',
    lifecycle: overrides.lifecycle ?? 'active',
    origin: overrides.origin ?? 'human',
    title,
    summary,
    body_md: bodyMd,
    valid_from: overrides.valid_from ?? '2026-12-01T00:00:00Z',
    valid_to: overrides.valid_to !== undefined ? overrides.valid_to : null,
    replaces_id: overrides.replaces_id !== undefined ? overrides.replaces_id : null,
    related_paths: overrides.related_paths ?? [],
    commit_sha: overrides.commit_sha !== undefined ? overrides.commit_sha : null,
    provenance: overrides.provenance ?? {
      author_id: 'usr_dev',
      source_ref: 'cli:test',
    },
    version: overrides.version ?? 1,
    content_hash: computeMemoryContentHash({ title, summary, body_md: bodyMd }),
    updated_at: overrides.updated_at ?? '2026-12-01T00:00:00Z',
  };
}

afterEach(async () => {
  while (runningDaemons.length > 0) {
    const d = runningDaemons.pop();
    if (d !== undefined) {
      await d.stop();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Commit-verified context lint & MemoryReceipt audit (Task 2.4)', () => {
  it('flags modified, deleted, and renamed related_paths without flagging untouched commits, and remains strictly read-only', async () => {
    const { repoDir, initialSha } = await createTempGitRepo();
    const { daemon, socketPath, vaultDir, cliToken } = await startTestDaemon();
    const storage = daemon.getStorage()!;
    const repoId = deriveRepoId(repoDir);

    const authGotcha = makeMemoryItem({
      scope: 'personal',
      project_id: repoId,
      epistemic_type: 'gotcha',
      title: 'Auth token validation gotcha',
      related_paths: ['src/auth.ts'],
      commit_sha: initialSha,
    });
    const deleteDecision = makeMemoryItem({
      scope: 'project',
      project_id: repoId,
      epistemic_type: 'decision',
      title: 'Legacy adapter decision',
      related_paths: ['src/legacy.ts'],
      commit_sha: initialSha,
    });
    const renameGotcha = makeMemoryItem({
      scope: 'project',
      project_id: repoId,
      epistemic_type: 'gotcha',
      title: 'Rename sensitivity gotcha',
      related_paths: ['src/rename-me.ts'],
      commit_sha: initialSha,
    });

    const savedPersonal = await storage.savePersonalItem(authGotcha);
    expect(savedPersonal.ok).toBe(true);
    if (!savedPersonal.ok) throw savedPersonal.error;
    const personalFileAbs = path.join(vaultDir, savedPersonal.value.relativePath);
    const personalContentBefore = await fs.readFile(personalFileAbs, 'utf8');

    expect(storage.upsertIndexedItem(deleteDecision).ok).toBe(true);
    expect(storage.upsertIndexedItem(renameGotcha).ok).toBe(true);

    // Commit 2: modify a file OUTSIDE related_paths (README.md) -> MUST NOT flag any drift.
    await fs.writeFile(path.join(repoDir, 'README.md'), '# Updated README\n', 'utf8');
    await runGit(repoDir, ['add', 'README.md']);
    await runGit(repoDir, ['commit', '-m', 'docs: update readme only']);

    const cleanResp = await sendUdsRequest(socketPath, cliToken, 'lint_repo', {
      repo_path: repoDir,
    });
    expect(cleanResp.ok).toBe(true);
    if (!cleanResp.ok) throw new Error(cleanResp.error.message);
    const cleanReport = cleanResp.result as LintRepoOutput;
    expect(cleanReport.is_git_repo).toBe(true);
    expect(cleanReport.checked_items_count).toBe(3);
    expect(cleanReport.stale_count).toBe(0);
    expect(cleanReport.error_count).toBe(0);
    expect(cleanReport.findings).toEqual([]);

    // Commit 3: modify src/auth.ts, delete src/legacy.ts, and rename src/rename-me.ts -> src/renamed.ts.
    await fs.writeFile(path.join(repoDir, 'src/auth.ts'), 'export const AUTH_V = 2;\n', 'utf8');
    await runGit(repoDir, ['rm', 'src/legacy.ts']);
    await runGit(repoDir, ['mv', 'src/rename-me.ts', 'src/renamed.ts']);
    await runGit(repoDir, ['add', 'src/auth.ts']);
    await runGit(repoDir, ['commit', '-m', 'refactor: update auth, remove legacy, rename file']);

    const staleResp = await sendUdsRequest(socketPath, cliToken, 'lint_repo', {
      repo_path: repoDir,
    });
    expect(staleResp.ok).toBe(true);
    if (!staleResp.ok) throw new Error(staleResp.error.message);
    const staleReport = staleResp.result as LintRepoOutput;

    expect(staleReport.stale_count).toBe(3);
    expect(staleReport.error_count).toBe(3);
    const byItemId = new Map(staleReport.findings.map((f) => [f.item_id, f]));
    expect(byItemId.get(authGotcha.id)?.code).toBe('stale_related_paths');
    expect(byItemId.get(authGotcha.id)?.affected_paths).toEqual(['src/auth.ts']);
    expect(byItemId.get(deleteDecision.id)?.code).toBe('stale_related_paths');
    expect(byItemId.get(deleteDecision.id)?.affected_paths).toEqual(['src/legacy.ts']);
    expect(byItemId.get(renameGotcha.id)?.code).toBe('stale_related_paths');
    expect(byItemId.get(renameGotcha.id)?.affected_paths).toEqual(['src/rename-me.ts']);

    // Read-only invariant: canonical Markdown file on disk MUST NOT be touched by mb lint.
    const personalContentAfter = await fs.readFile(personalFileAbs, 'utf8');
    expect(personalContentAfter).toBe(personalContentBefore);
  });

  it('handles unknown_commit_sha, expired valid_to, path traversal / symlink escapes, inactive lifecycles, and non-Git dirs safely', async () => {
    const { repoDir, initialSha } = await createTempGitRepo();
    const { daemon, socketPath, cliToken } = await startTestDaemon();
    const storage = daemon.getStorage()!;
    const repoId = deriveRepoId(repoDir);

    // Create a symlink inside the repo that points OUTSIDE the repo root.
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-outside-'));
    tempDirs.push(outsideDir);
    const outsideSecretFile = path.join(outsideDir, 'outside.txt');
    await fs.writeFile(outsideSecretFile, 'outside content\n', 'utf8');
    await fs.symlink(outsideSecretFile, path.join(repoDir, 'src/escape-link.txt'));

    // Also modify src/auth.ts so inactive items would trigger if they were not ignored.
    await fs.writeFile(path.join(repoDir, 'src/auth.ts'), 'export const AUTH_V = 99;\n', 'utf8');
    await runGit(repoDir, ['add', 'src/auth.ts']);
    await runGit(repoDir, ['commit', '-m', 'feat: change auth']);

    // 1. Unknown commit SHA (shallow clone / missing commit)
    const unknownCommitItem = makeMemoryItem({
      project_id: repoId,
      epistemic_type: 'decision',
      title: 'Decision referencing missing commit',
      related_paths: ['src/auth.ts'],
      commit_sha: 'deadbeef12345678',
    });

    // 2. Active item with valid_to in the past
    const expiredItem = makeMemoryItem({
      project_id: repoId,
      epistemic_type: 'constraint',
      title: 'Temporary freeze window',
      valid_from: '2025-01-01T00:00:00Z',
      valid_to: '2025-06-01T00:00:00Z',
      related_paths: [],
      commit_sha: null,
    });

    // 3. Traversal, absolute, Git-flag, and symlink-escape related_paths
    const traversalItem = makeMemoryItem({
      project_id: repoId,
      epistemic_type: 'gotcha',
      title: 'Malicious paths item',
      related_paths: [
        '../outside.txt',
        'src/../../etc/passwd',
        '/etc/passwd',
        '--output=/tmp/pwn',
        'src/escape-link.txt',
      ],
      commit_sha: initialSha,
    });

    // 4. Inactive items (proposed, superseded, rejected) -> MUST be ignored completely!
    const proposedItem = makeMemoryItem({
      project_id: repoId,
      lifecycle: 'proposed',
      epistemic_type: 'gotcha',
      valid_from: '2025-01-01T00:00:00Z',
      valid_to: '2025-02-01T00:00:00Z',
      related_paths: ['src/auth.ts'],
      commit_sha: initialSha,
    });
    const supersededItem = makeMemoryItem({
      project_id: repoId,
      lifecycle: 'superseded',
      epistemic_type: 'decision',
      valid_from: '2025-01-01T00:00:00Z',
      valid_to: '2025-02-01T00:00:00Z',
      related_paths: ['src/auth.ts'],
      commit_sha: initialSha,
    });
    const rejectedItem = makeMemoryItem({
      project_id: repoId,
      lifecycle: 'rejected',
      epistemic_type: 'gotcha',
      valid_from: '2025-01-01T00:00:00Z',
      valid_to: '2025-02-01T00:00:00Z',
      related_paths: ['src/auth.ts'],
      commit_sha: initialSha,
    });

    for (const item of [
      unknownCommitItem,
      expiredItem,
      traversalItem,
      proposedItem,
      supersededItem,
      rejectedItem,
    ]) {
      expect(storage.upsertIndexedItem(item).ok).toBe(true);
    }

    const resp = await sendUdsRequest(socketPath, cliToken, 'lint_repo', {
      repo_path: repoDir,
    });
    expect(resp.ok).toBe(true);
    if (!resp.ok) throw new Error(resp.error.message);
    const report = resp.result as LintRepoOutput;

    // Only the 3 active items were evaluated; proposed/superseded/rejected were ignored in SQL WHERE.
    expect(report.checked_items_count).toBe(3);
    expect(report.expired_count).toBe(1);
    expect(report.invalid_path_count).toBe(1);
    expect(report.stale_count).toBe(0);
    expect(report.warning_count).toBe(1);
    expect(report.error_count).toBe(2);

    const findingCodesByItem = new Map(report.findings.map((f) => [f.item_id, f]));
    expect(findingCodesByItem.get(unknownCommitItem.id)?.code).toBe('unknown_commit_sha');
    expect(findingCodesByItem.get(unknownCommitItem.id)?.severity).toBe('warning');
    expect(findingCodesByItem.get(expiredItem.id)?.code).toBe('expired_valid_to');
    expect(findingCodesByItem.get(expiredItem.id)?.severity).toBe('error');
    const traversalFinding = findingCodesByItem.get(traversalItem.id);
    expect(traversalFinding?.code).toBe('invalid_related_path');
    expect(traversalFinding?.invalid_paths).toHaveLength(5);

    expect(findingCodesByItem.has(proposedItem.id)).toBe(false);
    expect(findingCodesByItem.has(supersededItem.id)).toBe(false);
    expect(findingCodesByItem.has(rejectedItem.id)).toBe(false);

    // Direct unit check on validateRelatedPath for NUL byte & valid path
    const nulRes = await validateRelatedPath('src/a\0b.ts', repoDir);
    expect(nulRes.valid).toBe(false);
    const okRes = await validateRelatedPath('./src/auth.ts', repoDir);
    expect(okRes).toEqual({ valid: true, normalizedPath: 'src/auth.ts' });

    // Non-Git directory: clean warning without crash, still checks expired valid_to.
    const nonGitDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-nongit-'));
    tempDirs.push(nonGitDir);
    const nonGitRepoId = deriveRepoId(nonGitDir);
    const nonGitExpired = makeMemoryItem({
      project_id: nonGitRepoId,
      epistemic_type: 'decision',
      valid_from: '2025-01-01T00:00:00Z',
      valid_to: '2025-03-01T00:00:00Z',
    });
    expect(storage.upsertIndexedItem(nonGitExpired).ok).toBe(true);

    const nonGitLint = await lintRepositoryMemory({
      storage,
      repoPath: nonGitDir,
      scopes: ['personal', 'project'],
    });
    expect(nonGitLint.ok).toBe(true);
    if (!nonGitLint.ok) throw nonGitLint.error;
    expect(nonGitLint.value.is_git_repo).toBe(false);
    expect(nonGitLint.value.findings.some((f) => f.code === 'not_a_git_repo')).toBe(true);
    expect(nonGitLint.value.findings.some((f) => f.code === 'expired_valid_to')).toBe(true);

    // Unborn HEAD (git init without commits): clean warning without crash.
    const unbornDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-unborn-'));
    tempDirs.push(unbornDir);
    await runGit(unbornDir, ['init', '-b', 'main']);
    const unbornLint = await lintRepositoryMemory({
      storage,
      repoPath: unbornDir,
      scopes: ['personal', 'project'],
    });
    expect(unbornLint.ok).toBe(true);
    if (!unbornLint.ok) throw unbornLint.error;
    expect(unbornLint.value.is_git_repo).toBe(true);
    expect(unbornLint.value.head_sha).toBeNull();
    expect(unbornLint.value.findings.some((f) => f.code === 'unborn_head')).toBe(true);
  });

  it('auto-captures HEAD commit_sha on memory_propose (preserving explicit commit_sha), persists full MemoryReceipt with handoff_id, and enforces CLI-only UDS boundaries', async () => {
    const { repoDir, initialSha } = await createTempGitRepo();
    const { daemon, socketPath, claudeToken, codexToken, cliToken } = await startTestDaemon();
    const storage = daemon.getStorage()!;

    // 1. Agent calls context_bootstrap -> records MemoryReceipt with repo_id, agent, bootstrap_hash, token_count.
    const boot1Resp = await sendUdsRequest(socketPath, claudeToken, 'context_bootstrap', {
      repo_path: repoDir,
      agent: 'claude-code',
    });
    expect(boot1Resp.ok).toBe(true);
    if (!boot1Resp.ok) throw new Error(boot1Resp.error.message);
    const boot1 = boot1Resp.result as ContextBootstrapOutput;

    // 2. Agent calls memory_propose WITHOUT commit_sha -> auto-captures current HEAD.
    const autoPropResp = await sendUdsRequest(socketPath, claudeToken, 'memory_propose', {
      scope: 'personal',
      epistemic_type: 'gotcha',
      title: 'Auto-captured HEAD gotcha',
      body_md: 'Always validate auth tokens before opening transactions.',
      related_paths: ['src/auth.ts'],
    });
    expect(autoPropResp.ok).toBe(true);
    if (!autoPropResp.ok) throw new Error(autoPropResp.error.message);
    const autoProp = autoPropResp.result as MemoryProposeOutput;

    const autoItem = storage.getById(autoProp.id, { scopes: ['personal'] });
    expect(autoItem.ok).toBe(true);
    if (!autoItem.ok || autoItem.value === null) throw new Error('Expected saved personal item');
    expect(autoItem.value.commit_sha).toBe(initialSha);

    // 3. Agent calls memory_propose WITH explicit commit_sha -> preserves explicit commit_sha.
    const explicitSha = 'abcdef1234567';
    const explicitPropResp = await sendUdsRequest(socketPath, claudeToken, 'memory_propose', {
      scope: 'personal',
      epistemic_type: 'decision',
      title: 'Explicit commit decision',
      body_md: 'Pinned to an earlier commit intentionally.',
      related_paths: ['src/auth.ts'],
      commit_sha: explicitSha,
    });
    expect(explicitPropResp.ok).toBe(true);
    if (!explicitPropResp.ok) throw new Error(explicitPropResp.error.message);
    const explicitProp = explicitPropResp.result as MemoryProposeOutput;

    const explicitItem = storage.getById(explicitProp.id, { scopes: ['personal'] });
    expect(explicitItem.ok).toBe(true);
    if (!explicitItem.ok || explicitItem.value === null) {
      throw new Error('Expected explicit personal item');
    }
    expect(explicitItem.value.commit_sha).toBe(explicitSha);

    // 4. Agent records explicit handoff, then Codex runs context_bootstrap -> receipt captures handoff_id & injected_item_ids.
    const handoffResp = await sendUdsRequest(socketPath, claudeToken, 'memory_handoff', {
      repo_path: repoDir,
      summary: 'Prepared auth gotcha for Codex review',
      next_steps: ['Run mb lint after updating src/auth.ts'],
    });
    expect(handoffResp.ok).toBe(true);

    const boot2Resp = await sendUdsRequest(socketPath, codexToken, 'context_bootstrap', {
      repo_path: repoDir,
      agent: 'codex',
    });
    expect(boot2Resp.ok).toBe(true);
    if (!boot2Resp.ok) throw new Error(boot2Resp.error.message);
    const boot2 = boot2Resp.result as ContextBootstrapOutput;
    expect(boot2.handoff?.id).toBeDefined();
    expect(boot2.delta_items.length).toBeGreaterThanOrEqual(2);

    // 5. Agents MUST be rejected with FORBIDDEN on receipt_list, receipt_get, and lint_repo.
    for (const agentToken of [claudeToken, codexToken]) {
      const rList = await sendUdsRequest(socketPath, agentToken, 'receipt_list', {
        repo_path: repoDir,
      });
      expect(rList.ok).toBe(false);
      if (!rList.ok) expect(rList.error.code).toBe('FORBIDDEN');

      const rGet = await sendUdsRequest(socketPath, agentToken, 'receipt_get', {
        id: boot2.receipt_id,
      });
      expect(rGet.ok).toBe(false);
      if (!rGet.ok) expect(rGet.error.code).toBe('FORBIDDEN');

      const lRepo = await sendUdsRequest(socketPath, agentToken, 'lint_repo', {
        repo_path: repoDir,
      });
      expect(lRepo.ok).toBe(false);
      if (!lRepo.ok) expect(lRepo.error.code).toBe('FORBIDDEN');
    }

    // 6. Authenticated CLI session lists and inspects MemoryReceipts cleanly.
    const cliListResp = await sendUdsRequest(socketPath, cliToken, 'receipt_list', {
      repo_path: repoDir,
      limit: 10,
    });
    expect(cliListResp.ok).toBe(true);
    if (!cliListResp.ok) throw new Error(cliListResp.error.message);
    const cliList = cliListResp.result as ReceiptListOutput;
    expect(cliList.receipts.map((r) => r.id)).toEqual([boot2.receipt_id, boot1.receipt_id]);

    const cliGetResp = await sendUdsRequest(socketPath, cliToken, 'receipt_get', {
      id: boot2.receipt_id,
    });
    expect(cliGetResp.ok).toBe(true);
    if (!cliGetResp.ok) throw new Error(cliGetResp.error.message);
    const cliGet = cliGetResp.result as ReceiptGetOutput;

    expect(cliGet.receipt.id).toBe(boot2.receipt_id);
    expect(cliGet.receipt.agent).toBe('codex');
    expect(cliGet.receipt.repo_id).toBe(deriveRepoId(repoDir));
    expect(cliGet.receipt.token_count).toBe(boot2.token_estimate);
    expect(cliGet.receipt.handoff_id).toBe(boot2.handoff?.id ?? null);
    expect(cliGet.handoff?.id).toBe(boot2.handoff?.id);
    expect(cliGet.injected_items.some((item) => item.id === autoProp.id && item.found)).toBe(true);
    expect(cliGet.injected_items.some((item) => item.id === explicitProp.id && item.found)).toBe(
      true,
    );
  });
});
