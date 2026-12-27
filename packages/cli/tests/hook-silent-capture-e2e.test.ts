import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { MemoryBoxDaemon, deriveRepoId } from '@memorybox/daemon';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EXIT_OK,
  callDaemonContextCompile,
  callDaemonReviewApprove,
  resolveClientTokenPath,
  runHookCommand,
} from '../src/index.js';

const tempDirs: string[] = [];
const activeDaemons: MemoryBoxDaemon[] = [];
const MARKER = 'zetaquorum7731';
const DECISION = `Decisão: o marcador ${MARKER} governa a fila de captura silenciosa do projeto.`;

afterEach(async () => {
  while (activeDaemons.length > 0) {
    await activeDaemons.pop()?.stop();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('silent capture end to end (Stop hook → UDS → daemon worker → ContextCompileEngine → approval)', () => {
  it('keeps a captured item out of compile until a human approves it, then it appears', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-silent-e2e-'));
    tempDirs.push(dir);
    const baseDir = path.join(dir, 'memorybox');
    const runDir = path.join(baseDir, 'run');
    const repoDir = path.join(dir, 'repo');
    await fs.mkdir(runDir, { recursive: true });
    // The hook only captures in Git repos or repos with a .memorybox marker directory.
    await fs.mkdir(path.join(repoDir, '.memorybox'), { recursive: true });

    const socketPath = path.join(runDir, 'daemon.sock');
    const daemon = new MemoryBoxDaemon({
      vaultDir: path.join(baseDir, 'personal'),
      dbPath: path.join(baseDir, 'index.sqlite'),
      socketPath,
      tokenStorePath: path.join(runDir, 'tokens.json'),
    });
    activeDaemons.push(daemon);
    expect((await daemon.start()).ok).toBe(true);

    const cli = await daemon.tokenStore.issueToken({
      client_kind: 'cli',
      user_id: 'renan',
      allowed_scopes: ['personal', 'project'],
    });
    const agent = await daemon.tokenStore.issueToken({
      client_kind: 'claude-code',
      user_id: 'renan',
      allowed_scopes: ['personal', 'project'],
    });
    expect(cli.ok && agent.ok).toBe(true);
    if (!cli.ok || !agent.ok) return;
    await fs.writeFile(resolveClientTokenPath(runDir, 'cli'), `${cli.value.rawToken}\n`, {
      mode: 0o600,
    });

    const compileFor = async (query: string) => {
      const res = await callDaemonContextCompile(socketPath, agent.value.rawToken, {
        repo_path: repoDir,
        task_summary: 'captura silenciosa do projeto',
        // `query` feeds the lexical (BM25) retrieval that selects relevant active items.
        query,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error(res.error.message);
      return res.value;
    };

    // Session end: the Stop hook reads the transcript and enqueues. It must return quickly and OK.
    const transcriptPath = path.join(dir, 'session.jsonl');
    await fs.writeFile(
      transcriptPath,
      `${JSON.stringify({ type: 'user', message: { content: 'como funciona a captura?' } })}\n${JSON.stringify(
        { type: 'assistant', message: { content: [{ type: 'text', text: DECISION }] } },
      )}\n`,
      'utf8',
    );
    const code = await runHookCommand(
      ['stop', '--agent', 'claude-code', '--base-dir', baseDir, '--repo', repoDir],
      {
        cwd: repoDir,
        env: { HOME: dir },
        stdout: () => {},
        stderr: () => {},
        readStdin: async () =>
          JSON.stringify({
            cwd: repoDir,
            transcript_path: transcriptPath,
            stop_hook_active: false,
          }),
      },
    );
    expect(code).toBe(EXIT_OK);

    // Background worker finishes; the hook never waited on it.
    await daemon.whenCaptureIdle();

    const storage = daemon.getStorage();
    if (storage === null) throw new Error('storage not available');
    const projectId = deriveRepoId(repoDir);
    const listed = storage.listCaptureDedupCandidates({ tenantId: null, projectId, limit: 100 });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    const proposal = listed.value.find((item) => item.body_md.includes(MARKER));
    expect(proposal?.lifecycle).toBe('proposed');
    if (proposal === undefined) return;

    // SEC-002 end to end: the full compile engine does not see the proposal before approval.
    const before = await compileFor(`${MARKER} fila de captura silenciosa`);
    expect(before.briefing.includes(MARKER)).toBe(false);
    expect(before.fact_ids).not.toContain(proposal.id);

    // Human approval (CLI channel) promotes it to active.
    const approved = await callDaemonReviewApprove(socketPath, cli.value.rawToken, {
      id: proposal.id,
      reason: 'revisado no teste',
    });
    expect(approved.ok).toBe(true);

    // After approval the same compile now includes it.
    const after = await compileFor(`${MARKER} fila de captura silenciosa`);
    expect(after.briefing.includes(MARKER)).toBe(true);
    expect(after.fact_ids).toContain(proposal.id);
  });
});
