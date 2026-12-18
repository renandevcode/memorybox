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
  type ReceiptGetOutput,
  type ReceiptListOutput,
} from '@memorybox/core';
import { FileTokenStore, MemoryBoxDaemon, deriveRepoId } from '@memorybox/daemon';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, runCli, type CliIo } from '../src/index.js';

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
          GIT_AUTHOR_NAME: 'MemoryBox CLI Test',
          GIT_AUTHOR_EMAIL: 'cli-test@memorybox.local',
          GIT_COMMITTER_NAME: 'MemoryBox CLI Test',
          GIT_COMMITTER_EMAIL: 'cli-test@memorybox.local',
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

function createBufferIo(
  cwd: string,
  env: Record<string, string | undefined> = {},
): {
  io: CliIo;
  getStdout: () => string;
  getStderr: () => string;
} {
  let out = '';
  let errOut = '';
  return {
    io: {
      cwd,
      env: { ...process.env, ...env },
      stdout: (text: string) => {
        out += text;
      },
      stderr: (text: string) => {
        errOut += text;
      },
    },
    getStdout: () => out,
    getStderr: () => errOut,
  };
}

function makeItem(overrides: Partial<MemoryItem>): MemoryItem {
  const title = overrides.title ?? 'CLI lint test gotcha';
  const summary = overrides.summary ?? 'Resumo curto CLI.';
  const bodyMd = overrides.body_md ?? 'Corpo detalhado CLI.';
  return {
    id: overrides.id ?? generateUlid(),
    tenant_id: null,
    project_id: overrides.project_id ?? 'repo_cli',
    scope: overrides.scope ?? 'project',
    epistemic_type: overrides.epistemic_type ?? 'gotcha',
    lifecycle: overrides.lifecycle ?? 'active',
    origin: overrides.origin ?? 'human',
    title,
    summary,
    body_md: bodyMd,
    valid_from: overrides.valid_from ?? '2026-12-01T00:00:00Z',
    valid_to: overrides.valid_to !== undefined ? overrides.valid_to : null,
    replaces_id: null,
    related_paths: overrides.related_paths ?? [],
    commit_sha: overrides.commit_sha !== undefined ? overrides.commit_sha : null,
    provenance: { author_id: 'usr_cli', source_ref: 'cli:test' },
    version: 1,
    content_hash: computeMemoryContentHash({ title, summary, body_md: bodyMd }),
    updated_at: '2026-12-01T00:00:00Z',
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

describe('CLI mb lint and mb receipts (daemon-uds & offline modes)', () => {
  it('runs mb lint and mb receipts via UDS when Daemon is active and supports offline mode when stopped', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-cli-repo-'));
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-cli-home-'));
    tempDirs.push(repoDir, baseDir);

    await runGit(repoDir, ['init', '-b', 'main']);
    await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(repoDir, 'src/core.ts'), 'export const V = 1;\n', 'utf8');
    await runGit(repoDir, ['add', '.']);
    await runGit(repoDir, ['commit', '-m', 'chore: init']);
    const sha1 = (await runGit(repoDir, ['rev-parse', 'HEAD'])).toLowerCase();

    const runDir = path.join(baseDir, 'run');
    await fs.mkdir(runDir, { recursive: true, mode: 0o700 });
    const socketPath = path.join(runDir, 'daemon.sock');
    const tokensPath = path.join(baseDir, 'tokens.json');
    const vaultDir = path.join(baseDir, 'personal');
    const dbPath = path.join(baseDir, 'index.sqlite');

    const tokenStore = new FileTokenStore(tokensPath);
    const claude = await tokenStore.issueToken({
      user_id: 'usr_dev',
      client_kind: 'claude-code',
      allowed_scopes: ['personal', 'project'],
    });
    const cli = await tokenStore.issueToken({
      user_id: 'usr_dev',
      client_kind: 'cli',
      allowed_scopes: ['personal', 'project', 'org'],
    });
    if (!claude.ok || !cli.ok) {
      throw new Error('Failed to issue tokens');
    }

    const cliTokenFile = path.join(runDir, 'cli.token');
    await fs.writeFile(cliTokenFile, `${cli.value.rawToken}\n`, { encoding: 'utf8', mode: 0o600 });

    const daemon = new MemoryBoxDaemon({
      vaultDir,
      dbPath,
      socketPath,
      tokenStore,
    });
    const started = await daemon.start();
    if (!started.ok) throw started.error;
    runningDaemons.push(daemon);

    const storage = daemon.getStorage()!;
    const repoId = deriveRepoId(repoDir);

    // Seed an active gotcha anchored at sha1 + a warning-only unknown commit decision.
    const gotcha = makeItem({
      scope: 'personal',
      project_id: repoId,
      epistemic_type: 'gotcha',
      title: 'Core invariant gotcha',
      related_paths: ['src/core.ts'],
      commit_sha: sha1,
    });
    const saved = await storage.savePersonalItem(gotcha);
    expect(saved.ok).toBe(true);

    const unknownWarn = makeItem({
      scope: 'project',
      project_id: repoId,
      epistemic_type: 'decision',
      title: 'Shallow clone commit reference',
      related_paths: ['src/core.ts'],
      commit_sha: 'feedface1234',
    });
    expect(storage.upsertIndexedItem(unknownWarn).ok).toBe(true);

    // Run a context_bootstrap via Claude Code so a real MemoryReceipt is persisted.
    const bootResp = await sendUdsRequest(socketPath, claude.value.rawToken, 'context_bootstrap', {
      repo_path: repoDir,
      agent: 'claude-code',
    });
    expect(bootResp.ok).toBe(true);
    if (!bootResp.ok) throw new Error(bootResp.error.message);
    const bootOut = bootResp.result as ContextBootstrapOutput;

    // 1. mb lint with only unknown_commit_sha warning -> exit 0 normally, exit 1 under --strict.
    const lintWarnIo = createBufferIo(repoDir);
    const lintWarnCode = await runCli(['lint', '--base-dir', baseDir, '--json'], lintWarnIo.io);
    expect(lintWarnCode).toBe(EXIT_OK);
    const warnJson = JSON.parse(lintWarnIo.getStdout()) as {
      ok: boolean;
      mode: string;
      report: LintRepoOutput;
    };
    expect(warnJson.ok).toBe(true);
    expect(warnJson.mode).toBe('daemon-uds');
    expect(warnJson.report.warning_count).toBe(1);
    expect(warnJson.report.error_count).toBe(0);

    const lintStrictIo = createBufferIo(repoDir);
    const lintStrictCode = await runCli(
      ['lint', '--base-dir', baseDir, '--strict'],
      lintStrictIo.io,
    );
    expect(lintStrictCode).toBe(EXIT_FAILURE);
    expect(lintStrictIo.getStdout()).toContain('[WARN:UNKNOWN_COMMIT]');

    // 2. Commit a change to src/core.ts -> mb lint fails with exit 1 and reports src/core.ts.
    await fs.writeFile(path.join(repoDir, 'src/core.ts'), 'export const V = 2;\n', 'utf8');
    await runGit(repoDir, ['add', 'src/core.ts']);
    await runGit(repoDir, ['commit', '-m', 'feat: bump core version']);

    const lintStaleIo = createBufferIo(repoDir);
    const lintStaleCode = await runCli(['lint', '--base-dir', baseDir], lintStaleIo.io);
    expect(lintStaleCode).toBe(EXIT_FAILURE);
    expect(lintStaleIo.getStdout()).toContain('[STALE]');
    expect(lintStaleIo.getStdout()).toContain('src/core.ts');

    // 3. mb receipts & mb receipts <id> over UDS (both human and --json).
    const listIo = createBufferIo(repoDir);
    const listCode = await runCli(
      ['receipts', '--base-dir', baseDir, '--limit', '5', '--json'],
      listIo.io,
    );
    expect(listCode).toBe(EXIT_OK);
    const listJson = JSON.parse(listIo.getStdout()) as {
      ok: boolean;
      mode: string;
      result: ReceiptListOutput;
    };
    expect(listJson.mode).toBe('daemon-uds');
    expect(listJson.result.receipts).toHaveLength(1);
    expect(listJson.result.receipts[0]?.id).toBe(bootOut.receipt_id);

    const detailIo = createBufferIo(repoDir);
    const detailCode = await runCli(
      ['receipts', bootOut.receipt_id, '--base-dir', baseDir, '--json'],
      detailIo.io,
    );
    expect(detailCode).toBe(EXIT_OK);
    const detailJson = JSON.parse(detailIo.getStdout()) as {
      ok: boolean;
      mode: string;
      result: ReceiptGetOutput;
    };
    expect(detailJson.mode).toBe('daemon-uds');
    expect(detailJson.result.receipt.id).toBe(bootOut.receipt_id);
    expect(detailJson.result.injected_items.some((i) => i.id === gotcha.id && i.found)).toBe(true);

    // 4. Usage error returns EXIT_USAGE (2).
    const badLintIo = createBufferIo(repoDir);
    expect(await runCli(['lint', '--types', 'not-a-type'], badLintIo.io)).toBe(EXIT_USAGE);
    const badReceiptIo = createBufferIo(repoDir);
    expect(await runCli(['receipts', 'not-a-ulid'], badReceiptIo.io)).toBe(EXIT_USAGE);

    // 5. Stop daemon -> verify offline fallback works for both mb lint and mb receipts.
    await daemon.stop();
    runningDaemons.pop();

    const offlineLintIo = createBufferIo(repoDir);
    const offlineLintCode = await runCli(
      ['lint', '--base-dir', baseDir, '--json'],
      offlineLintIo.io,
    );
    expect(offlineLintCode).toBe(EXIT_FAILURE);
    const offlineLintJson = JSON.parse(offlineLintIo.getStdout()) as {
      mode: string;
      report: LintRepoOutput;
    };
    expect(offlineLintJson.mode).toBe('offline');
    expect(offlineLintJson.report.stale_count).toBe(1);

    const offlineReceiptsIo = createBufferIo(repoDir);
    const offlineReceiptsCode = await runCli(
      ['receipts', bootOut.receipt_id, '--base-dir', baseDir],
      offlineReceiptsIo.io,
    );
    expect(offlineReceiptsCode).toBe(EXIT_OK);
    expect(offlineReceiptsIo.getStdout()).toContain('MemoryReceipt (offline)');
    expect(offlineReceiptsIo.getStdout()).toContain(bootOut.receipt_id);
  });
});
