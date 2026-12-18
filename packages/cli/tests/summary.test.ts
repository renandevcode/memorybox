import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import {
  computeMemoryContentHash,
  generateUlid,
  type MemoryItem,
  type TeamSummaryResponse,
} from '@memorybox/core';
import { deriveRepoId } from '@memorybox/daemon';
import { LocalStorage } from '@memorybox/storage-local';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT_OK, EXIT_USAGE, runCli, runSummaryCommand, type CliIo } from '../src/index.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(
  cwd: string,
  args: readonly string[],
  envExtra?: Record<string, string>,
): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
      ...envExtra,
    },
  });
  return stdout.trim();
}

function createMemoryIo(
  cwd: string,
  env: Record<string, string | undefined> = {},
): {
  io: CliIo;
  stdout: () => string;
  stderr: () => string;
} {
  let out = '';
  let errOut = '';
  return {
    io: {
      cwd,
      env: { ...process.env, ...env },
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        errOut += text;
      },
    },
    stdout: () => out,
    stderr: () => errOut,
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

describe('mb summary CLI command', () => {
  it('returns exit code 2 when --since is missing or invalid', async () => {
    const dir = await createTempDir('mb-cli-sum-err-');
    const missing = createMemoryIo(dir);
    expect(await runCli(['summary'], missing.io)).toBe(EXIT_USAGE);
    expect(missing.stderr()).toContain('--since');

    const invalid = createMemoryIo(dir);
    expect(await runCli(['summary', '--since', 'not-a-date'], invalid.io)).toBe(EXIT_USAGE);
    expect(invalid.stderr()).toContain('Invalid since');
  });

  it('produces Markdown, --json, and atomic --out file from local Git repo + approved memory', async () => {
    const baseDir = await createTempDir('mb-cli-sum-base-');
    const repoDir = await createTempDir('mb-cli-sum-repo-');

    await git(repoDir, ['init', '-b', 'main']);
    await git(repoDir, ['config', 'user.name', 'Renan Dev']);
    await git(repoDir, ['config', 'user.email', 'renan@example.com']);
    await git(repoDir, ['remote', 'add', 'origin', 'git@github.com:acme/memorybox.git']);

    await fs.writeFile(path.join(repoDir, 'app.ts'), 'export const ok = true;\n', 'utf8');
    await git(repoDir, ['add', 'app.ts']);
    await git(
      repoDir,
      [
        'commit',
        '-m',
        'feat(summary): add sprint evidence generator (#99)\n\nCo-authored-by: OpenAI Codex <codex@openai.com>',
      ],
      {
        GIT_AUTHOR_DATE: '2026-12-12T12:00:00Z',
        GIT_COMMITTER_DATE: '2026-12-12T12:00:00Z',
      },
    );
    const sha = await git(repoDir, ['rev-parse', 'HEAD']);

    const vaultDir = path.join(baseDir, 'personal');
    const dbPath = path.join(baseDir, 'index.sqlite');
    const storageRes = LocalStorage.open({ vaultDir, dbPath });
    expect(storageRes.ok).toBe(true);
    if (!storageRes.ok) return;

    const projectId = deriveRepoId(repoDir);
    const decision: MemoryItem = {
      id: generateUlid(),
      tenant_id: null,
      project_id: projectId,
      scope: 'personal',
      epistemic_type: 'decision',
      lifecycle: 'active',
      origin: 'human',
      title: 'Keep summary 100% deterministic',
      summary: 'No LLM calls during sprint summary generation.',
      body_md: 'No LLM calls during sprint summary generation.',
      valid_from: '2026-12-12T13:00:00.000Z',
      valid_to: null,
      replaces_id: null,
      related_paths: ['packages/daemon/src/summary/summary-engine.ts'],
      commit_sha: sha,
      provenance: { author_id: 'usr_renan', source_ref: 'cli:note', session_id: 'cli' },
      version: 1,
      content_hash: computeMemoryContentHash({
        title: 'Keep summary 100% deterministic',
        summary: 'No LLM calls during sprint summary generation.',
        body_md: 'No LLM calls during sprint summary generation.',
      }),
      updated_at: '2026-12-12T13:00:00.000Z',
    };
    expect(storageRes.value.upsertIndexedItem(decision, null).ok).toBe(true);
    storageRes.value.close();

    // 1) Markdown output
    const mdIo = createMemoryIo(repoDir);
    const mdExit = await runSummaryCommand(
      [
        '--since',
        '2026-12-01',
        '--until',
        '2026-12-18',
        '--repo',
        repoDir,
        '--vault',
        vaultDir,
        '--db',
        dbPath,
      ],
      mdIo.io,
    );
    expect(mdExit).toBe(EXIT_OK);
    const md = mdIo.stdout();
    expect(md).toContain('# Sprint Evidence Summary');
    expect(md).toContain('## AI & Human Co-Authorship');
    expect(md).toContain('OpenAI Codex');
    expect(md).toContain(`https://github.com/acme/memorybox/commit/${sha}`);
    expect(md).toContain('[#99](https://github.com/acme/memorybox/pull/99)');
    expect(md).toContain('Keep summary 100% deterministic');

    // 2) JSON + atomic --out file
    const outFile = path.join(baseDir, 'out', 'sprint.md');
    const outIo = createMemoryIo(repoDir);
    const outExit = await runSummaryCommand(
      [
        '--since',
        '2026-12-01',
        '--until',
        '2026-12-18',
        '--repo',
        repoDir,
        '--vault',
        vaultDir,
        '--db',
        dbPath,
        '--out',
        outFile,
      ],
      outIo.io,
    );
    expect(outExit).toBe(EXIT_OK);
    const written = await fs.readFile(outFile, 'utf8');
    expect(written).toContain('# Sprint Evidence Summary');

    const jsonIo = createMemoryIo(repoDir);
    const jsonExit = await runSummaryCommand(
      [
        '--since',
        '2026-12-01',
        '--until',
        '2026-12-18',
        '--repo',
        repoDir,
        '--vault',
        vaultDir,
        '--db',
        dbPath,
        '--json',
      ],
      jsonIo.io,
    );
    expect(jsonExit).toBe(EXIT_OK);
    const parsedJson = JSON.parse(jsonIo.stdout()) as {
      ok: boolean;
      approved_items: Array<{ id: string; matched_commit_shas: string[] }>;
      git: { commits: Array<{ sha: string }> };
    };
    expect(parsedJson.ok).toBe(true);
    expect(parsedJson.git.commits).toHaveLength(1);
    expect(parsedJson.approved_items[0]?.id).toBe(decision.id);
    expect(parsedJson.approved_items[0]?.matched_commit_shas).toEqual([sha.slice(0, 7)]);
  });

  it('merges Sync Hub GET /v1/summary cleanly in --team mode even outside a Git repository', async () => {
    const baseDir = await createTempDir('mb-cli-sum-team-');
    const nonGitDir = await createTempDir('mb-cli-sum-nongit-');
    const tokenPath = path.join(baseDir, 'hub.token');
    await fs.writeFile(tokenPath, 'eyJhbGciOiJIUzI1NiJ9.test.token\n', { mode: 0o600 });

    const hubPayload: TeamSummaryResponse = {
      as_of: '2026-12-18T15:00:00.000Z',
      tenant_id: 'tnt_acme',
      project_id: 'proj_core',
      since: '2026-12-04T15:00:00.000Z',
      until: '2026-12-18T15:00:00.000Z',
      approved_items: [
        {
          id: generateUlid(),
          scope: 'project',
          project_id: 'proj_core',
          epistemic_type: 'decision',
          lifecycle: 'active',
          origin: 'human',
          title: 'Team Hub Approved Decision',
          summary: 'Approved via Hub governance.',
          commit_sha: null,
          related_paths: [],
          valid_from: '2026-12-10T10:00:00.000Z',
          updated_at: '2026-12-10T11:00:00.000Z',
          approved_at: '2026-12-10T11:00:00.000Z',
          approved_by: 'usr_owner',
          matched_commit_shas: [],
        },
      ],
      approved_items_truncated: false,
      ledger_counts: {
        PROPOSE_ITEM: 1,
        SUPERSEDE_ITEM: 0,
        APPROVE_ITEM: 1,
        REJECT_ITEM: 0,
        CONFLICT_CONTESTED: 0,
        RESOLVE_CONTESTED: 0,
        SEND_NOTIFY: 0,
        ACK_NOTIFY: 0,
        other: 0,
        total: 2,
      },
      ledger_events: [
        {
          server_seq: 5,
          operation_id: generateUlid(),
          operation_type: 'APPROVE_ITEM',
          entity_id: generateUlid(),
          project_id: 'proj_core',
          actor_id: 'usr_owner',
          expected_version: 1,
          resulting_version: 2,
          created_at: '2026-12-10T11:00:00.000Z',
          title: 'Team Hub Approved Decision',
          epistemic_type: 'decision',
          lifecycle: 'active',
        },
      ],
      ledger_events_truncated: false,
    };

    const teamIo = createMemoryIo(nonGitDir);
    const exitCode = await runSummaryCommand(
      [
        '--team',
        '--since',
        '14d',
        '--project',
        'proj_core',
        '--repo',
        nonGitDir,
        '--hub-url',
        'http://127.0.0.1:8787',
        '--hub-token-file',
        tokenPath,
        '--base-dir',
        baseDir,
      ],
      teamIo.io,
      {
        now: () => new Date('2026-12-18T15:00:00.000Z'),
        fetchFn: async () =>
          new Response(JSON.stringify(hubPayload), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      },
    );

    expect(exitCode).toBe(EXIT_OK);
    expect(teamIo.stdout()).toContain('Team Hub Approved Decision');
    expect(teamIo.stdout()).toContain('## Warnings & Scope Notes');
    expect(teamIo.stdout()).toContain('not inside a Git repository');
  });
});
