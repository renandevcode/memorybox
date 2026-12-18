import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { DaemonResponseSchema, type DaemonResponse } from '@memorybox/core';
import { afterEach, describe, expect, it } from 'vitest';
import { FileTokenStore, MemoryBoxDaemon } from '../src/index.js';

interface TestEnv {
  readonly dir: string;
  readonly vaultDir: string;
  readonly dbPath: string;
  readonly socketPath: string;
  readonly tokenStorePath: string;
  readonly daemon: MemoryBoxDaemon;
}

const cleanupDirs: string[] = [];
const activeDaemons: MemoryBoxDaemon[] = [];

async function createTestDaemon(options?: { maxFrameBytes?: number }): Promise<TestEnv> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-d-'));
  cleanupDirs.push(dir);
  const vaultDir = path.join(dir, 'personal');
  const dbPath = path.join(dir, 'index.sqlite');
  const socketPath = path.join(dir, 'run', 'd.sock');
  const tokenStorePath = path.join(dir, 'run', 'tokens.json');
  const daemon = new MemoryBoxDaemon({
    vaultDir,
    dbPath,
    socketPath,
    tokenStorePath,
    maxFrameBytes: options?.maxFrameBytes,
  });
  activeDaemons.push(daemon);
  return { dir, vaultDir, dbPath, socketPath, tokenStorePath, daemon };
}

function sendUdsLine(socketPath: string, rawLine: string): Promise<DaemonResponse> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buf = Buffer.alloc(0);
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.write(`${rawLine}\n`, 'utf8');
    });
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf(0x0a);
      if (idx !== -1) {
        const line = buf.subarray(0, idx).toString('utf8');
        socket.destroy();
        try {
          const parsed = DaemonResponseSchema.parse(JSON.parse(line) as unknown);
          resolve(parsed);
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

describe('MemoryBoxDaemon UDS lifecycle and token authentication', () => {
  it('binds UDS with 0600 permissions, cleans orphan socket, rejects duplicate active daemon, and stops cleanly', async () => {
    const env = await createTestDaemon();

    // Create a genuine stale/orphan Unix Domain Socket (bind then close server without unlink)
    await fs.mkdir(path.dirname(env.socketPath), { recursive: true, mode: 0o700 });
    const staleServer = net.createServer();
    await new Promise<void>((resolve, reject) => {
      staleServer.once('error', reject);
      staleServer.listen(env.socketPath, () => resolve());
    });
    // Force an orphan socket file on disk by copying/simulating crash behavior:
    // Close without letting Node unlink by binding a temp socket and renaming it into place.
    const orphanPath = path.join(path.dirname(env.socketPath), 'orphan.sock');
    await fs.rename(env.socketPath, orphanPath);
    await new Promise<void>((resolve) => staleServer.close(() => resolve()));
    await fs.rename(orphanPath, env.socketPath);

    const started = await env.daemon.start();
    expect(started.ok).toBe(true);

    // Verify 0600 permissions on socket and 0700 on run dir
    const sockStat = await fs.stat(env.socketPath);
    expect(sockStat.isSocket()).toBe(true);
    expect(sockStat.mode & 0o777).toBe(0o600);

    const runDirStat = await fs.stat(path.dirname(env.socketPath));
    expect(runDirStat.mode & 0o777).toBe(0o700);

    // A second daemon trying to bind the same live socket MUST fail with DAEMON_ALREADY_RUNNING (Invariant 1)
    const secondDaemon = new MemoryBoxDaemon({
      vaultDir: env.vaultDir,
      dbPath: env.dbPath,
      socketPath: env.socketPath,
      tokenStorePath: env.tokenStorePath,
    });
    const secondStart = await secondDaemon.start();
    expect(secondStart.ok).toBe(false);
    if (!secondStart.ok) {
      expect(secondStart.error.code).toBe('DAEMON_ALREADY_RUNNING');
    }

    // Clean shutdown removes socket file
    await env.daemon.stop();
    await expect(fs.stat(env.socketPath)).rejects.toThrow();
  });

  it('stores only hashed tokens in 0600 file and rejects missing, invalid, or revoked tokens', async () => {
    const env = await createTestDaemon();
    const started = await env.daemon.start();
    expect(started.ok).toBe(true);

    const issued = await env.daemon.tokenStore.issueToken({
      client_kind: 'claude-code',
      user_id: 'dev-1',
      allowed_scopes: ['personal'],
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;

    // Token file must be 0600 and never contain plaintext rawToken
    const tokenFileStat = await fs.stat(env.tokenStorePath);
    expect(tokenFileStat.mode & 0o777).toBe(0o600);
    const rawFileContent = await fs.readFile(env.tokenStorePath, 'utf8');
    expect(rawFileContent).not.toContain(issued.value.rawToken);

    // Valid token works
    const okHealth = await sendUdsLine(
      env.socketPath,
      JSON.stringify({ id: 'req-1', token: issued.value.rawToken, method: 'health' }),
    );
    expect(okHealth.ok).toBe(true);

    // Missing token -> UNAUTHORIZED
    const missingTok = await sendUdsLine(
      env.socketPath,
      JSON.stringify({ id: 'req-2', method: 'health' }),
    );
    expect(missingTok.ok).toBe(false);
    if (!missingTok.ok) {
      expect(missingTok.error.code).toBe('UNAUTHORIZED');
    }

    // Invalid token -> UNAUTHORIZED
    const invalidTok = await sendUdsLine(
      env.socketPath,
      JSON.stringify({ id: 'req-3', token: 'mb_tok_invalid_secret', method: 'health' }),
    );
    expect(invalidTok.ok).toBe(false);
    if (!invalidTok.ok) {
      expect(invalidTok.error.code).toBe('UNAUTHORIZED');
    }

    // Revoked token -> UNAUTHORIZED
    const revoked = await env.daemon.tokenStore.revokeToken(issued.value.record.token_id);
    expect(revoked.ok).toBe(true);
    const revokedRes = await sendUdsLine(
      env.socketPath,
      JSON.stringify({ id: 'req-4', token: issued.value.rawToken, method: 'health' }),
    );
    expect(revokedRes.ok).toBe(false);
    if (!revokedRes.ok) {
      expect(revokedRes.error.code).toBe('UNAUTHORIZED');
    }

    // FileTokenStore rejects insecure permissions (0644)
    await fs.chmod(env.tokenStorePath, 0o644);
    const store = new FileTokenStore(env.tokenStorePath);
    const insecureRead = await store.verifyToken(issued.value.rawToken);
    expect(insecureRead.ok).toBe(false);
    if (!insecureRead.ok) {
      expect(insecureRead.error.code).toBe('TOKEN_STORE_ERROR');
    }
  });

  it('blocks scope escalation, origin/lifecycle spoofing, agent impersonation, and oversized frames', async () => {
    const env = await createTestDaemon({ maxFrameBytes: 4096 });
    const started = await env.daemon.start();
    expect(started.ok).toBe(true);

    const issued = await env.daemon.tokenStore.issueToken({
      client_kind: 'claude-code',
      user_id: 'dev-1',
      allowed_scopes: ['personal'],
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;
    const token = issued.value.rawToken;

    // 1. Scope escalation on memory_search (session only allows 'personal')
    const searchEscalation = await sendUdsLine(
      env.socketPath,
      JSON.stringify({
        id: 'esc-1',
        token,
        method: 'memory_search',
        params: { query: 'arquitetura', scope: 'project' },
      }),
    );
    expect(searchEscalation.ok).toBe(false);
    if (!searchEscalation.ok) {
      expect(searchEscalation.error.code).toBe('SCOPE_VIOLATION');
    }

    // 2. Scope escalation on memory_propose
    const writeEscalation = await sendUdsLine(
      env.socketPath,
      JSON.stringify({
        id: 'esc-2',
        token,
        method: 'memory_propose',
        params: {
          scope: 'project',
          epistemic_type: 'decision',
          title: 'Escalar escopo',
          body_md: 'Tentativa nao autorizada',
        },
      }),
    );
    expect(writeEscalation.ok).toBe(false);
    if (!writeEscalation.ok) {
      expect(writeEscalation.error.code).toBe('SCOPE_VIOLATION');
    }

    // 3. Attempting to inject origin='human' or lifecycle='active' into memory_propose
    const originSpoof = await sendUdsLine(
      env.socketPath,
      JSON.stringify({
        id: 'esc-3',
        token,
        method: 'memory_propose',
        params: {
          scope: 'personal',
          epistemic_type: 'decision',
          title: 'Spoof origin',
          body_md: 'Tentativa de forjar origin',
          origin: 'human',
          lifecycle: 'active',
        },
      }),
    );
    expect(originSpoof.ok).toBe(false);
    if (!originSpoof.ok) {
      expect(originSpoof.error.code).toBe('INVALID_REQUEST');
    }

    // 4. claude-code token impersonating codex in context_bootstrap
    const impersonation = await sendUdsLine(
      env.socketPath,
      JSON.stringify({
        id: 'esc-4',
        token,
        method: 'context_bootstrap',
        params: {
          repo_path: env.dir,
          agent: 'codex',
        },
      }),
    );
    expect(impersonation.ok).toBe(false);
    if (!impersonation.ok) {
      expect(impersonation.error.code).toBe('IDENTITY_MISMATCH');
    }

    // 5. Frame larger than maxFrameBytes is rejected cleanly without crashing daemon
    const oversizedPayload = JSON.stringify({
      id: 'big-1',
      token,
      method: 'memory_propose',
      params: {
        scope: 'personal',
        epistemic_type: 'observation',
        title: 'Too big',
        body_md: 'x'.repeat(5000),
      },
    });
    const bigRes = await sendUdsLine(env.socketPath, oversizedPayload);
    expect(bigRes.ok).toBe(false);
    if (!bigRes.ok) {
      expect(bigRes.error.code).toBe('INVALID_REQUEST');
    }

    // Daemon stays healthy after oversized frame
    const stillAlive = await sendUdsLine(
      env.socketPath,
      JSON.stringify({ id: 'ok-after-big', token, method: 'health' }),
    );
    expect(stillAlive.ok).toBe(true);
  });
});
