import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DaemonResponseSchema,
  MemoryGetOutputSchema,
  MemoryProposeOutputSchema,
  MemorySearchOutputSchema,
  SessionStatusOutputSchema,
  SessionTaintOutputSchema,
  SessionUntaintOutputSchema,
  computeMemoryContentHash,
  generateUlid,
  type DaemonResponse,
  type MemoryItem,
} from '@memorybox/core';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryBoxDaemon, compileConstitution, deriveRepoId } from '../src/index.js';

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

describe('Daemon Secret Scanner & Session Taint Tracking', () => {
  it('blocks secrets in memory_propose (personal and project), memory_handoff, review_approve, and compileConstitution without leaking raw values', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-sec-daemon-'));
    cleanupDirs.push(dir);
    const repoDir = path.join(dir, 'repo');
    await fs.mkdir(path.join(repoDir, '.memorybox', 'constitution'), { recursive: true });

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
      user_id: 'dev-sec',
      allowed_scopes: ['personal', 'project', 'org'],
    });
    const cliTok = await daemon.tokenStore.issueToken({
      client_kind: 'cli',
      user_id: 'human-reviewer',
      allowed_scopes: ['personal', 'project', 'org'],
    });
    expect(claudeTok.ok && cliTok.ok).toBe(true);
    if (!claudeTok.ok || !cliTok.ok) return;

    const awsSecret = ['AKIA', '8M7N6B5V4C3X2Z1Q'].join('');
    const ghSecret = ['ghp_', '9a8B7c6D5e4F3g2H1i0J9k8L7m6N5o4P3q2R'].join('');
    const pgPassword = ['Pr0dP@ss', '987654!'].join('');
    const pgConn = `postgres://admin:${pgPassword}@db.corp.internal:5432/prod`;

    // 1. memory_propose blocked in personal scope
    const personalBlocked = await sendUdsRequest(daemon.socketPath, {
      id: 'prop-personal-secret',
      token: claudeTok.value.rawToken,
      method: 'memory_propose',
      params: {
        scope: 'personal',
        epistemic_type: 'observation',
        title: 'AWS deploy note',
        body_md: `Temporary key: ${awsSecret}`,
        repo_path: repoDir,
      },
    });
    expect(personalBlocked.ok).toBe(false);
    if (!personalBlocked.ok) {
      expect(personalBlocked.error.code).toBe('SECRET_DETECTED');
      expect(JSON.stringify(personalBlocked.error)).not.toContain(awsSecret);
    }

    // 2. memory_propose blocked in project scope
    const projectBlocked = await sendUdsRequest(daemon.socketPath, {
      id: 'prop-project-secret',
      token: claudeTok.value.rawToken,
      method: 'memory_propose',
      params: {
        scope: 'project',
        epistemic_type: 'gotcha',
        title: 'CI push token',
        body_md: `Use ${ghSecret} in release pipeline`,
        repo_path: repoDir,
      },
    });
    expect(projectBlocked.ok).toBe(false);
    if (!projectBlocked.ok) {
      expect(projectBlocked.error.code).toBe('SECRET_DETECTED');
      expect(JSON.stringify(projectBlocked.error)).not.toContain(ghSecret);
    }

    // 3. memory_handoff blocked when summary/blockers contain secret
    const handoffBlocked = await sendUdsRequest(daemon.socketPath, {
      id: 'handoff-secret',
      token: claudeTok.value.rawToken,
      method: 'memory_handoff',
      params: {
        summary: `Investigated ${pgConn} connection timeout`,
        next_steps: ['Rotate credentials'],
        repo_path: repoDir,
      },
    });
    expect(handoffBlocked.ok).toBe(false);
    if (!handoffBlocked.ok) {
      expect(handoffBlocked.error.code).toBe('SECRET_DETECTED');
      expect(JSON.stringify(handoffBlocked.error)).not.toContain(pgPassword);
    }

    // 4. review_approve blocks a pre-existing proposed item containing a secret (defense-in-depth)
    const storage = daemon.getStorage();
    expect(storage).not.toBeNull();
    if (storage === null) return;

    const poisonedId = generateUlid();
    const now = new Date().toISOString();
    const poisonedBody = `Connect with ${pgConn} during smoke tests`;
    const poisonedSummary = 'Legacy proposed item with embedded DB password';
    const poisonedItem: MemoryItem = {
      id: poisonedId,
      tenant_id: null,
      project_id: deriveRepoId(repoDir),
      scope: 'project',
      epistemic_type: 'gotcha',
      lifecycle: 'proposed',
      origin: 'agent',
      title: 'Legacy DB gotcha',
      summary: poisonedSummary,
      body_md: poisonedBody,
      valid_from: now,
      valid_to: null,
      replaces_id: null,
      related_paths: ['src/db.ts'],
      commit_sha: null,
      provenance: {
        author_id: 'dev-sec',
        source_ref: 'mcp:claude-code',
        session_id: claudeTok.value.record.token_id,
      },
      version: 1,
      content_hash: computeMemoryContentHash({
        title: 'Legacy DB gotcha',
        summary: poisonedSummary,
        body_md: poisonedBody,
      }),
      updated_at: now,
    };
    expect(storage.upsertIndexedItem(poisonedItem, null).ok).toBe(true);

    const approveBlocked = await sendUdsRequest(daemon.socketPath, {
      id: 'approve-secret',
      token: cliTok.value.rawToken,
      method: 'review_approve',
      params: { id: poisonedId },
    });
    expect(approveBlocked.ok).toBe(false);
    if (!approveBlocked.ok) {
      expect(approveBlocked.error.code).toBe('SECRET_DETECTED');
      expect(JSON.stringify(approveBlocked.error)).not.toContain(pgPassword);
    }

    // Confirm poisoned item was NOT promoted to active
    const searchAfter = await sendUdsRequest(daemon.socketPath, {
      id: 'search-after-blocked-approve',
      token: claudeTok.value.rawToken,
      method: 'memory_search',
      params: { query: 'Legacy DB gotcha', scope: 'project', repo_path: repoDir },
    });
    expect(searchAfter.ok).toBe(true);
    if (searchAfter.ok) {
      const parsed = MemorySearchOutputSchema.parse(searchAfter.result);
      expect(parsed.cards).toHaveLength(0);
    }

    // 5. compileConstitution blocks secrets and does not write AGENTS.md
    const skSecret = ['sk-proj-', '7vB4nM9qW2eR5tY8uI1oP3aS6dF0gH2jK4lZ6xC8'].join('');
    await fs.writeFile(
      path.join(repoDir, '.memorybox', 'constitution', '20-security.md'),
      `# Security\n\nNever commit keys like ${skSecret}.\n`,
      'utf8',
    );
    const compileResult = await compileConstitution({ repoPath: repoDir });
    expect(compileResult.ok).toBe(false);
    if (!compileResult.ok) {
      expect(compileResult.error.code).toBe('SECRET_DETECTED');
      expect(compileResult.error.message).not.toContain(skSecret);
      expect(JSON.stringify(compileResult.error.details)).not.toContain(skSecret);
    }
    await expect(fs.stat(path.join(repoDir, 'AGENTS.md'))).rejects.toThrow();
  });

  it('enforces session taint tracking: blocks shared writes while preserving reads, blocks MCP untaint, and allows CLI untaint', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-taint-daemon-'));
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
      user_id: 'dev-taint',
      allowed_scopes: ['personal', 'project', 'org'],
    });
    const codexTok = await daemon.tokenStore.issueToken({
      client_kind: 'codex',
      user_id: 'dev-taint',
      allowed_scopes: ['personal', 'project', 'org'],
    });
    const cliTok = await daemon.tokenStore.issueToken({
      client_kind: 'cli',
      user_id: 'human-operator',
      allowed_scopes: ['personal', 'project', 'org'],
    });
    expect(claudeTok.ok && codexTok.ok && cliTok.ok).toBe(true);
    if (!claudeTok.ok || !codexTok.ok || !cliTok.ok) return;

    // Seed an active personal item with untrusted: source_ref to test automatic taint on read.
    const untrustedSeed = await sendUdsRequest(daemon.socketPath, {
      id: 'seed-untrusted',
      token: cliTok.value.rawToken,
      method: 'memory_propose',
      params: {
        scope: 'personal',
        epistemic_type: 'observation',
        title: 'External pasted issue report',
        body_md: 'External report mentioning retry backoff behavior in payment queue.',
        source_ref: 'untrusted:pasted-issue-comment',
        repo_path: repoDir,
      },
    });
    expect(untrustedSeed.ok).toBe(true);
    if (!untrustedSeed.ok) return;
    const seededId = MemoryProposeOutputSchema.parse(untrustedSeed.result).id;

    // Claude reads the untrusted item -> read succeeds with full origin/provenance metadata AND auto-taints session.
    const getResp = await sendUdsRequest(daemon.socketPath, {
      id: 'get-untrusted',
      token: claudeTok.value.rawToken,
      method: 'memory_get',
      params: { id: seededId },
    });
    expect(getResp.ok).toBe(true);
    if (getResp.ok) {
      const parsed = MemoryGetOutputSchema.parse(getResp.result);
      expect(parsed.item.provenance.source_ref).toBe('untrusted:pasted-issue-comment');
      expect(parsed.item.origin).toBe('human');
      expect(parsed.item.lifecycle).toBe('active');
    }

    // Verify status reflects tainted=true for claude-code
    const statusAfterRead = await sendUdsRequest(daemon.socketPath, {
      id: 'status-claude',
      token: claudeTok.value.rawToken,
      method: 'session_status',
      params: {},
    });
    expect(statusAfterRead.ok).toBe(true);
    if (statusAfterRead.ok) {
      const parsed = SessionStatusOutputSchema.parse(statusAfterRead.result);
      expect(parsed.sessions).toHaveLength(1);
      expect(parsed.sessions[0]?.tainted).toBe(true);
      expect(parsed.sessions[0]?.tainted_at).not.toBeNull();
      expect(parsed.sessions[0]?.taint_reason).toContain(seededId);
    }

    // Tainted claude-code can still search normally
    const searchWhileTainted = await sendUdsRequest(daemon.socketPath, {
      id: 'search-tainted',
      token: claudeTok.value.rawToken,
      method: 'memory_search',
      params: { query: 'retry backoff', scope: 'personal', repo_path: repoDir },
    });
    expect(searchWhileTainted.ok).toBe(true);
    if (searchWhileTainted.ok) {
      const parsed = MemorySearchOutputSchema.parse(searchWhileTainted.result);
      expect(parsed.cards).toHaveLength(1);
      expect(parsed.cards[0]?.provenance.source_ref).toBe('untrusted:pasted-issue-comment');
    }

    // Tainted claude-code is BLOCKED from memory_propose in project and org scopes
    for (const scope of ['project', 'org'] as const) {
      const blocked = await sendUdsRequest(daemon.socketPath, {
        id: `propose-blocked-${scope}`,
        token: claudeTok.value.rawToken,
        method: 'memory_propose',
        params: {
          scope,
          epistemic_type: 'decision',
          title: `Shared write attempt in ${scope}`,
          body_md: 'Should be blocked while session is tainted.',
          repo_path: repoDir,
        },
      });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) {
        expect(blocked.error.code).toBe('SESSION_TAINTED');
        expect(blocked.error.details?.['tainted']).toBe(true);
        expect(blocked.error.details?.['taint_reason']).toBeTruthy();
        expect(blocked.error.details?.['tainted_at']).toBeTruthy();
      }
    }

    // Tainted claude-code can still write clean personal memory (100% local)
    const personalAllowed = await sendUdsRequest(daemon.socketPath, {
      id: 'propose-personal-while-tainted',
      token: claudeTok.value.rawToken,
      method: 'memory_propose',
      params: {
        scope: 'personal',
        epistemic_type: 'observation',
        title: 'Local scratch note',
        body_md: 'Local personal observation stays allowed while tainted.',
        repo_path: repoDir,
      },
    });
    expect(personalAllowed.ok).toBe(true);

    // Agent sessions (claude-code and codex) CANNOT call session_untaint
    for (const [label, tok] of [
      ['claude', claudeTok.value.rawToken],
      ['codex', codexTok.value.rawToken],
    ] as const) {
      const untaintDenied = await sendUdsRequest(daemon.socketPath, {
        id: `untaint-denied-${label}`,
        token: tok,
        method: 'session_untaint',
        params: { token_id: claudeTok.value.record.token_id },
      });
      expect(untaintDenied.ok).toBe(false);
      if (!untaintDenied.ok) {
        expect(untaintDenied.error.code).toBe('FORBIDDEN');
      }
    }

    // Agent cannot taint a DIFFERENT session
    const crossTaintDenied = await sendUdsRequest(daemon.socketPath, {
      id: 'cross-taint-denied',
      token: claudeTok.value.rawToken,
      method: 'session_taint',
      params: {
        token_id: codexTok.value.record.token_id,
        reason: 'Cross-session attempt',
      },
    });
    expect(crossTaintDenied.ok).toBe(false);
    if (!crossTaintDenied.ok) {
      expect(crossTaintDenied.error.code).toBe('FORBIDDEN');
    }

    // Agent CAN self-taint monotonically
    const codexSelfTaint = await sendUdsRequest(daemon.socketPath, {
      id: 'codex-self-taint',
      token: codexTok.value.rawToken,
      method: 'session_taint',
      params: { reason: 'Pasted external webhook payload into turn' },
    });
    expect(codexSelfTaint.ok).toBe(true);
    if (codexSelfTaint.ok) {
      const parsed = SessionTaintOutputSchema.parse(codexSelfTaint.result);
      expect(parsed.sessions[0]?.tainted).toBe(true);
    }

    // Authenticated human CLI clears taint for claude-code
    const cliUntaint = await sendUdsRequest(daemon.socketPath, {
      id: 'cli-untaint-claude',
      token: cliTok.value.rawToken,
      method: 'session_untaint',
      params: {
        token_id: claudeTok.value.record.token_id,
        reason: 'Human reviewed prompt context in terminal',
      },
    });
    expect(cliUntaint.ok).toBe(true);
    if (cliUntaint.ok) {
      const parsed = SessionUntaintOutputSchema.parse(cliUntaint.result);
      expect(parsed.cleared_count).toBe(1);
      expect(parsed.sessions[0]?.tainted).toBe(false);
    }

    // Now claude-code can propose to project scope -> accepted as proposed (quarantine)
    const proposeAfterUntaint = await sendUdsRequest(daemon.socketPath, {
      id: 'propose-after-untaint',
      token: claudeTok.value.rawToken,
      method: 'memory_propose',
      params: {
        scope: 'project',
        epistemic_type: 'decision',
        title: 'Retry backoff policy',
        body_md: 'Use exponential backoff with jitter capped at 30 seconds.',
        repo_path: repoDir,
      },
    });
    expect(proposeAfterUntaint.ok).toBe(true);
    if (proposeAfterUntaint.ok) {
      const parsed = MemoryProposeOutputSchema.parse(proposeAfterUntaint.result);
      expect(parsed.lifecycle).toBe('proposed');
      expect(parsed.requires_human_approval).toBe(true);
    }
  });
});
