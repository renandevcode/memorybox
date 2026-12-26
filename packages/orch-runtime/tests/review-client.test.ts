import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ForbiddenSandboxEnvError,
  MemoryBoxReviewClient,
  buildExecutorSandboxCommand,
  resolveMemoryBoxReviewConfig,
  runOrchDoctor,
} from '../src/index.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('v2.2.9 MemoryBoxReviewClient, doctor probe, and sandbox isolation', () => {
  it('resolveMemoryBoxReviewConfig reads only ORCH_REVIEW_TOKEN and never falls back to ORCH_CONTEXT_TOKEN', () => {
    const withoutReview = resolveMemoryBoxReviewConfig({
      ORCH_CONTEXT_TOKEN: 'mb_tok_context_only',
      MEMORYBOX_TOKEN: 'mb_tok_legacy_only',
      ORCH_EVENTS_TOKEN: 'mb_tok_events_only',
    });
    expect(withoutReview.token).toBeUndefined();

    const withReview = resolveMemoryBoxReviewConfig({
      ORCH_REVIEW_TOKEN: 'mb_tok_review_dedicated',
      MEMORYBOX_SOCKET_PATH: '/tmp/custom-mb.sock',
    });
    expect(withReview.token).toBe('mb_tok_review_dedicated');
    expect(withReview.socketPath).toBe('/tmp/custom-mb.sock');
  });

  it('refuses to pass ORCH_REVIEW_TOKEN into bwrap executor sandbox (SEC-004)', () => {
    const baseDir = createTempDir('mb-review-sbx-');
    const worktreeDir = path.join(baseDir, 'wt');
    const emptyRoDir = path.join(baseDir, 'empty');
    fs.mkdirSync(worktreeDir, { recursive: true });
    fs.mkdirSync(emptyRoDir, { recursive: true });

    expect(() =>
      buildExecutorSandboxCommand({
        worktreeDir,
        emptyRoDir,
        command: ['/usr/bin/env'],
        allowlistedEnv: { ORCH_REVIEW_TOKEN: 'mb_tok_secret_review' },
      }),
    ).toThrow(ForbiddenSandboxEnvError);
  });

  it('speaks NDJSON over UDS for listPendingReview, approveItem, rejectItem, and maps already_resolved idempotently', async () => {
    const baseDir = createTempDir('mb-review-uds-');
    const socketPath = path.join(baseDir, 'daemon.sock');
    const receivedRequests: Array<Record<string, unknown>> = [];

    const server = net.createServer((conn) => {
      let buf = '';
      conn.setEncoding('utf8');
      conn.on('data', (chunk: string) => {
        buf += chunk;
        const nl = buf.indexOf('\n');
        if (nl === -1) return;
        const req = JSON.parse(buf.slice(0, nl)) as {
          id: string;
          method: string;
          token: string;
          params: Record<string, unknown>;
        };
        receivedRequests.push(req);

        if (req.method === 'review_list') {
          conn.end(
            `${JSON.stringify({
              id: req.id,
              ok: true,
              result: {
                as_of: '2026-12-26T12:00:00.000Z',
                items: [
                  {
                    id: '01MAS000000000000000000001',
                    scope: 'project',
                    epistemic_type: 'decision',
                    lifecycle: 'proposed',
                    origin: 'agent',
                    title: 'Use pipe delimiter',
                    summary: 'Always use | in CSV exports.',
                    replaces_id: null,
                    related_paths: ['opslog/exporter.py'],
                    project_id: 'repo_demo',
                    provenance: { author_id: 'claude-code', source_ref: 'mcp:propose' },
                    updated_at: '2026-12-26T11:55:00.000Z',
                  },
                ],
              },
            })}\n`,
          );
          return;
        }

        if (req.method === 'review_approve' && req.params['id'] === '01MAS000000000000000000001') {
          conn.end(
            `${JSON.stringify({
              id: req.id,
              ok: true,
              result: {
                outcome: 'approved',
                item: { lifecycle: 'active' },
              },
            })}\n`,
          );
          return;
        }

        if (req.method === 'review_approve' && req.params['id'] === '01MAS000000000000000000002') {
          conn.end(
            `${JSON.stringify({
              id: req.id,
              ok: false,
              error: {
                code: 'INVALID_LIFECYCLE_TRANSITION',
                message: 'Cannot approve memory item in lifecycle "active"',
              },
            })}\n`,
          );
          return;
        }

        if (req.method === 'review_reject') {
          conn.end(
            `${JSON.stringify({
              id: req.id,
              ok: true,
              result: {
                item: { lifecycle: 'rejected' },
              },
            })}\n`,
          );
          return;
        }

        conn.end(
          `${JSON.stringify({
            id: req.id,
            ok: false,
            error: { code: 'UNKNOWN_METHOD', message: 'unexpected' },
          })}\n`,
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    try {
      const client = new MemoryBoxReviewClient({
        socketPath,
        token: 'mb_tok_telegram_hitl_test',
      });

      const pending = await client.listPendingReview({ limit: 10 });
      expect(pending).toHaveLength(1);
      expect(pending[0]?.id).toBe('01MAS000000000000000000001');
      expect(pending[0]?.scope).toBe('project');

      const approved = await client.approveItem({
        id: '01MAS000000000000000000001',
        approvedBy: 'telegram:555123',
        humanMessageId: '8801',
      });
      expect(approved.status).toBe('approved');
      expect(approved.lifecycle).toBe('active');

      const alreadyResolved = await client.approveItem({
        id: '01MAS000000000000000000002',
        approvedBy: 'telegram:555123',
        humanMessageId: '8802',
      });
      expect(alreadyResolved.status).toBe('already_resolved');

      const rejected = await client.rejectItem({
        id: '01MAS000000000000000000003',
        approvedBy: 'telegram:555123',
        humanMessageId: '8803',
        reason: 'Not needed',
      });
      expect(rejected.status).toBe('rejected');

      expect(receivedRequests.every((r) => r['token'] === 'mb_tok_telegram_hitl_test')).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('orch doctor probes ORCH_REVIEW_TOKEN from ~/.orchestrator/.env without ever leaking its value', async () => {
    const baseDir = createTempDir('mb-doctor-review-');
    const orchHome = path.join(baseDir, '.orchestrator');
    const sockPath = path.join(baseDir, 'daemon.sock');
    fs.mkdirSync(orchHome, { recursive: true });

    const secretReviewToken = 'mb_tok_super_secret_review_987654321';
    fs.writeFileSync(
      path.join(orchHome, '.env'),
      `ORCH_CONTEXT_TOKEN=mb_tok_ctx_123456\nORCH_REVIEW_TOKEN=${secretReviewToken}\n`,
      { mode: 0o600 },
    );

    const server = net.createServer((conn) => conn.end());
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));

    try {
      const report = await runOrchDoctor({
        orchestratorHome: orchHome,
        homeDir: baseDir,
        socketPath: sockPath,
        env: {},
        probeBwrap: () => ({ available: false, reason: 'mocked' }),
      });

      const reviewCheck = report.checks.find((c) => c.id === 'memorybox_review_token');
      expect(reviewCheck).toBeDefined();
      expect(reviewCheck?.status).toBe('pass');
      expect(JSON.stringify(report)).not.toContain(secretReviewToken);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
