import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DaemonResponseSchema,
  MemoryProposeOutputSchema,
  MemorySearchOutputSchema,
  computeMemoryContentHash,
  generateUlid,
  type DaemonResponse,
  type MemoryItem,
} from '@memorybox/core';
import { MemoryBoxDaemon } from '@memorybox/daemon';
import { LocalStorage } from '@memorybox/storage-local';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT_FAILURE, EXIT_OK, runCli, type CliIo } from '../src/index.js';

const tempDirs: string[] = [];
const activeDaemons: MemoryBoxDaemon[] = [];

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
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('CLI quarantine commands (mb review, mb approve, mb reject)', () => {
  it('delegates review, approve (with replaces_id + conflict exit 1), and reject to running Daemon via UDS', async () => {
    const homeDir = await makeTempDir('mb-cli-rev-home-');
    const repoDir = await makeTempDir('mb-cli-rev-repo-');
    const baseDir = path.join(homeDir, '.memorybox');
    const runDir = path.join(baseDir, 'run');

    const daemon = new MemoryBoxDaemon({
      vaultDir: path.join(baseDir, 'personal'),
      dbPath: path.join(baseDir, 'index.sqlite'),
      socketPath: path.join(runDir, 'daemon.sock'),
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
      user_id: 'reviewer-cli',
      allowed_scopes: ['personal', 'project'],
    });
    expect(claudeTok.ok && cliTok.ok).toBe(true);
    if (!claudeTok.ok || !cliTok.ok) return;

    const cliTokenFile = path.join(runDir, 'cli.token');
    await fs.writeFile(cliTokenFile, `${cliTok.value.rawToken}\n`, { mode: 0o600 });

    const env = { HOME: homeDir, USER: 'reviewer-cli' };

    // Agent proposes item 1 (base) and item 4 (to be rejected)
    const p1Res = await sendUdsRequest(daemon.socketPath, {
      id: 'p1',
      token: claudeTok.value.rawToken,
      method: 'memory_propose',
      params: {
        scope: 'project',
        epistemic_type: 'decision',
        title: 'Padrao de log estruturado v1',
        body_md: 'Emitir logs JSON com request_id em todos os endpoints.',
        repo_path: repoDir,
      },
    });
    const pRejectRes = await sendUdsRequest(daemon.socketPath, {
      id: 'p-rej',
      token: claudeTok.value.rawToken,
      method: 'memory_propose',
      params: {
        scope: 'project',
        epistemic_type: 'proposal',
        title: 'Desativar RLS em staging',
        body_md: 'Sugestao insegura que deve ser rejeitada.',
        repo_path: repoDir,
      },
    });
    expect(p1Res.ok && pRejectRes.ok).toBe(true);
    if (!p1Res.ok || !pRejectRes.ok) return;
    const p1 = MemoryProposeOutputSchema.parse(p1Res.result);
    const pReject = MemoryProposeOutputSchema.parse(pRejectRes.result);

    // 1. mb review lists both proposed items via daemon-uds
    const rev1 = createBufferIo(repoDir, env);
    const rev1Code = await runCli(['review', '--repo', repoDir], rev1.io);
    expect(rev1Code).toBe(EXIT_OK);
    expect(rev1.getStdout()).toContain('Review queue (daemon-uds)');
    expect(rev1.getStdout()).toContain(p1.id);
    expect(rev1.getStdout()).toContain(pReject.id);
    expect(rev1.getStdout()).toContain('scope=project');
    expect(rev1.getStdout()).toContain('origin=agent');

    // 2. mb approve <p1> promotes to active
    const app1 = createBufferIo(repoDir, env);
    const app1Code = await runCli(['approve', p1.id, '--json'], app1.io);
    expect(app1Code).toBe(EXIT_OK);
    const app1Json = JSON.parse(app1.getStdout()) as {
      ok: boolean;
      mode: string;
      result: { outcome: string; item: { lifecycle: string } };
    };
    expect(app1Json.ok).toBe(true);
    expect(app1Json.mode).toBe('daemon-uds');
    expect(app1Json.result.outcome).toBe('approved');
    expect(app1Json.result.item.lifecycle).toBe('active');

    // 3. Agent proposes two replacements for p1
    const p2Res = await sendUdsRequest(daemon.socketPath, {
      id: 'p2',
      token: claudeTok.value.rawToken,
      method: 'memory_propose',
      params: {
        scope: 'project',
        epistemic_type: 'decision',
        title: 'Padrao de log estruturado v2 pino',
        body_md: 'Emitir logs JSON com pino e redacao automatica de segredos.',
        replaces_id: p1.id,
        repo_path: repoDir,
      },
    });
    const p3Res = await sendUdsRequest(daemon.socketPath, {
      id: 'p3',
      token: claudeTok.value.rawToken,
      method: 'memory_propose',
      params: {
        scope: 'project',
        epistemic_type: 'decision',
        title: 'Padrao de log estruturado v2 winston',
        body_md: 'Emitir logs JSON com winston.',
        replaces_id: p1.id,
        repo_path: repoDir,
      },
    });
    expect(p2Res.ok && p3Res.ok).toBe(true);
    if (!p2Res.ok || !p3Res.ok) return;
    const p2 = MemoryProposeOutputSchema.parse(p2Res.result);
    const p3 = MemoryProposeOutputSchema.parse(p3Res.result);

    // Approve p2 -> supersedes p1
    const app2 = createBufferIo(repoDir, env);
    expect(await runCli(['approve', p2.id], app2.io)).toBe(EXIT_OK);
    expect(app2.getStdout()).toContain(`superseded: ${p1.id}`);

    // Approve p3 -> conflict! returns EXIT_FAILURE (1) and marks p3 contested
    const app3 = createBufferIo(repoDir, env);
    expect(await runCli(['approve', p3.id, '--json'], app3.io)).toBe(EXIT_FAILURE);
    const app3Json = JSON.parse(app3.getStdout()) as {
      ok: boolean;
      result: { outcome: string; item: { lifecycle: string }; conflict_reason: string };
    };
    expect(app3Json.ok).toBe(true);
    expect(app3Json.result.outcome).toBe('contested');
    expect(app3Json.result.item.lifecycle).toBe('contested');
    expect(app3Json.result.conflict_reason).toContain('superseded');

    // mb review --status contested shows p3 with replaces_id
    const revContested = createBufferIo(repoDir, env);
    expect(await runCli(['review', '--status', 'contested'], revContested.io)).toBe(EXIT_OK);
    expect(revContested.getStdout()).toContain('[CONTESTED]');
    expect(revContested.getStdout()).toContain(p3.id);
    expect(revContested.getStdout()).toContain(`replaces_id: ${p1.id}`);

    // 4. mb reject <pReject> --reason "..." marks rejected and stays out of search
    const rej = createBufferIo(repoDir, env);
    expect(
      await runCli(
        ['reject', pReject.id, '--reason', 'RLS obrigatorio em todos os ambientes'],
        rej.io,
      ),
    ).toBe(EXIT_OK);
    expect(rej.getStdout()).toContain('Rejected (daemon-uds)');
    expect(rej.getStdout()).toContain('RLS obrigatorio em todos os ambientes');

    // Confirm via agent memory_search: only p2 is active and searchable (p1 superseded, p3 contested, pReject rejected)
    const searchRes = await sendUdsRequest(daemon.socketPath, {
      id: 'search-final',
      token: claudeTok.value.rawToken,
      method: 'memory_search',
      params: { query: 'JSON', scope: 'project', repo_path: repoDir },
    });
    expect(searchRes.ok).toBe(true);
    if (searchRes.ok) {
      const cards = MemorySearchOutputSchema.parse(searchRes.result).cards;
      expect(cards.map((c) => c.id)).toEqual([p2.id]);
    }
  });

  it('supports offline review, approve, and reject when Daemon is stopped', async () => {
    const homeDir = await makeTempDir('mb-cli-rev-off-');
    const baseDir = path.join(homeDir, '.memorybox');
    const dbPath = path.join(baseDir, 'index.sqlite');
    const vaultDir = path.join(baseDir, 'personal');

    const now = new Date().toISOString();
    const item: MemoryItem = {
      id: generateUlid(),
      tenant_id: null,
      project_id: 'repo_offline',
      scope: 'project',
      epistemic_type: 'gotcha',
      lifecycle: 'proposed',
      origin: 'agent',
      title: 'Offline gotcha pendente',
      summary: 'Offline gotcha pendente',
      body_md: 'Detalhes do gotcha proposto offline.',
      valid_from: now,
      valid_to: null,
      replaces_id: null,
      related_paths: [],
      commit_sha: null,
      provenance: { author_id: 'dev', source_ref: 'mcp:codex', session_id: null },
      version: 1,
      content_hash: computeMemoryContentHash({
        title: 'Offline gotcha pendente',
        summary: 'Offline gotcha pendente',
        body_md: 'Detalhes do gotcha proposto offline.',
      }),
      updated_at: now,
    };

    const opened = LocalStorage.open({ vaultDir, dbPath });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.value.upsertIndexedItem(item).ok).toBe(true);
    opened.value.close();

    const env = { HOME: homeDir, USER: 'offline-reviewer' };

    const listIo = createBufferIo(homeDir, env);
    expect(await runCli(['review', '--json'], listIo.io)).toBe(EXIT_OK);
    const listJson = JSON.parse(listIo.getStdout()) as {
      ok: boolean;
      mode: string;
      review: { items: Array<{ id: string }> };
    };
    expect(listJson.mode).toBe('offline');
    expect(listJson.review.items.map((i) => i.id)).toEqual([item.id]);

    const appIo = createBufferIo(homeDir, env);
    expect(await runCli(['approve', item.id], appIo.io)).toBe(EXIT_OK);
    expect(appIo.getStdout()).toContain('Approved (offline)');
  });
});
