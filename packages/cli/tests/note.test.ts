import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { CliNoteOutput } from '@memorybox/core';
import { MemoryBoxDaemon } from '@memorybox/daemon';
import { InMemoryDekKeyStore } from '@memorybox/storage-local';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, runCli, type CliIo } from '../src/index.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const RAYCAST_SCRIPT = path.join(REPO_ROOT, 'integrations', 'raycast', 'memorybox-note.sh');
const ALFRED_SCRIPT = path.join(REPO_ROOT, 'integrations', 'alfred', 'memorybox-note.sh');

const tempDirs: string[] = [];
const runningDaemons: MemoryBoxDaemon[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createCliIo(
  cwd: string,
  homeDir: string,
  options: {
    readonly extraEnv?: Record<string, string | undefined>;
    readonly stdinText?: string;
  } = {},
): {
  readonly io: CliIo;
  readonly getStdout: () => string;
  readonly getStderr: () => string;
} {
  let out = '';
  let errOut = '';
  return {
    io: {
      cwd,
      env: {
        HOME: homeDir,
        USER: 'note-tester',
        PATH: process.env['PATH'],
        ...options.extraEnv,
      },
      stdout: (text: string) => {
        out += text;
      },
      stderr: (text: string) => {
        errOut += text;
      },
      ...(options.stdinText !== undefined
        ? { readStdin: async () => options.stdinText as string }
        : {}),
    },
    getStdout: () => out,
    getStderr: () => errOut,
  };
}

async function initGitRepo(repoDir: string): Promise<void> {
  await execFileAsync('git', ['init'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'dev@example.com'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Test Dev'], { cwd: repoDir });
  await fs.writeFile(path.join(repoDir, 'README.md'), '# Sample Repo\n', 'utf8');
  await execFileAsync('git', ['add', 'README.md'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'chore: initial commit'], { cwd: repoDir });
}

async function startTestDaemon(
  homeDir: string,
  options: {
    readonly defaultTenantId?: string | null;
    readonly keyStore?: InMemoryDekKeyStore;
  } = {},
): Promise<{
  readonly daemon: MemoryBoxDaemon;
  readonly baseDir: string;
  readonly vaultDir: string;
  readonly socketPath: string;
  readonly cliTokenPath: string;
}> {
  const baseDir = path.join(homeDir, '.memorybox');
  const runDir = path.join(baseDir, 'run');
  const vaultDir = path.join(baseDir, 'personal');
  const dbPath = path.join(baseDir, 'index.sqlite');
  const socketPath = path.join(runDir, 'daemon.sock');
  const tokenStorePath = path.join(runDir, 'tokens.json');
  const cacheDir = path.join(baseDir, 'cache');

  await fs.mkdir(runDir, { recursive: true, mode: 0o700 });

  const daemon = new MemoryBoxDaemon({
    vaultDir,
    dbPath,
    socketPath,
    tokenStorePath,
    cacheDir,
    dekKeyStore: options.keyStore ?? new InMemoryDekKeyStore(),
    defaultTenantId: options.defaultTenantId ?? null,
  });

  const issued = await daemon.tokenStore.issueToken({
    client_kind: 'cli',
    user_id: 'usr_note_dev',
    tenant_id: options.defaultTenantId ?? null,
    allowed_scopes: ['personal', 'project', 'org'],
  });
  if (!issued.ok) {
    throw issued.error;
  }

  const cliTokenPath = path.join(runDir, 'cli.token');
  await fs.writeFile(cliTokenPath, `${issued.value.rawToken}\n`, { mode: 0o600 });

  const started = await daemon.start();
  if (!started.ok) {
    throw started.error;
  }
  runningDaemons.push(daemon);

  return { daemon, baseDir, vaultDir, socketPath, cliTokenPath };
}

afterEach(async () => {
  while (runningDaemons.length > 0) {
    const daemon = runningDaemons.pop();
    if (daemon !== undefined) {
      await daemon.stop();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('CLI mb note — quick 2-second capture', () => {
  it('saves a personal note as active Markdown (0600) + SQLite FTS5 index and supports stdin & flags', async () => {
    const homeDir = await makeTempDir('mb-note-personal-home-');
    const repoDir = await makeTempDir('mb-note-personal-repo-');
    await initGitRepo(repoDir);
    const { daemon, vaultDir } = await startTestDaemon(homeDir);

    // 1. Positional text
    const run1 = createCliIo(repoDir, homeDir);
    const code1 = await runCli(
      [
        'note',
        '-t',
        'gotcha',
        '--path',
        'packages/db/src/query.ts',
        '--path',
        'packages/db/src/index.ts',
        'Sempre aplicar AT TIME ZONE antes de DATE_TRUNC em relatórios',
        '--json',
      ],
      run1.io,
    );
    expect(code1).toBe(EXIT_OK);
    const note1 = JSON.parse(run1.getStdout()) as CliNoteOutput;
    expect(note1.scope).toBe('personal');
    expect(note1.epistemic_type).toBe('gotcha');
    expect(note1.lifecycle).toBe('active');
    expect(note1.requires_human_approval).toBe(false);
    expect(note1.queued_for_sync).toBe(false);
    expect(note1.file_path).not.toBeNull();

    const fullMdPath = path.join(vaultDir, note1.file_path as string);
    const stat = await fs.stat(fullMdPath);
    if (process.platform !== 'win32') {
      expect(stat.mode & 0o777).toBe(0o600);
    }
    const mdContent = await fs.readFile(fullMdPath, 'utf8');
    expect(mdContent).toContain('scope: personal');
    expect(mdContent).toContain('lifecycle: active');
    expect(mdContent).toContain('packages/db/src/query.ts');

    // Searchable immediately in FTS5
    const storage = daemon.getStorage();
    expect(storage).not.toBeNull();
    const search = storage!.search({
      query: 'DATE_TRUNC',
      scopes: ['personal'],
      tenantId: null,
      limit: 5,
    });
    expect(search.ok).toBe(true);
    if (search.ok) {
      expect(search.value.some((card) => card.id === note1.id)).toBe(true);
    }

    // 2. Stdin capture with explicit title
    const run2 = createCliIo(repoDir, homeDir, {
      stdinText: 'Use WAL mode + busy_timeout=5000 on SQLite\nSecond line with details.',
    });
    const code2 = await runCli(
      ['note', '--title', 'SQLite pragmas', '--source', 'raycast:note'],
      run2.io,
    );
    expect(code2).toBe(EXIT_OK);
    expect(run2.getStdout()).toContain('Saved personal observation');
    expect(run2.getStdout()).toContain('"SQLite pragmas" (active)');
  });

  it('quarantines --team notes as proposed in local-only mode and enqueues sync_outbox + encrypted cache in corporate mode', async () => {
    // Part A: local-only team proposal (no tenant)
    const localHome = await makeTempDir('mb-note-team-local-home-');
    const repoDir = await makeTempDir('mb-note-team-repo-');
    await initGitRepo(repoDir);
    const localEnv = await startTestDaemon(localHome);

    const localRun = createCliIo(repoDir, localHome);
    const localCode = await runCli(
      ['note', '--team', '-t', 'decision', 'Padronizar timeout HTTP de 5s no worker', '--json'],
      localRun.io,
    );
    expect(localCode).toBe(EXIT_OK);
    const localNote = JSON.parse(localRun.getStdout()) as CliNoteOutput;
    expect(localNote.scope).toBe('project');
    expect(localNote.lifecycle).toBe('proposed');
    expect(localNote.requires_human_approval).toBe(true);
    expect(localNote.queued_for_sync).toBe(false);
    expect(localNote.file_path).toBeNull();
    expect(localNote.project_id).not.toBeNull();

    // Must NOT leak into active search before approval
    const searchBefore = localEnv.daemon.getStorage()!.search({
      query: 'timeout',
      scopes: ['personal', 'project', 'org'],
      tenantId: null,
      limit: 5,
    });
    expect(searchBefore.ok).toBe(true);
    if (searchBefore.ok) {
      expect(searchBefore.value).toHaveLength(0);
    }

    // Must appear in `mb review`
    const reviewRun = createCliIo(repoDir, localHome);
    const reviewCode = await runCli(['review', '--json'], reviewRun.io);
    expect(reviewCode).toBe(EXIT_OK);
    expect(reviewRun.getStdout()).toContain(localNote.id);

    // Part B: corporate tenant -> encrypted cache + sync_outbox PROPOSE_ITEM
    const corpHome = await makeTempDir('mb-note-team-corp-home-');
    const keyStore = new InMemoryDekKeyStore();
    const corpEnv = await startTestDaemon(corpHome, {
      defaultTenantId: 'ten_acme',
      keyStore,
    });

    const corpRun = createCliIo(repoDir, corpHome);
    const corpCode = await runCli(
      ['note', '--team', '-t', 'constraint', 'Sempre exigir TLS no Sync Hub', '--json'],
      corpRun.io,
    );
    expect(corpCode).toBe(EXIT_OK);
    const corpNote = JSON.parse(corpRun.getStdout()) as CliNoteOutput;
    expect(corpNote.scope).toBe('project');
    expect(corpNote.tenant_id).toBe('ten_acme');
    expect(corpNote.lifecycle).toBe('proposed');
    expect(corpNote.requires_human_approval).toBe(true);
    expect(corpNote.queued_for_sync).toBe(true);
    expect(corpNote.outbox_operation_id).not.toBeNull();

    const outbox = corpEnv.daemon.getStorage()!.listPendingOutboxOperations('ten_acme');
    expect(outbox.ok).toBe(true);
    if (outbox.ok) {
      expect(outbox.value).toHaveLength(1);
      expect(outbox.value[0]?.operation_type).toBe('PROPOSE_ITEM');
      expect(outbox.value[0]?.entity_id).toBe(corpNote.id);
    }

    const decrypted = await corpEnv.daemon.corporateCache.readItem('ten_acme', corpNote.id);
    expect(decrypted.ok).toBe(true);
    if (decrypted.ok) {
      expect(decrypted.value?.lifecycle).toBe('proposed');
    }

    // Outside a Git repo without --project in corporate mode fails clearly
    const nonGitDir = await makeTempDir('mb-note-non-git-');
    const missingProjectRun = createCliIo(nonGitDir, corpHome);
    const missingProjectCode = await runCli(
      ['note', '--team', 'Note outside git repo without project'],
      missingProjectRun.io,
    );
    expect(missingProjectCode).toBe(EXIT_FAILURE);
    expect(missingProjectRun.getStderr()).toContain('--project');

    // --scope org works outside Git repo
    const orgRun = createCliIo(nonGitDir, corpHome);
    const orgCode = await runCli(
      ['note', '--scope', 'org', 'Org-wide rollout note', '--json'],
      orgRun.io,
    );
    expect(orgCode).toBe(EXIT_OK);
    const orgNote = JSON.parse(orgRun.getStdout()) as CliNoteOutput;
    expect(orgNote.scope).toBe('org');
    expect(orgNote.project_id).toBeNull();
    expect(orgNote.lifecycle).toBe('proposed');
    expect(orgNote.queued_for_sync).toBe(true);
  });

  it('blocks secrets in mb note (personal and --team) with SECRET_DETECTED and zero writes', async () => {
    const homeDir = await makeTempDir('mb-note-secret-home-');
    const repoDir = await makeTempDir('mb-note-secret-repo-');
    await initGitRepo(repoDir);
    const { daemon, vaultDir } = await startTestDaemon(homeDir, { defaultTenantId: 'ten_sec' });

    const fakeSecret = `ghp_${'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2'}`;
    const runPersonal = createCliIo(repoDir, homeDir);
    const codePersonal = await runCli(['note', `Token leak ${fakeSecret}`], runPersonal.io);
    expect(codePersonal).toBe(EXIT_FAILURE);
    expect(runPersonal.getStderr()).toContain('SECRET_DETECTED');
    expect(runPersonal.getStderr()).not.toContain(fakeSecret);

    const runTeam = createCliIo(repoDir, homeDir);
    const codeTeam = await runCli(['note', '--team', `Team token ${fakeSecret}`], runTeam.io);
    expect(codeTeam).toBe(EXIT_FAILURE);
    expect(runTeam.getStderr()).toContain('SECRET_DETECTED');
    expect(runTeam.getStderr()).not.toContain(fakeSecret);

    // Zero vault files and zero outbox items written
    const vaultExists = await fs
      .readdir(vaultDir)
      .then((entries) => entries.length)
      .catch(() => 0);
    expect(vaultExists).toBe(0);
    const outbox = daemon.getStorage()!.listOutboxOperations('ten_sec');
    expect(outbox.ok).toBe(true);
    if (outbox.ok) {
      expect(outbox.value).toHaveLength(0);
    }
  });

  it('fails fast when Daemon is not running or arguments are invalid', async () => {
    const homeDir = await makeTempDir('mb-note-stopped-home-');

    const badCombo = createCliIo(homeDir, homeDir);
    expect(await runCli(['note', '--team', '--scope', 'personal', 'hello'], badCombo.io)).toBe(
      EXIT_USAGE,
    );

    const emptyText = createCliIo(homeDir, homeDir, { stdinText: '   ' });
    expect(await runCli(['note'], emptyText.io)).toBe(EXIT_USAGE);

    const stopped = createCliIo(homeDir, homeDir);
    const code = await runCli(['note', 'Daemon is down'], stopped.io);
    expect(code).toBe(EXIT_FAILURE);
    expect(stopped.getStderr()).toContain('DAEMON_NOT_RUNNING');
    expect(stopped.getStderr()).toContain('mb daemon start');
  });
});

describe('Desktop quick-capture scripts (Raycast & Alfred) safety and behavior', () => {
  it('pass bash -n syntax check, avoid eval, and never execute shell metacharacters or inject flags', async () => {
    for (const scriptPath of [RAYCAST_SCRIPT, ALFRED_SCRIPT]) {
      await execFileAsync('bash', ['-n', scriptPath]);
      const source = await fs.readFile(scriptPath, 'utf8');
      expect(source).not.toMatch(/\beval\b/);
    }

    const workDir = await makeTempDir('mb-script-test-');
    const captureArgsFile = path.join(workDir, 'args.txt');
    const captureStdinFile = path.join(workDir, 'stdin.txt');
    const pwnMarker = path.join(workDir, 'pwned');
    const stubBin = path.join(workDir, 'mb-stub.sh');

    await fs.writeFile(
      stubBin,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        `printf '%s\\n' "$@" > "${captureArgsFile}"`,
        `cat > "${captureStdinFile}"`,
        'printf "Saved stub note\\n"',
      ].join('\n'),
      { mode: 0o755 },
    );

    const maliciousText = `--scope org $(touch ${pwnMarker}) \`touch ${pwnMarker}\` "quotes"`;

    // Raycast test: team + gotcha + malicious text passed safely via stdin
    const raycastRes = await execFileAsync(RAYCAST_SCRIPT, [maliciousText, 'team', 'gotcha'], {
      env: { ...process.env, MB_BIN: stubBin, MEMORYBOX_PROJECT: 'prj_demo' },
    });
    expect(raycastRes.stdout.trim()).toBe('Saved stub note');
    const raycastArgs = (await fs.readFile(captureArgsFile, 'utf8')).trim().split('\n');
    expect(raycastArgs).toEqual([
      'note',
      '--source',
      'raycast:note',
      '--team',
      '--type',
      'gotcha',
      '--project',
      'prj_demo',
    ]);
    expect(await fs.readFile(captureStdinFile, 'utf8')).toBe(maliciousText);

    // Alfred test: "team decision: <malicious>" parses prefix cleanly and keeps payload literal
    const alfredRes = await execFileAsync(ALFRED_SCRIPT, [`team decision: ${maliciousText}`], {
      env: { ...process.env, MB_BIN: stubBin },
    });
    expect(alfredRes.stdout.trim()).toBe('Saved stub note');
    const alfredArgs = (await fs.readFile(captureArgsFile, 'utf8')).trim().split('\n');
    expect(alfredArgs).toEqual(['note', '--source', 'alfred:note', '--type', 'decision', '--team']);
    expect(await fs.readFile(captureStdinFile, 'utf8')).toBe(maliciousText);

    // Alfred test: non-keyword colon (like URL) is preserved as full personal note
    await execFileAsync(ALFRED_SCRIPT, ['https://example.com/rfc:42 check later'], {
      env: { ...process.env, MB_BIN: stubBin },
    });
    const alfredUrlArgs = (await fs.readFile(captureArgsFile, 'utf8')).trim().split('\n');
    expect(alfredUrlArgs).toEqual([
      'note',
      '--source',
      'alfred:note',
      '--type',
      'observation',
      '--scope',
      'personal',
    ]);
    expect(await fs.readFile(captureStdinFile, 'utf8')).toBe(
      'https://example.com/rfc:42 check later',
    );

    // Confirm zero command execution from malicious payload
    await expect(fs.access(pwnMarker)).rejects.toThrow();
  });
});
