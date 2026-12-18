import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { computeMemoryContentHash, generateUlid, type MemoryItem } from '@memorybox/core';
import { MemoryBoxDaemon, deriveRepoId } from '@memorybox/daemon';
import { LocalStorage } from '@memorybox/storage-local';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT_FAILURE, EXIT_OK, runCli, type CliIo } from '../src/index.js';

const cleanupDirs: string[] = [];
const activeDaemons: MemoryBoxDaemon[] = [];

function createCaptureIo(
  cwd: string,
  envOverrides: Record<string, string | undefined> = {},
): {
  io: CliIo;
  getStdout: () => string;
  getStderr: () => string;
} {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      cwd,
      env: { ...process.env, ...envOverrides },
      stdout: (text: string) => {
        stdout += text;
      },
      stderr: (text: string) => {
        stderr += text;
      },
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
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

describe('CLI secret scanning (mb compile, mb approve) and session taint management (mb session)', () => {
  it('blocks secrets in mb compile and offline mb approve without exposing raw credentials', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-cli-sec-'));
    cleanupDirs.push(dir);
    const repoDir = path.join(dir, 'repo');
    await fs.mkdir(path.join(repoDir, '.memorybox', 'constitution'), { recursive: true });

    const ghSecret = ['github_pat_', '11ZYXWVUT1234567890_mNbVcXzLkJhGfDsApOiUyTrEwQ'].join('');
    await fs.writeFile(
      path.join(repoDir, '.memorybox', 'constitution', '00-core.md'),
      `# Rules\n\nDo not paste ${ghSecret} here.\n`,
      'utf8',
    );

    const compileCap = createCaptureIo(repoDir);
    const compileCode = await runCli(['compile', '--repo', repoDir], compileCap.io);
    expect(compileCode).toBe(EXIT_FAILURE);
    expect(compileCap.getStderr()).toContain('[SECRET_DETECTED]');
    expect(compileCap.getStderr()).not.toContain(ghSecret);
    await expect(fs.stat(path.join(repoDir, 'AGENTS.md'))).rejects.toThrow();

    // Offline mb approve blocks proposed item containing secret
    const baseDir = path.join(dir, 'mb-home');
    const dbPath = path.join(baseDir, 'index.sqlite');
    const vaultDir = path.join(baseDir, 'personal');
    const opened = LocalStorage.open({ vaultDir, dbPath });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const awsSecret = ['AKIA', '2B3C4D5E6F7G8H9J'].join('');
    const itemId = generateUlid();
    const now = new Date().toISOString();
    const bodyMd = `AWS_ACCESS_KEY_ID=${awsSecret}`;
    const summary = 'Proposed item containing AWS key';
    const item: MemoryItem = {
      id: itemId,
      tenant_id: null,
      project_id: deriveRepoId(repoDir),
      scope: 'project',
      epistemic_type: 'gotcha',
      lifecycle: 'proposed',
      origin: 'agent',
      title: 'Deploy key gotcha',
      summary,
      body_md: bodyMd,
      valid_from: now,
      valid_to: null,
      replaces_id: null,
      related_paths: [],
      commit_sha: null,
      provenance: {
        author_id: 'dev',
        source_ref: 'mcp:claude-code',
        session_id: generateUlid(),
      },
      version: 1,
      content_hash: computeMemoryContentHash({
        title: 'Deploy key gotcha',
        summary,
        body_md: bodyMd,
      }),
      updated_at: now,
    };
    expect(opened.value.upsertIndexedItem(item, null).ok).toBe(true);
    opened.value.close();

    const approveCap = createCaptureIo(repoDir);
    const approveCode = await runCli(['approve', itemId, '--base-dir', baseDir], approveCap.io);
    expect(approveCode).toBe(EXIT_FAILURE);
    expect(approveCap.getStderr()).toContain('[SECRET_DETECTED]');
    expect(approveCap.getStderr()).not.toContain(awsSecret);
  });

  it('manages session taint via mb session status | taint | untaint against active Daemon', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-cli-sess-'));
    cleanupDirs.push(dir);
    const baseDir = path.join(dir, 'mb-home');
    const runDir = path.join(baseDir, 'run');
    const socketPath = path.join(runDir, 'daemon.sock');

    const daemon = new MemoryBoxDaemon({
      vaultDir: path.join(baseDir, 'personal'),
      dbPath: path.join(baseDir, 'index.sqlite'),
      socketPath,
      tokenStorePath: path.join(runDir, 'tokens.json'),
    });
    activeDaemons.push(daemon);
    expect((await daemon.start()).ok).toBe(true);

    const claudeTok = await daemon.tokenStore.issueToken({
      client_kind: 'claude-code',
      user_id: 'dev-cli',
      allowed_scopes: ['personal', 'project'],
    });
    const cliTok = await daemon.tokenStore.issueToken({
      client_kind: 'cli',
      user_id: 'dev-cli',
      allowed_scopes: ['personal', 'project'],
    });
    expect(claudeTok.ok && cliTok.ok).toBe(true);
    if (!claudeTok.ok || !cliTok.ok) return;

    const cliTokenPath = path.join(runDir, 'cli.token');
    await fs.writeFile(cliTokenPath, `${cliTok.value.rawToken}\n`, { mode: 0o600 });

    // 1. Taint claude-code session via CLI
    const taintCap = createCaptureIo(dir);
    const taintCode = await runCli(
      [
        'session',
        'taint',
        '--agent',
        'claude-code',
        '--reason',
        'External pasted ticket text',
        '--source',
        'external:jira',
        '--base-dir',
        baseDir,
        '--json',
      ],
      taintCap.io,
    );
    expect(taintCode).toBe(EXIT_OK);
    const taintJson = JSON.parse(taintCap.getStdout()) as {
      ok: boolean;
      result: { sessions: Array<{ tainted: boolean; client_kind: string }> };
    };
    expect(taintJson.ok).toBe(true);
    expect(taintJson.result.sessions[0]?.tainted).toBe(true);
    expect(taintJson.result.sessions[0]?.client_kind).toBe('claude-code');

    // 2. Inspect status
    const statusCap = createCaptureIo(dir);
    const statusCode = await runCli(
      ['session', 'status', '--agent', 'claude-code', '--base-dir', baseDir],
      statusCap.io,
    );
    expect(statusCode).toBe(EXIT_OK);
    expect(statusCap.getStdout()).toContain('[TAINTED] claude-code');
    expect(statusCap.getStdout()).toContain('External pasted ticket text');

    // 3. Untaint via CLI
    const untaintCap = createCaptureIo(dir);
    const untaintCode = await runCli(
      ['session', 'untaint', '--agent', 'claude-code', '--base-dir', baseDir, '--json'],
      untaintCap.io,
    );
    expect(untaintCode).toBe(EXIT_OK);
    const untaintJson = JSON.parse(untaintCap.getStdout()) as {
      ok: boolean;
      result: { cleared_count: number; sessions: Array<{ tainted: boolean }> };
    };
    expect(untaintJson.ok).toBe(true);
    expect(untaintJson.result.cleared_count).toBe(1);
    expect(untaintJson.result.sessions[0]?.tainted).toBe(false);
  });
});
