import {
  QuickCaptureNoteBodySchema,
  deriveNoteSummary,
  deriveNoteTitle,
  generateUlid,
  resolveQuickCaptureScope,
  type QuickCaptureNoteResponse,
  type SyncPushEnvelope,
} from '@memorybox/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { normalizeCorsOrigin } from '../config.js';
import { SyncHubConfigError, SyncRequestError } from '../errors.js';
import { SlidingWindowRateLimiter, type RateLimitConfig } from '../http/rate-limit.js';
import { executeSyncPush } from '../sync/push.js';

export interface CaptureRoutesOptions {
  readonly now: () => Date;
  readonly rateLimit?: Partial<RateLimitConfig>;
  readonly corsOrigins?: readonly string[];
}

function buildAllowedCorsOriginSet(origins: readonly string[] | undefined): ReadonlySet<string> {
  if (origins === undefined || origins.length === 0) {
    return new Set<string>();
  }

  const normalized = new Set<string>();
  for (const raw of origins) {
    const valid = normalizeCorsOrigin(raw);
    if (valid === null) {
      throw new SyncHubConfigError('Invalid CORS origin configured for quick capture route.', [
        `SYNC_HUB_CORS_ORIGINS: invalid origin "${raw}" (wildcard "*" is forbidden)`,
      ]);
    }
    normalized.add(valid);
  }
  return normalized;
}

function applyOptInCorsHeaders(
  request: FastifyRequest,
  reply: FastifyReply,
  allowedOrigins: ReadonlySet<string>,
): boolean {
  if (allowedOrigins.size === 0) {
    return false;
  }

  const requestOrigin = request.headers.origin;
  if (typeof requestOrigin !== 'string' || !allowedOrigins.has(requestOrigin)) {
    return false;
  }

  reply.header('Access-Control-Allow-Origin', requestOrigin);
  reply.header('Vary', 'Origin');
  reply.header('Access-Control-Allow-Methods', 'POST, OPTIONS');
  reply.header('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  reply.header('Access-Control-Max-Age', '600');
  return true;
}

export function registerCaptureRoutes(
  server: FastifyInstance,
  options: CaptureRoutesOptions,
): void {
  const rateLimiter = new SlidingWindowRateLimiter(options.rateLimit);
  const allowedOrigins = buildAllowedCorsOriginSet(options.corsOrigins);

  server.options('/v1/capture/note', async (request, reply) => {
    const allowed = applyOptInCorsHeaders(request, reply, allowedOrigins);
    if (!allowed) {
      throw new SyncRequestError(
        'CORS_ORIGIN_FORBIDDEN',
        403,
        'CORS origin is not allowed for quick capture.',
      );
    }
    return reply.code(204).send();
  });

  server.post('/v1/capture/note', async (request, reply) => {
    applyOptInCorsHeaders(request, reply, allowedOrigins);

    // 1. Authenticate Bearer JWT & check tenant_id mismatch BEFORE consuming rate limit or parsing payload.
    const claims = server.tenantAuth.authenticate(request);

    // 2. Enforce per-(tenant, principal, device) rate limit.
    const now = options.now();
    const rateKey = `${claims.tid}:${claims.sub}:${claims.did}`;
    const rateDecision = rateLimiter.consume(rateKey, now.getTime());
    if (!rateDecision.allowed) {
      throw new SyncRequestError(
        'RATE_LIMITED',
        429,
        'Quick capture rate limit exceeded; retry later.',
        {
          retryAfterSeconds: rateDecision.retryAfterSeconds,
          details: { retry_after_seconds: rateDecision.retryAfterSeconds },
        },
      );
    }

    // 3. Validate body strictly via Zod (rejects empty/oversized text, scope='personal', unsafe URLs).
    const parsed = QuickCaptureNoteBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new SyncRequestError('INVALID_REQUEST', 400, 'Invalid quick capture note payload.');
    }

    const body = parsed.data;
    const scope = resolveQuickCaptureScope(body);
    const projectId = scope === 'org' ? null : (body.project_id ?? null);
    const title = deriveNoteTitle(body.text, body.title);
    const bodyMd = body.url !== undefined ? `${body.text}\n\nReference: ${body.url}` : body.text;
    const summary = deriveNoteSummary(bodyMd, title);
    const operationId = body.idempotency_key ?? generateUlid();
    const entityId = generateUlid();

    const envelope: Extract<SyncPushEnvelope, { operation_type: 'PROPOSE_ITEM' }> = {
      operation_id: operationId,
      tenant_id: claims.tid,
      device_id: claims.did,
      entity_id: entityId,
      expected_version: 0,
      policy_version_seen: claims.acl_v,
      operation_type: 'PROPOSE_ITEM',
      payload: {
        scope,
        project_id: projectId,
        epistemic_type: body.epistemic_type,
        origin: 'human',
        title,
        summary,
        body_md: bodyMd,
        valid_from: now.toISOString(),
        valid_to: null,
        related_paths: body.related_paths,
        commit_sha: null,
        source_ref: `capture:${body.source}`,
        session_id: null,
      },
    };

    // 4. Run inside tenant RLS transaction with Policy Engine (`PROPOSE_ITEM`) + executeSyncPush (secret scanner + quarantine).
    const pushResult = await server.tenantAuth.run(request, 'PROPOSE_ITEM', ({ client, session }) =>
      executeSyncPush(client, session, envelope, now),
    );

    if (pushResult.body.status === 'CONFLICT_CONTESTED') {
      return reply.code(409).send(pushResult.body);
    }

    const response: QuickCaptureNoteResponse = {
      status: pushResult.body.status,
      id: pushResult.body.entity_id,
      operation_id: pushResult.body.operation_id,
      server_seq: pushResult.body.server_seq,
      scope,
      project_id: projectId,
      epistemic_type: body.epistemic_type,
      lifecycle: 'proposed',
      requires_human_approval: true,
      title,
    };

    const statusCode = pushResult.body.status === 'ACCEPTED' ? 201 : 200;
    return reply.code(statusCode).send(response);
  });
}
