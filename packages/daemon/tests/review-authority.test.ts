import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ContextBootstrapOutputSchema,
  DaemonResponseSchema,
  MemoryProposeOutputSchema,
  MemorySearchOutputSchema,
  ReviewApproveOutputSchema,
  ReviewListOutputSchema,
  ReviewRejectOutputSchema,
  type DaemonResponse,
} from '@memorybox/core';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryBoxDaemon } from '../src/index.js';

const cleanupDirs: string[] = [];
const activeDaemons: MemoryBoxDaemon[] = [];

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

describe('Daemon review authority boundary and quarantine UDS flow', () => {
  it('blocks claude-code and codex from calling review_list, review_approve, and review_reject (Invariant 4)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-rev-auth-'));
    cleanupDirs.push(dir);
    const repoDir = path.join(dir, 'repo');
    await fs.mkdir(repoDir, { recursive: true });

    const daemon = new MemoryBoxDaemon({
      vaultDir: path.join(dir, 'personal'),
      dbPath: path.join(dir, 'index.sqlite'),
      socketPath: path.join(dir, 'run', 'd.sock'),
      tokenStorePath: path.join(dir, 'run', 'tokens.json'),
    });
    activeDaemons.push(daemon);
    expect((await daemon.start()).ok).toBe(true);

    const claudeTok = await daemon.tokenStore.issueToken({
      client_kind: 'claude-code',
      user_id: 'dev-auth',
      allowed_scopes: ['personal', 'project'],
    });
    const codexTok = await daemon.tokenStore.issueToken({
      client_kind: 'codex',
      user_id: 'dev-auth',
      allowed_scopes: ['personal', 'project'],
    });
    expect(claudeTok.ok && codexTok.ok).toBe(true);
    if (!claudeTok.ok || !codexTok.ok) return;

    // Agent proposes an item into project quarantine
    const proposeRes = await sendUdsRequest(daemon.socketPath, {
      id: 'prop-1',
      token: claudeTok.value.rawToken,
      method: 'memory_propose',
      params: {
        scope: 'project',
        epistemic_type: 'decision',
        title: 'Usar Fastify no Sync Hub',
        body_md: 'Fastify garante validacao deterministica e baixa latencia.',
        repo_path: repoDir,
      },
    });
    expect(proposeRes.ok).toBe(true);
    if (!proposeRes.ok) return;
    const proposed = MemoryProposeOutputSchema.parse(proposeRes.result);
    expect(proposed.lifecycle).toBe('proposed');
    expect(proposed.requires_human_approval).toBe(true);

    // Neither claude-code nor codex can invoke any review method
    for (const [label, token] of [
      ['claude-code', claudeTok.value.rawToken],
      ['codex', codexTok.value.rawToken],
    ] as const) {
      const listRes = await sendUdsRequest(daemon.socketPath, {
        id: `list-${label}`,
        token,
        method: 'review_list',
        params: {},
      });
      expect(listRes.ok).toBe(false);
      if (!listRes.ok) {
        expect(listRes.error.code).toBe('FORBIDDEN');
      }

      const approveRes = await sendUdsRequest(daemon.socketPath, {
        id: `approve-${label}`,
        token,
        method: 'review_approve',
        params: { id: proposed.id },
      });
      expect(approveRes.ok).toBe(false);
      if (!approveRes.ok) {
        expect(approveRes.error.code).toBe('FORBIDDEN');
      }

      const rejectRes = await sendUdsRequest(daemon.socketPath, {
        id: `reject-${label}`,
        token,
        method: 'review_reject',
        params: { id: proposed.id, reason: 'self-reject' },
      });
      expect(rejectRes.ok).toBe(false);
      if (!rejectRes.ok) {
        expect(rejectRes.error.code).toBe('FORBIDDEN');
      }
    }
  });

  it('executes full propose -> review_list -> review_approve (with replaces_id + conflict) -> memory_search & contested_alerts', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-rev-flow-'));
    cleanupDirs.push(dir);
    const repoDir = path.join(dir, 'repo');
    await fs.mkdir(repoDir, { recursive: true });

    const daemon = new MemoryBoxDaemon({
      vaultDir: path.join(dir, 'personal'),
      dbPath: path.join(dir, 'index.sqlite'),
      socketPath: path.join(dir, 'run', 'd.sock'),
      tokenStorePath: path.join(dir, 'run', 'tokens.json'),
    });
    activeDaemons.push(daemon);
    expect((await daemon.start()).ok).toBe(true);

    const claudeTok = await daemon.tokenStore.issueToken({
      client_kind: 'claude-code',
      user_id: 'dev-flow',
      allowed_scopes: ['personal', 'project'],
    });
    const codexTok = await daemon.tokenStore.issueToken({
      client_kind: 'codex',
      user_id: 'dev-flow',
      allowed_scopes: ['personal', 'project'],
    });
    const cliTok = await daemon.tokenStore.issueToken({
      client_kind: 'cli',
      user_id: 'human-reviewer',
      allowed_scopes: ['personal', 'project'],
    });
    expect(claudeTok.ok && codexTok.ok && cliTok.ok).toBe(true);
    if (!claudeTok.ok || !codexTok.ok || !cliTok.ok) return;

    // 1. Agent proposes v1 -> invisible in codex memory_search
    const p1Res = await sendUdsRequest(daemon.socketPath, {
      id: 'p1',
      token: claudeTok.value.rawToken,
      method: 'memory_propose',
      params: {
        scope: 'project',
        epistemic_type: 'decision',
        title: 'Politica de retry v1',
        body_md: 'Retentar operacoes de sync 3 vezes com backoff linear.',
        repo_path: repoDir,
      },
    });
    expect(p1Res.ok).toBe(true);
    if (!p1Res.ok) return;
    const p1 = MemoryProposeOutputSchema.parse(p1Res.result);

    const searchBefore = await sendUdsRequest(daemon.socketPath, {
      id: 's0',
      token: codexTok.value.rawToken,
      method: 'memory_search',
      params: { query: 'backoff', scope: 'project', repo_path: repoDir },
    });
    expect(searchBefore.ok).toBe(true);
    if (searchBefore.ok) {
      expect(MemorySearchOutputSchema.parse(searchBefore.result).cards).toHaveLength(0);
    }

    // 2. CLI reviews and approves p1 -> codex search immediately finds p1
    const list1Res = await sendUdsRequest(daemon.socketPath, {
      id: 'l1',
      token: cliTok.value.rawToken,
      method: 'review_list',
      params: { repo_path: repoDir },
    });
    expect(list1Res.ok).toBe(true);
    if (list1Res.ok) {
      const list1 = ReviewListOutputSchema.parse(list1Res.result);
      expect(list1.items.map((i) => i.id)).toEqual([p1.id]);
    }

    const app1Res = await sendUdsRequest(daemon.socketPath, {
      id: 'a1',
      token: cliTok.value.rawToken,
      method: 'review_approve',
      params: { id: p1.id, reason: 'ADR inicial aprovada' },
    });
    expect(app1Res.ok).toBe(true);
    if (!app1Res.ok) return;
    const app1 = ReviewApproveOutputSchema.parse(app1Res.result);
    expect(app1.outcome).toBe('approved');
    expect(app1.item.lifecycle).toBe('active');

    const searchAfterP1 = await sendUdsRequest(daemon.socketPath, {
      id: 's1',
      token: codexTok.value.rawToken,
      method: 'memory_search',
      params: { query: 'backoff', scope: 'project', repo_path: repoDir },
    });
    expect(searchAfterP1.ok).toBe(true);
    if (searchAfterP1.ok) {
      expect(MemorySearchOutputSchema.parse(searchAfterP1.result).cards.map((c) => c.id)).toEqual([
        p1.id,
      ]);
    }

    // 3. Two concurrent agent proposals both replace p1
    const p2Res = await sendUdsRequest(daemon.socketPath, {
      id: 'p2',
      token: claudeTok.value.rawToken,
      method: 'memory_propose',
      params: {
        scope: 'project',
        epistemic_type: 'decision',
        title: 'Politica de retry v2 exponencial',
        body_md: 'Retentar operacoes de sync 5 vezes com backoff exponencial.',
        replaces_id: p1.id,
        repo_path: repoDir,
      },
    });
    const p3Res = await sendUdsRequest(daemon.socketPath, {
      id: 'p3',
      token: codexTok.value.rawToken,
      method: 'memory_propose',
      params: {
        scope: 'project',
        epistemic_type: 'decision',
        title: 'Politica de retry v2 jitter',
        body_md: 'Retentar operacoes de sync com backoff exponencial e jitter.',
        replaces_id: p1.id,
        repo_path: repoDir,
      },
    });
    expect(p2Res.ok && p3Res.ok).toBe(true);
    if (!p2Res.ok || !p3Res.ok) return;
    const p2 = MemoryProposeOutputSchema.parse(p2Res.result);
    const p3 = MemoryProposeOutputSchema.parse(p3Res.result);

    // Approve p2 -> supersedes p1
    const app2Res = await sendUdsRequest(daemon.socketPath, {
      id: 'a2',
      token: cliTok.value.rawToken,
      method: 'review_approve',
      params: { id: p2.id },
    });
    expect(app2Res.ok).toBe(true);
    if (!app2Res.ok) return;
    const app2 = ReviewApproveOutputSchema.parse(app2Res.result);
    expect(app2.outcome).toBe('approved');
    expect(app2.superseded_item?.id).toBe(p1.id);
    expect(app2.superseded_item?.lifecycle).toBe('superseded');

    // Approve p3 -> p1 is already superseded -> becomes contested
    const app3Res = await sendUdsRequest(daemon.socketPath, {
      id: 'a3',
      token: cliTok.value.rawToken,
      method: 'review_approve',
      params: { id: p3.id },
    });
    expect(app3Res.ok).toBe(true);
    if (!app3Res.ok) return;
    const app3 = ReviewApproveOutputSchema.parse(app3Res.result);
    expect(app3.outcome).toBe('contested');
    expect(app3.item.lifecycle).toBe('contested');
    expect(app3.superseded_item).toBeNull();

    // context_bootstrap surfaces contested alert for p3 while search returns only p2
    const bootstrapRes = await sendUdsRequest(daemon.socketPath, {
      id: 'boot-1',
      token: codexTok.value.rawToken,
      method: 'context_bootstrap',
      params: { repo_path: repoDir, agent: 'codex' },
    });
    expect(bootstrapRes.ok).toBe(true);
    if (bootstrapRes.ok) {
      const boot = ContextBootstrapOutputSchema.parse(bootstrapRes.result);
      expect(boot.contested_alerts.some((line) => line.includes(p3.id))).toBe(true);
    }

    const searchAfterP2P3 = await sendUdsRequest(daemon.socketPath, {
      id: 's2',
      token: codexTok.value.rawToken,
      method: 'memory_search',
      params: { query: 'backoff', scope: 'project', repo_path: repoDir },
    });
    expect(searchAfterP2P3.ok).toBe(true);
    if (searchAfterP2P3.ok) {
      expect(MemorySearchOutputSchema.parse(searchAfterP2P3.result).cards.map((c) => c.id)).toEqual(
        [p2.id],
      );
    }

    // Reject contested p3 via CLI token -> rejected and alert disappears
    const rej3Res = await sendUdsRequest(daemon.socketPath, {
      id: 'r3',
      token: cliTok.value.rawToken,
      method: 'review_reject',
      params: { id: p3.id, reason: 'Ja coberto por p2' },
    });
    expect(rej3Res.ok).toBe(true);
    if (rej3Res.ok) {
      const rej3 = ReviewRejectOutputSchema.parse(rej3Res.result);
      expect(rej3.item.lifecycle).toBe('rejected');
      expect(rej3.audit_event.reason).toBe('Ja coberto por p2');
    }
  });
});
