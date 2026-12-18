import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { computeMemoryContentHash, generateUlid, type MemoryItem } from '@memorybox/core';
import { MemoryBoxDaemon } from '@memorybox/daemon';
import { LocalStorage } from '@memorybox/storage-local';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT_FAILURE, EXIT_OK, runCli, type CliIo } from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createBufferIo(
  cwd: string,
  env: Record<string, string | undefined> = {},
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
      env,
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

function makePersonalItem(title: string, bodyMd: string): MemoryItem {
  const now = new Date().toISOString();
  const summary = title;
  return {
    id: generateUlid(),
    tenant_id: null,
    project_id: 'repo_cli_test',
    scope: 'personal',
    epistemic_type: 'decision',
    lifecycle: 'active',
    origin: 'human',
    title,
    summary,
    body_md: bodyMd,
    valid_from: now,
    valid_to: null,
    replaces_id: null,
    related_paths: ['packages/cli/src/cli.ts'],
    commit_sha: null,
    provenance: {
      author_id: 'dev-1',
      source_ref: 'cli:test',
      session_id: 'sess-1',
    },
    version: 1,
    content_hash: computeMemoryContentHash({ title, summary, body_md: bodyMd }),
    updated_at: now,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('mb CLI (compile & reindex)', () => {
  it('runs mb compile with --dry-run, --check (CI drift detection), symlink preservation, and --max-tokens failure', async () => {
    const repoDir = await makeTempDir('mb-cli-compile-');
    const constitutionDir = path.join(repoDir, '.memorybox', 'constitution');
    await fs.mkdir(constitutionDir, { recursive: true });
    await fs.writeFile(
      path.join(constitutionDir, '00-core.md'),
      '# Core\nTypeScript strict obrigatório.\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(constitutionDir, '10-tests.md'),
      '## Tests\nRodar pnpm test antes de concluir.\n',
      'utf8',
    );

    // Pre-existing AGENTS.md with manual content + CLAUDE.md symlink -> AGENTS.md
    await fs.writeFile(path.join(repoDir, 'AGENTS.md'), '# Manual Intro\n', 'utf8');
    await fs.symlink('AGENTS.md', path.join(repoDir, 'CLAUDE.md'));

    // 1. --check fails with exit code 1 before compiling
    const checkBefore = createBufferIo(repoDir);
    const checkBeforeCode = await runCli(['compile', '--check'], checkBefore.io);
    expect(checkBeforeCode).toBe(EXIT_FAILURE);
    expect(checkBefore.getStdout()).toContain('drift detected');

    // 2. --dry-run returns 0 and leaves file untouched
    const dryRun = createBufferIo(repoDir);
    const dryCode = await runCli(['compile', '--dry-run'], dryRun.io);
    expect(dryCode).toBe(EXIT_OK);
    expect(await fs.readFile(path.join(repoDir, 'AGENTS.md'), 'utf8')).toBe('# Manual Intro\n');

    // 3. --max-tokens overflow fails with exit code 1
    const budgetFail = createBufferIo(repoDir);
    const budgetCode = await runCli(['compile', '--max-tokens', '10'], budgetFail.io);
    expect(budgetCode).toBe(EXIT_FAILURE);
    expect(budgetFail.getStderr()).toContain('CONSTITUTION_BUDGET_EXCEEDED');

    // 4. Actual compile succeeds, preserves manual text and symlink
    const compileRun = createBufferIo(repoDir);
    const compileCode = await runCli(['compile', '--json'], compileRun.io);
    expect(compileCode).toBe(EXIT_OK);

    const parsedCompile = JSON.parse(compileRun.getStdout()) as {
      ok: boolean;
      report: {
        targets: Array<{ deduplicatedSymlinks: string[]; status: string }>;
      };
    };
    expect(parsedCompile.ok).toBe(true);
    expect(parsedCompile.report.targets).toHaveLength(1);
    expect(parsedCompile.report.targets[0]?.deduplicatedSymlinks).toEqual(['CLAUDE.md']);
    expect((await fs.lstat(path.join(repoDir, 'CLAUDE.md'))).isSymbolicLink()).toBe(true);

    // 5. --check now passes with exit code 0
    const checkAfter = createBufferIo(repoDir);
    const checkAfterCode = await runCli(['compile', '--check'], checkAfter.io);
    expect(checkAfterCode).toBe(EXIT_OK);
    expect(checkAfter.getStdout()).toContain('Status: up-to-date');

    // 6. Modify constitution -> --check fails again with exit code 1
    await fs.writeFile(
      path.join(constitutionDir, '10-tests.md'),
      '## Tests\nRodar pnpm test e pnpm lint.\n',
      'utf8',
    );
    const checkDrift = createBufferIo(repoDir);
    const checkDriftCode = await runCli(['compile', '--check'], checkDrift.io);
    expect(checkDriftCode).toBe(EXIT_FAILURE);
  });

  it('rebuilds a deleted SQLite FTS5 index offline via mb reindex', async () => {
    const tmpDir = await makeTempDir('mb-cli-reidx-off-');
    const vaultDir = path.join(tmpDir, 'personal');
    const dbPath = path.join(tmpDir, 'index.sqlite');

    // Seed two canonical personal Markdown items
    const opened = LocalStorage.open({ vaultDir, dbPath });
    expect(opened.ok).toBe(true);
    if (!opened.ok) {
      return;
    }

    const item1 = makePersonalItem(
      'Decisão de Autenticação',
      'Usar Unix Domain Socket com permissão 0600.',
    );
    const item2 = makePersonalItem(
      'Migração de Schema',
      'Sempre rodar pnpm test antes de subir o servidor.',
    );
    expect((await opened.value.savePersonalItem(item1)).ok).toBe(true);
    expect((await opened.value.savePersonalItem(item2)).ok).toBe(true);
    opened.value.close();

    // Delete SQLite database + WAL/SHM files completely
    await fs.rm(dbPath, { force: true });
    await fs.rm(`${dbPath}-wal`, { force: true });
    await fs.rm(`${dbPath}-shm`, { force: true });

    // Rebuild using mb reindex
    const reindexIo = createBufferIo(tmpDir);
    const exitCode = await runCli(
      ['reindex', '--vault', vaultDir, '--db', dbPath, '--json'],
      reindexIo.io,
    );
    expect(exitCode).toBe(EXIT_OK);

    const payload = JSON.parse(reindexIo.getStdout()) as {
      ok: boolean;
      mode: string;
      report: { indexed_count: number; skipped_count: number };
    };
    expect(payload.ok).toBe(true);
    expect(payload.mode).toBe('offline');
    expect(payload.report.indexed_count).toBe(2);
    expect(payload.report.skipped_count).toBe(0);

    // Verify FTS5 search (including Portuguese diacritics) is 100% restored
    const reopened = LocalStorage.open({ vaultDir, dbPath });
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) {
      return;
    }
    try {
      const searchRes = reopened.value.search({
        query: 'autenticacao',
        scopes: ['personal'],
        tenantId: null,
        projectId: 'repo_cli_test',
      });
      expect(searchRes.ok).toBe(true);
      if (searchRes.ok) {
        expect(searchRes.value).toHaveLength(1);
        expect(searchRes.value[0]?.id).toBe(item1.id);
      }
    } finally {
      reopened.value.close();
    }
  });

  it('delegates mb reindex via UDS when the Daemon is active and refuses direct SQLite writes without a CLI token (Invariant 1)', async () => {
    const baseDir = await makeTempDir('mb-cli-reidx-uds-');
    const vaultDir = path.join(baseDir, 'personal');
    const dbPath = path.join(baseDir, 'index.sqlite');
    const runDir = path.join(baseDir, 'run');
    const socketPath = path.join(runDir, 'daemon.sock');
    const tokenStorePath = path.join(runDir, 'tokens.json');

    const daemon = new MemoryBoxDaemon({
      vaultDir,
      dbPath,
      socketPath,
      tokenStorePath,
    });

    const started = await daemon.start();
    expect(started.ok).toBe(true);

    try {
      const cliTokenIssued = await daemon.tokenStore.issueToken({
        client_kind: 'cli',
        user_id: 'dev-1',
        allowed_scopes: ['personal'],
      });
      expect(cliTokenIssued.ok).toBe(true);
      if (!cliTokenIssued.ok) {
        return;
      }

      // Write an item directly to vault Markdown (bypassing index) so reindex has real work to pick up
      const storage = daemon.getStorage();
      expect(storage).not.toBeNull();
      const item = makePersonalItem('Nota do Cofre', 'Conteúdo sincronizado pelo daemon UDS.');
      const wrote = await storage!.vault.writeItem(item);
      expect(wrote.ok).toBe(true);

      // 1. Without a CLI token, mb reindex must refuse to bypass the running Daemon
      const noTokenIo = createBufferIo(baseDir);
      const noTokenCode = await runCli(['reindex', '--base-dir', baseDir], noTokenIo.io);
      expect(noTokenCode).toBe(EXIT_FAILURE);
      expect(noTokenIo.getStderr()).toContain('Invariant 1');

      // 2. With a 0600 CLI token file, mb reindex delegates via UDS to the single Daemon writer
      const tokenFilePath = path.join(runDir, 'cli.token');
      await fs.writeFile(tokenFilePath, `${cliTokenIssued.value.rawToken}\n`, { mode: 0o600 });
      await fs.chmod(tokenFilePath, 0o600);

      const udsIo = createBufferIo(baseDir);
      const udsCode = await runCli(
        ['reindex', '--base-dir', baseDir, '--token-file', tokenFilePath, '--json'],
        udsIo.io,
      );
      expect(udsCode).toBe(EXIT_OK);

      const payload = JSON.parse(udsIo.getStdout()) as {
        ok: boolean;
        mode: string;
        report: { indexed_count: number };
      };
      expect(payload.ok).toBe(true);
      expect(payload.mode).toBe('daemon-uds');
      expect(payload.report.indexed_count).toBe(1);

      // Verify Daemon's own SQLite index now contains the item
      const searchRes = storage!.search({
        query: 'cofre',
        scopes: ['personal'],
        tenantId: null,
        projectId: 'repo_cli_test',
      });
      expect(searchRes.ok).toBe(true);
      if (searchRes.ok) {
        expect(searchRes.value).toHaveLength(1);
        expect(searchRes.value[0]?.id).toBe(item.id);
      }
    } finally {
      await daemon.stop();
    }
  });
});
