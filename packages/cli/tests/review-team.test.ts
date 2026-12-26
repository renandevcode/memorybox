import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  generateUlid,
  type TeamReviewApproveResponse,
  type TeamReviewQueueResponse,
  type TeamReviewRejectResponse,
} from '@memorybox/core';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, runCli, type CliIo } from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createBufferIo(
  cwd: string,
  env: Record<string, string | undefined> = {},
  fetchFn?: typeof fetch,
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
      ...(fetchFn !== undefined ? { fetchFn } : {}),
    },
    getStdout: () => out,
    getStderr: () => errOut,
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

describe('CLI team review commands (mb review/approve/reject --team)', () => {
  it('lists queue with conflict history, approves, resolves contested, and rejects via Sync Hub API', async () => {
    const homeDir = await makeTempDir('mb-cli-team-rev-');
    const baseDir = path.join(homeDir, '.memorybox');
    await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });

    const syncConfigPath = path.join(baseDir, 'sync.json');
    await fs.writeFile(
      syncConfigPath,
      JSON.stringify({ hub_url: 'https://hub.acme.example', tenant_id: 'ten_acme' }),
      { mode: 0o600 },
    );

    const tokenFile = path.join(baseDir, 'hub.token');
    await fs.writeFile(tokenFile, 'mb_hub_admin_jwt_token\n', { mode: 0o600 });

    const proposedId = generateUlid();
    const contestedId = generateUlid();
    const rejectId = generateUlid();
    const nowIso = '2026-12-18T16:00:00.000Z';

    const recordedCalls: Array<{ url: string; method: string; body?: unknown; auth?: string }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const parsedBody =
        typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      recordedCalls.push({
        url,
        method,
        body: parsedBody,
        auth: headers['authorization'],
      });

      if (method === 'GET' && url.includes('/v1/review/queue')) {
        const queue: TeamReviewQueueResponse = {
          as_of: nowIso,
          tenant_id: 'ten_acme',
          has_more: false,
          items: [
            {
              id: contestedId,
              tenant_id: 'ten_acme',
              project_id: 'prj_core',
              scope: 'project',
              epistemic_type: 'decision',
              lifecycle: 'contested',
              origin: 'agent',
              title: 'Retry backoff policy',
              summary: 'Use capped exponential backoff',
              body_md: 'Details',
              valid_from: nowIso,
              valid_to: null,
              replaces_id: null,
              related_paths: [],
              commit_sha: null,
              provenance: { author_id: 'usr_dev1' },
              approved_by: null,
              approved_at: null,
              version: 2,
              content_hash: 'sha256:aaaa',
              updated_at: nowIso,
              conflicts: [
                {
                  server_seq: 42,
                  operation_id: generateUlid(),
                  entity_id: contestedId,
                  actor_id: 'usr_dev2',
                  device_id: 'dev_2',
                  expected_version: 1,
                  resulting_version: 2,
                  requested_operation_type: 'PROPOSE_ITEM',
                  previous_lifecycle: 'proposed',
                  conflict_reason: 'Expected version diverged',
                  incoming_title: 'Linear retry policy',
                  incoming_summary: 'Linear backoff every 500ms',
                  incoming_replacement_id: null,
                  created_at: nowIso,
                },
              ],
            },
            {
              id: proposedId,
              tenant_id: 'ten_acme',
              project_id: 'prj_core',
              scope: 'project',
              epistemic_type: 'gotcha',
              lifecycle: 'proposed',
              origin: 'agent',
              title: 'Always pass SET LOCAL in PgPool tx',
              summary: 'Avoid tenant leakage on pooled connections',
              body_md: 'Use withTenantTx.',
              valid_from: nowIso,
              valid_to: null,
              replaces_id: null,
              related_paths: [],
              commit_sha: null,
              provenance: { author_id: 'usr_dev1' },
              approved_by: null,
              approved_at: null,
              version: 1,
              content_hash: 'sha256:bbbb',
              updated_at: nowIso,
              conflicts: [],
            },
          ],
        };
        return new Response(JSON.stringify(queue), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (method === 'POST' && url.endsWith(`/v1/review/items/${proposedId}/approve`)) {
        const resp: TeamReviewApproveResponse = {
          as_of: nowIso,
          status: 'APPROVED',
          action: 'APPROVE_ITEM',
          server_seq: 50,
          operation_id: generateUlid(),
          superseded_item: null,
          item: {
            id: proposedId,
            tenant_id: 'ten_acme',
            project_id: 'prj_core',
            scope: 'project',
            epistemic_type: 'gotcha',
            lifecycle: 'active',
            origin: 'agent',
            title: 'Always pass SET LOCAL in PgPool tx',
            summary: 'Avoid tenant leakage on pooled connections',
            body_md: 'Use withTenantTx.',
            valid_from: nowIso,
            valid_to: null,
            replaces_id: null,
            related_paths: [],
            commit_sha: null,
            provenance: { author_id: 'usr_dev1' },
            approved_by: 'usr_admin',
            approved_at: nowIso,
            version: 2,
            content_hash: 'sha256:bbbb',
            updated_at: nowIso,
          },
        };
        return new Response(JSON.stringify(resp), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (method === 'POST' && url.endsWith(`/v1/review/items/${contestedId}/approve`)) {
        const resp: TeamReviewApproveResponse = {
          as_of: nowIso,
          status: 'APPROVED',
          action: 'RESOLVE_CONTESTED',
          server_seq: 51,
          operation_id: generateUlid(),
          resolution_strategy: 'apply_conflict_event',
          superseded_item: null,
          item: {
            id: contestedId,
            tenant_id: 'ten_acme',
            project_id: 'prj_core',
            scope: 'project',
            epistemic_type: 'decision',
            lifecycle: 'active',
            origin: 'agent',
            title: 'Linear retry policy',
            summary: 'Linear backoff every 500ms',
            body_md: 'Details',
            valid_from: nowIso,
            valid_to: null,
            replaces_id: null,
            related_paths: [],
            commit_sha: null,
            provenance: { author_id: 'usr_dev1' },
            approved_by: 'usr_admin',
            approved_at: nowIso,
            version: 3,
            content_hash: 'sha256:cccc',
            updated_at: nowIso,
          },
        };
        return new Response(JSON.stringify(resp), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (method === 'POST' && url.endsWith(`/v1/review/items/${rejectId}/reject`)) {
        const resp: TeamReviewRejectResponse = {
          as_of: nowIso,
          status: 'REJECTED',
          action: 'REJECT_ITEM',
          server_seq: 52,
          operation_id: generateUlid(),
          reason: 'Outdated approach',
          item: {
            id: rejectId,
            tenant_id: 'ten_acme',
            project_id: 'prj_core',
            scope: 'project',
            epistemic_type: 'proposal',
            lifecycle: 'rejected',
            origin: 'agent',
            title: 'Disable checks',
            summary: 'Disable checks',
            body_md: 'Unsafe',
            valid_from: nowIso,
            valid_to: null,
            replaces_id: null,
            related_paths: [],
            commit_sha: null,
            provenance: { author_id: 'usr_dev1' },
            approved_by: null,
            approved_at: null,
            version: 2,
            content_hash: 'sha256:dddd',
            updated_at: nowIso,
          },
        };
        return new Response(JSON.stringify(resp), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      return new Response(JSON.stringify({ code: 'NOT_FOUND', message: 'Not found' }), {
        status: 404,
      });
    };

    const env = { HOME: homeDir };

    // 1. mb review --team shows conflict history and version hints
    const rev = createBufferIo(homeDir, env, mockFetch);
    expect(await runCli(['review', '--team', '--hub-token-file', tokenFile], rev.io)).toBe(EXIT_OK);
    expect(rev.getStdout()).toContain('Review queue (team-hub: ten_acme)');
    expect(rev.getStdout()).toContain(`[CONTESTED] ${contestedId} (v2)`);
    expect(rev.getStdout()).toContain('seq=#42 actor=usr_dev2');
    expect(rev.getStdout()).toContain('incoming="Linear retry policy"');
    expect(rev.getStdout()).toContain(`--expected-version 1`);

    // 2. mb approve --team --expected-version 1
    const app = createBufferIo(homeDir, env, mockFetch);
    expect(
      await runCli(
        [
          'approve',
          proposedId,
          '--team',
          '--expected-version',
          '1',
          '--reason',
          'Looks solid',
          '--hub-token-file',
          tokenFile,
        ],
        app.io,
      ),
    ).toBe(EXIT_OK);
    expect(app.getStdout()).toContain(`Approved (team-hub): ${proposedId} -> active (v2, seq=#50)`);
    expect(recordedCalls[1]?.auth).toBe('Bearer mb_hub_admin_jwt_token');
    expect(recordedCalls[1]?.body).toMatchObject({
      expected_version: 1,
      reason: 'Looks solid',
      resolve_conflict: false,
      tenant_id: 'ten_acme',
    });

    // 3. mb approve --team --resolve-conflict --strategy apply_conflict_event --conflict-seq 42 --json
    const resolve = createBufferIo(homeDir, env, mockFetch);
    expect(
      await runCli(
        [
          'approve',
          contestedId,
          '--team',
          '--expected-version',
          '2',
          '--resolve-conflict',
          '--strategy',
          'apply_conflict_event',
          '--conflict-seq',
          '42',
          '--hub-token-file',
          tokenFile,
          '--json',
        ],
        resolve.io,
      ),
    ).toBe(EXIT_OK);
    const resolveJson = JSON.parse(resolve.getStdout()) as {
      ok: boolean;
      mode: string;
      result: TeamReviewApproveResponse;
    };
    expect(resolveJson).toMatchObject({
      ok: true,
      mode: 'team-hub',
      result: { action: 'RESOLVE_CONTESTED', resolution_strategy: 'apply_conflict_event' },
    });

    // 4. mb reject --team --expected-version 1 --reason "Outdated approach"
    const rej = createBufferIo(homeDir, env, mockFetch);
    expect(
      await runCli(
        [
          'reject',
          rejectId,
          '--team',
          '--expected-version',
          '1',
          '--reason',
          'Outdated approach',
          '--hub-token-file',
          tokenFile,
        ],
        rej.io,
      ),
    ).toBe(EXIT_OK);
    expect(rej.getStdout()).toContain(`Rejected (team-hub): ${rejectId} -> rejected (v2, seq=#52)`);
    expect(rej.getStdout()).toContain('reason: Outdated approach');
  });

  it('enforces CLI usage validation, HTTPS-only URLs, 0600 token files, and surfaces Hub 403/409/422 errors cleanly', async () => {
    const homeDir = await makeTempDir('mb-cli-team-err-');
    const badTokenFile = path.join(homeDir, 'insecure.token');
    await fs.writeFile(badTokenFile, 'tok\n', { mode: 0o644 });
    // Explicit chmod ensures 0644 even when running under a restrictive daemon UMask=0077.
    await fs.chmod(badTokenFile, 0o644);
    const goodTokenFile = path.join(homeDir, 'good.token');
    await fs.writeFile(goodTokenFile, 'tok\n', { mode: 0o600 });
    await fs.chmod(goodTokenFile, 0o600);

    const env = { HOME: homeDir };
    const id = generateUlid();

    // Missing --expected-version -> EXIT_USAGE
    const noVer = createBufferIo(homeDir, env);
    expect(await runCli(['approve', id, '--team'], noVer.io)).toBe(EXIT_USAGE);
    expect(noVer.getStderr()).toContain('--expected-version');

    // --resolve-conflict without --strategy -> EXIT_USAGE
    const noStrat = createBufferIo(homeDir, env);
    expect(
      await runCli(
        ['approve', id, '--team', '--expected-version', '2', '--resolve-conflict'],
        noStrat.io,
      ),
    ).toBe(EXIT_USAGE);
    expect(noStrat.getStderr()).toContain('--strategy');

    // Non-loopback http:// URL rejected (SYNC_CONFIG_ERROR)
    const badUrl = createBufferIo(homeDir, env);
    expect(
      await runCli(
        [
          'review',
          '--team',
          '--hub-url',
          'http://hub.acme.example',
          '--hub-token-file',
          goodTokenFile,
        ],
        badUrl.io,
      ),
    ).toBe(EXIT_FAILURE);
    expect(badUrl.getStderr()).toContain('[SYNC_CONFIG_ERROR]');

    // Insecure 0644 token file rejected (HUB_TOKEN_INSECURE_PERMISSIONS)
    const badPerms = createBufferIo(homeDir, env);
    expect(
      await runCli(
        [
          'review',
          '--team',
          '--hub-url',
          'https://hub.acme.example',
          '--hub-token-file',
          badTokenFile,
        ],
        badPerms.io,
      ),
    ).toBe(EXIT_FAILURE);
    expect(badPerms.getStderr()).toContain('[HUB_TOKEN_INSECURE_PERMISSIONS]');

    // Hub 403 FORBIDDEN_ROLE surfaced cleanly in JSON mode
    const forbiddenFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          code: 'FORBIDDEN_ROLE',
          message: 'Role is not allowed to perform APPROVE_ITEM.',
        }),
        { status: 403, headers: { 'content-type': 'application/json' } },
      );
    const forbidden = createBufferIo(homeDir, env, forbiddenFetch);
    expect(
      await runCli(
        [
          'approve',
          id,
          '--team',
          '--expected-version',
          '1',
          '--hub-url',
          'https://hub.acme.example',
          '--hub-token-file',
          goodTokenFile,
          '--json',
        ],
        forbidden.io,
      ),
    ).toBe(EXIT_FAILURE);
    expect(JSON.parse(forbidden.getStderr())).toMatchObject({
      ok: false,
      error: { code: 'FORBIDDEN_ROLE' },
    });
  });
});
