import {
  QUICK_CAPTURE_MAX_TEXT_LENGTH,
  generateUlid,
  type QuickCaptureNoteResponse,
} from '@memorybox/core';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SyncHubConfigError,
  createSyncHubServer,
  signSessionToken,
  type PgPoolClientLike,
  type PgPoolLike,
  type PgQueryResult,
} from '../src/index.js';
import { TEST_LEASE_PRIVATE_KEY_PEM } from './support/lease-key.js';
import { TEST_SESSION_SECRET } from './support/session-secret.js';

const BASE_NOW = new Date('2026-12-18T15:00:00.000Z');

interface FakeMembership {
  role: string;
  revoked_at: Date | null;
  acl_version: string;
}

interface FakeCapturePoolOptions {
  readonly membership: FakeMembership | null;
  readonly existingOperation?: {
    readonly server_seq: number;
    readonly entity_id: string;
    readonly operation_type: string;
    readonly expected_version: number;
    readonly resulting_version: number;
  };
}

function createFakeCapturePool(
  options: FakeCapturePoolOptions,
): PgPoolLike & { sql: string[]; insertedParams: unknown[][] } {
  const sql: string[] = [];
  const insertedParams: unknown[][] = [];
  let seq = 10;

  const query = async <Row extends object = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<PgQueryResult<Row>> => {
    const trimmed = text.trim();
    sql.push(trimmed);

    if (trimmed.includes('FROM memberships') && options.membership !== null) {
      return { rows: [options.membership as unknown as Row], rowCount: 1 };
    }
    if (trimmed.includes('FROM memory_events') && trimmed.includes('operation_id = $1')) {
      if (options.existingOperation !== undefined) {
        return {
          rows: [
            {
              ...options.existingOperation,
              payload_json: {},
            } as unknown as Row,
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith('INSERT INTO memory_items')) {
      insertedParams.push([...(params ?? [])]);
      return { rows: [], rowCount: 1 };
    }
    if (trimmed.startsWith('INSERT INTO memory_events')) {
      seq += 1;
      return { rows: [{ server_seq: String(seq) } as unknown as Row], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };

  return {
    sql,
    insertedParams,
    query,
    async connect(): Promise<PgPoolClientLike> {
      return { query, release: () => undefined };
    },
    async end(): Promise<void> {},
  };
}

function makeToken(
  overrides: Partial<{ sub: string; tid: string; did: string; acl_v: number }> = {},
  now = BASE_NOW,
): string {
  return signSessionToken(
    { sub: 'usr_member', tid: 'ten_a', did: 'dev_iphone', acl_v: 1, ...overrides },
    TEST_SESSION_SECRET,
    { now },
  );
}

let app: FastifyInstance | undefined;

function build(
  pool: PgPoolLike,
  opts: {
    now?: () => Date;
    maxRequests?: number;
    windowMs?: number;
    corsOrigins?: readonly string[];
  } = {},
): FastifyInstance {
  app = createSyncHubServer({
    pool,
    roleName: 'memorybox_app',
    sessionSecret: TEST_SESSION_SECRET,
    leasePrivateKey: TEST_LEASE_PRIVATE_KEY_PEM,
    logLevel: 'silent',
    now: opts.now ?? (() => BASE_NOW),
    captureRateLimit:
      opts.maxRequests !== undefined || opts.windowMs !== undefined
        ? {
            maxRequests: opts.maxRequests ?? 30,
            windowMs: opts.windowMs ?? 60_000,
          }
        : undefined,
    corsOrigins: opts.corsOrigins,
  });
  return app;
}

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('POST /v1/capture/note HTTP route unit tests (no database)', () => {
  it('requires Bearer authentication before touching DB', async () => {
    const pool = createFakeCapturePool({
      membership: { role: 'member', revoked_at: null, acl_version: '1' },
    });
    const server = build(pool);

    const missing = await server.inject({
      method: 'POST',
      url: '/v1/capture/note',
      payload: { text: 'Quick note without auth' },
    });
    expect(missing.statusCode).toBe(401);
    expect(missing.json().code).toBe('TOKEN_MISSING');

    const invalid = await server.inject({
      method: 'POST',
      url: '/v1/capture/note',
      headers: { authorization: 'Bearer bogus.token' },
      payload: { text: 'Quick note with bad token' },
    });
    expect(invalid.statusCode).toBe(401);
    expect(invalid.json().code).toBe('TOKEN_INVALID');
    expect(pool.sql).toHaveLength(0);
  });

  it('rejects tenant_id mismatch before touching DB', async () => {
    const pool = createFakeCapturePool({
      membership: { role: 'member', revoked_at: null, acl_version: '1' },
    });
    const server = build(pool);

    const res = await server.inject({
      method: 'POST',
      url: '/v1/capture/note',
      headers: { authorization: `Bearer ${makeToken({ tid: 'ten_a' })}` },
      payload: { text: 'Trying cross-tenant', tenant_id: 'ten_b' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('TENANT_MISMATCH');
    expect(pool.sql).toHaveLength(0);
  });

  it('validates payload: rejects empty text, oversized text, personal scope, unsafe URL, and scope/project mismatch', async () => {
    const pool = createFakeCapturePool({
      membership: { role: 'member', revoked_at: null, acl_version: '1' },
    });
    const server = build(pool);
    const token = makeToken();

    const invalidPayloads: Record<string, unknown>[] = [
      { text: '   ' },
      { text: 'x'.repeat(QUICK_CAPTURE_MAX_TEXT_LENGTH + 1) },
      { text: 'Trying personal scope on Hub', scope: 'personal' },
      { text: 'Project scope without project_id', scope: 'project' },
      { text: 'Org scope with project_id', scope: 'org', project_id: 'prj_1' },
      { text: 'Unsafe URL', url: 'javascript:alert(1)' },
      { text: 'URL with creds', url: 'https://user:pass@example.com/path' },
    ];

    for (const payload of invalidPayloads) {
      const res = await server.inject({
        method: 'POST',
        url: '/v1/capture/note',
        headers: { authorization: `Bearer ${token}` },
        payload,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('INVALID_REQUEST');
    }
    expect(pool.sql).toHaveLength(0);
  });

  it('blocks secrets with 422 SECRET_DETECTED without persisting or echoing the raw secret', async () => {
    const pool = createFakeCapturePool({
      membership: { role: 'member', revoked_at: null, acl_version: '1' },
    });
    const server = build(pool);
    const fakeSecret = `ghp_${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'}`;

    const res = await server.inject({
      method: 'POST',
      url: '/v1/capture/note',
      headers: { authorization: `Bearer ${makeToken()}` },
      payload: { text: `Found token ${fakeSecret} in mobile clip` },
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('SECRET_DETECTED');
    expect(res.body).not.toContain(fakeSecret);
    expect(pool.insertedParams).toHaveLength(0);
  });

  it('blocks viewer role (403 FORBIDDEN_ROLE) and revoked member (403 UNAUTHORIZED_REVOKED)', async () => {
    const viewerPool = createFakeCapturePool({
      membership: { role: 'viewer', revoked_at: null, acl_version: '1' },
    });
    const viewerServer = build(viewerPool);
    const viewerRes = await viewerServer.inject({
      method: 'POST',
      url: '/v1/capture/note',
      headers: { authorization: `Bearer ${makeToken({ sub: 'usr_viewer' })}` },
      payload: { text: 'Viewer attempting capture' },
    });
    expect(viewerRes.statusCode).toBe(403);
    expect(viewerRes.json().code).toBe('FORBIDDEN_ROLE');
    expect(viewerPool.insertedParams).toHaveLength(0);

    await viewerServer.close();

    const revokedPool = createFakeCapturePool({
      membership: {
        role: 'member',
        revoked_at: new Date('2026-12-18T12:00:00Z'),
        acl_version: '1',
      },
    });
    const revokedServer = build(revokedPool);
    const revokedRes = await revokedServer.inject({
      method: 'POST',
      url: '/v1/capture/note',
      headers: { authorization: `Bearer ${makeToken({ sub: 'usr_revoked' })}` },
      payload: { text: 'Revoked member attempting capture' },
    });
    expect(revokedRes.statusCode).toBe(403);
    expect(revokedRes.json().code).toBe('UNAUTHORIZED_REVOKED');
    expect(revokedPool.insertedParams).toHaveLength(0);
  });

  it('enforces per-(tenant, principal, device) rate limit with 429 RATE_LIMITED + Retry-After and resets after window', async () => {
    let clockMs = BASE_NOW.getTime();
    const pool = createFakeCapturePool({
      membership: { role: 'member', revoked_at: null, acl_version: '1' },
    });
    const server = build(pool, {
      now: () => new Date(clockMs),
      maxRequests: 2,
      windowMs: 60_000,
    });
    const tokenA = makeToken({ did: 'dev_iphone_1' }, new Date(clockMs));
    const tokenOtherDevice = makeToken({ did: 'dev_iphone_2' }, new Date(clockMs));

    const r1 = await server.inject({
      method: 'POST',
      url: '/v1/capture/note',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { text: 'Note 1' },
    });
    const r2 = await server.inject({
      method: 'POST',
      url: '/v1/capture/note',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { text: 'Note 2' },
    });
    const r3 = await server.inject({
      method: 'POST',
      url: '/v1/capture/note',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { text: 'Note 3 should be throttled' },
    });

    expect(r1.statusCode).toBe(201);
    expect(r2.statusCode).toBe(201);
    expect(r3.statusCode).toBe(429);
    expect(r3.json().code).toBe('RATE_LIMITED');
    expect(Number(r3.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    // Different device has its own bucket
    const otherRes = await server.inject({
      method: 'POST',
      url: '/v1/capture/note',
      headers: { authorization: `Bearer ${tokenOtherDevice}` },
      payload: { text: 'Note from second device' },
    });
    expect(otherRes.statusCode).toBe(201);

    // Advance past the 60s window
    clockMs += 61_000;
    const afterWindow = await server.inject({
      method: 'POST',
      url: '/v1/capture/note',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { text: 'Note after window reset' },
    });
    expect(afterWindow.statusCode).toBe(201);
  });

  it('defaults to org scope when project_id is omitted, project scope when project_id is set, always proposed, and supports idempotency_key', async () => {
    const pool = createFakeCapturePool({
      membership: { role: 'member', revoked_at: null, acl_version: '1' },
    });
    const server = build(pool);
    const token = makeToken();

    const orgRes = await server.inject({
      method: 'POST',
      url: '/v1/capture/note',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        text: 'One-tap iPhone shortcut note about API timeouts',
        url: 'https://docs.example.com/timeouts',
        source: 'apple-shortcuts',
      },
    });
    expect(orgRes.statusCode).toBe(201);
    const orgBody = orgRes.json() as QuickCaptureNoteResponse;
    expect(orgBody.status).toBe('ACCEPTED');
    expect(orgBody.scope).toBe('org');
    expect(orgBody.project_id).toBeNull();
    expect(orgBody.lifecycle).toBe('proposed');
    expect(orgBody.requires_human_approval).toBe(true);
    expect(orgBody.title).toBe('One-tap iPhone shortcut note about API timeouts');
    // Verify URL was appended into body_md without server-side fetch
    expect(String(pool.insertedParams[0]?.[9])).toContain(
      'Reference: https://docs.example.com/timeouts',
    );

    const projectRes = await server.inject({
      method: 'POST',
      url: '/v1/capture/note',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        text: 'Always use composite index on tenant_id + server_seq',
        project_id: 'prj_billing',
        epistemic_type: 'gotcha',
        source: 'pwa-share',
      },
    });
    expect(projectRes.statusCode).toBe(201);
    const projectBody = projectRes.json() as QuickCaptureNoteResponse;
    expect(projectBody.scope).toBe('project');
    expect(projectBody.project_id).toBe('prj_billing');
    expect(projectBody.epistemic_type).toBe('gotcha');
    expect(projectBody.lifecycle).toBe('proposed');

    await server.close();

    // Idempotent retry returns 200 ALREADY_PROCESSED with original entity_id and server_seq
    const originalEntityId = generateUlid();
    const idempotencyKey = generateUlid();
    const idempPool = createFakeCapturePool({
      membership: { role: 'member', revoked_at: null, acl_version: '1' },
      existingOperation: {
        server_seq: 42,
        entity_id: originalEntityId,
        operation_type: 'PROPOSE_ITEM',
        expected_version: 0,
        resulting_version: 1,
      },
    });
    const idempServer = build(idempPool);
    const replay = await idempServer.inject({
      method: 'POST',
      url: '/v1/capture/note',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        text: 'Retry after mobile network blip',
        idempotency_key: idempotencyKey,
      },
    });
    expect(replay.statusCode).toBe(200);
    const replayBody = replay.json() as QuickCaptureNoteResponse;
    expect(replayBody.status).toBe('ALREADY_PROCESSED');
    expect(replayBody.id).toBe(originalEntityId);
    expect(replayBody.operation_id).toBe(idempotencyKey);
    expect(replayBody.server_seq).toBe(42);
    expect(idempPool.insertedParams).toHaveLength(0);
  });

  it('keeps CORS disabled by default, allows only exact opt-in origins, and rejects wildcard "*"', async () => {
    const pool = createFakeCapturePool({
      membership: { role: 'member', revoked_at: null, acl_version: '1' },
    });

    // Wildcard rejected programmatically too
    expect(() =>
      createSyncHubServer({
        pool,
        roleName: 'memorybox_app',
        sessionSecret: TEST_SESSION_SECRET,
        leasePrivateKey: TEST_LEASE_PRIVATE_KEY_PEM,
        logLevel: 'silent',
        corsOrigins: ['*'],
      }),
    ).toThrow(SyncHubConfigError);

    // Default (no corsOrigins): OPTIONS denied, no ACAO header on POST
    const noCorsServer = build(pool);
    const preflightDenied = await noCorsServer.inject({
      method: 'OPTIONS',
      url: '/v1/capture/note',
      headers: { origin: 'https://pwa.example.com' },
    });
    expect(preflightDenied.statusCode).toBe(403);
    expect(preflightDenied.headers['access-control-allow-origin']).toBeUndefined();
    await noCorsServer.close();

    // Opt-in exact origin
    const corsServer = build(pool, { corsOrigins: ['https://pwa.example.com'] });
    const preflightOk = await corsServer.inject({
      method: 'OPTIONS',
      url: '/v1/capture/note',
      headers: { origin: 'https://pwa.example.com' },
    });
    expect(preflightOk.statusCode).toBe(204);
    expect(preflightOk.headers['access-control-allow-origin']).toBe('https://pwa.example.com');
    expect(preflightOk.headers['vary']).toBe('Origin');

    const preflightEvil = await corsServer.inject({
      method: 'OPTIONS',
      url: '/v1/capture/note',
      headers: { origin: 'https://evil.example.com' },
    });
    expect(preflightEvil.statusCode).toBe(403);
    expect(preflightEvil.headers['access-control-allow-origin']).toBeUndefined();

    const postAllowed = await corsServer.inject({
      method: 'POST',
      url: '/v1/capture/note',
      headers: {
        authorization: `Bearer ${makeToken()}`,
        origin: 'https://pwa.example.com',
      },
      payload: { text: 'Captured via PWA Share Sheet', source: 'pwa-share' },
    });
    expect(postAllowed.statusCode).toBe(201);
    expect(postAllowed.headers['access-control-allow-origin']).toBe('https://pwa.example.com');
  });
});
