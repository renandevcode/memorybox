import {
  SyncPushConflictResponseSchema,
  TeamReviewApproveResponseSchema,
  TeamReviewQueueResponseSchema,
  TeamReviewRejectResponseSchema,
  type ReviewScopeFilter,
  type ReviewStatusFilter,
  type SyncPushConflictResponse,
  type TeamReviewApproveBody,
  type TeamReviewApproveResponse,
  type TeamReviewQueueResponse,
  type TeamReviewRejectBody,
  type TeamReviewRejectResponse,
} from '@memorybox/core';

export interface HubReviewClientError {
  readonly code: string;
  readonly message: string;
  readonly statusCode?: number;
  readonly details?: Record<string, unknown>;
}

export type HubReviewResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: HubReviewClientError };

export type HubApproveOutcome =
  | { readonly kind: 'approved'; readonly response: TeamReviewApproveResponse }
  | { readonly kind: 'conflict_contested'; readonly response: SyncPushConflictResponse };

export interface HubReviewClientBaseOptions {
  readonly hubUrl: string;
  readonly authToken: string;
  readonly tenantId?: string | null;
  readonly fetchFn?: typeof fetch;
}

async function safeReadJson(response: Response): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch {
    return null;
  }
}

function parseHubError(status: number, body: unknown, fallback: string): HubReviewClientError {
  if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
    const rec = body as Record<string, unknown>;
    const code =
      typeof rec['code'] === 'string' && rec['code'].trim().length > 0
        ? rec['code'].trim()
        : `HTTP_${status}`;
    const message =
      typeof rec['message'] === 'string' && rec['message'].trim().length > 0
        ? rec['message'].trim().slice(0, 400)
        : fallback;
    const rawDetails = rec['details'];
    const details =
      rawDetails !== null && typeof rawDetails === 'object' && !Array.isArray(rawDetails)
        ? (rawDetails as Record<string, unknown>)
        : undefined;
    return {
      code,
      message,
      statusCode: status,
      ...(details !== undefined ? { details } : {}),
    };
  }
  return {
    code: `HTTP_${status}`,
    message: fallback,
    statusCode: status,
  };
}

function buildHeaders(
  authToken: string,
  tenantId: string | null | undefined,
  includeJsonContentType: boolean,
): Record<string, string> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${authToken}`,
  };
  if (includeJsonContentType) {
    headers['content-type'] = 'application/json';
  }
  if (tenantId !== undefined && tenantId !== null && tenantId.trim().length > 0) {
    headers['x-tenant-id'] = tenantId.trim();
  }
  return headers;
}

export async function fetchTeamReviewQueue(
  options: HubReviewClientBaseOptions & {
    readonly projectId?: string;
    readonly scope?: ReviewScopeFilter;
    readonly status?: ReviewStatusFilter;
    readonly limit?: number;
  },
): Promise<HubReviewResult<TeamReviewQueueResponse>> {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const searchParams = new URLSearchParams();
  if (options.projectId !== undefined) {
    searchParams.set('project_id', options.projectId);
  }
  if (options.scope !== undefined) {
    searchParams.set('scope', options.scope);
  }
  if (options.status !== undefined) {
    searchParams.set('status', options.status);
  }
  if (options.limit !== undefined) {
    searchParams.set('limit', String(options.limit));
  }
  if (options.tenantId !== undefined && options.tenantId !== null) {
    searchParams.set('tenant_id', options.tenantId);
  }

  const query = searchParams.toString();
  const url = `${options.hubUrl}/v1/review/queue${query.length > 0 ? `?${query}` : ''}`;

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: 'GET',
      headers: buildHeaders(options.authToken, options.tenantId, false),
    });
  } catch (cause) {
    return {
      ok: false,
      error: {
        code: 'SYNC_NETWORK_ERROR',
        message: `Failed to reach Sync Hub: ${cause instanceof Error ? cause.message : String(cause)}`,
      },
    };
  }

  const body = await safeReadJson(response);
  if (response.status !== 200) {
    return {
      ok: false,
      error: parseHubError(
        response.status,
        body,
        `Sync Hub review queue failed (HTTP ${response.status})`,
      ),
    };
  }

  const parsed = TeamReviewQueueResponseSchema.safeParse(body);
  if (!parsed.success) {
    return {
      ok: false,
      error: {
        code: 'SYNC_PROTOCOL_ERROR',
        message: 'Sync Hub returned an invalid review queue response payload',
        statusCode: response.status,
      },
    };
  }

  return { ok: true, value: parsed.data };
}

export async function approveTeamReviewItem(
  options: HubReviewClientBaseOptions & {
    readonly itemId: string;
    readonly payload: TeamReviewApproveBody;
  },
): Promise<HubReviewResult<HubApproveOutcome>> {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const url = `${options.hubUrl}/v1/review/items/${encodeURIComponent(options.itemId)}/approve`;

  const wirePayload: Record<string, unknown> = { ...options.payload };
  if (
    options.tenantId !== undefined &&
    options.tenantId !== null &&
    wirePayload['tenant_id'] === undefined
  ) {
    wirePayload['tenant_id'] = options.tenantId;
  }

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: 'POST',
      headers: buildHeaders(options.authToken, options.tenantId, true),
      body: JSON.stringify(wirePayload),
    });
  } catch (cause) {
    return {
      ok: false,
      error: {
        code: 'SYNC_NETWORK_ERROR',
        message: `Failed to reach Sync Hub: ${cause instanceof Error ? cause.message : String(cause)}`,
      },
    };
  }

  const body = await safeReadJson(response);

  if (response.status === 409) {
    const conflictParsed = SyncPushConflictResponseSchema.safeParse(body);
    if (conflictParsed.success) {
      return {
        ok: true,
        value: {
          kind: 'conflict_contested',
          response: conflictParsed.data,
        },
      };
    }
    return {
      ok: false,
      error: parseHubError(response.status, body, 'Review approval conflict (HTTP 409)'),
    };
  }

  if (response.status !== 200) {
    return {
      ok: false,
      error: parseHubError(
        response.status,
        body,
        `Sync Hub approve failed (HTTP ${response.status})`,
      ),
    };
  }

  const parsed = TeamReviewApproveResponseSchema.safeParse(body);
  if (!parsed.success) {
    return {
      ok: false,
      error: {
        code: 'SYNC_PROTOCOL_ERROR',
        message: 'Sync Hub returned an invalid approve response payload',
        statusCode: response.status,
      },
    };
  }

  return {
    ok: true,
    value: {
      kind: 'approved',
      response: parsed.data,
    },
  };
}

export async function rejectTeamReviewItem(
  options: HubReviewClientBaseOptions & {
    readonly itemId: string;
    readonly payload: TeamReviewRejectBody;
  },
): Promise<HubReviewResult<TeamReviewRejectResponse>> {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const url = `${options.hubUrl}/v1/review/items/${encodeURIComponent(options.itemId)}/reject`;

  const wirePayload: Record<string, unknown> = { ...options.payload };
  if (
    options.tenantId !== undefined &&
    options.tenantId !== null &&
    wirePayload['tenant_id'] === undefined
  ) {
    wirePayload['tenant_id'] = options.tenantId;
  }

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: 'POST',
      headers: buildHeaders(options.authToken, options.tenantId, true),
      body: JSON.stringify(wirePayload),
    });
  } catch (cause) {
    return {
      ok: false,
      error: {
        code: 'SYNC_NETWORK_ERROR',
        message: `Failed to reach Sync Hub: ${cause instanceof Error ? cause.message : String(cause)}`,
      },
    };
  }

  const body = await safeReadJson(response);
  if (response.status !== 200) {
    return {
      ok: false,
      error: parseHubError(
        response.status,
        body,
        `Sync Hub reject failed (HTTP ${response.status})`,
      ),
    };
  }

  const parsed = TeamReviewRejectResponseSchema.safeParse(body);
  if (!parsed.success) {
    return {
      ok: false,
      error: {
        code: 'SYNC_PROTOCOL_ERROR',
        message: 'Sync Hub returned an invalid reject response payload',
        statusCode: response.status,
      },
    };
  }

  return { ok: true, value: parsed.data };
}
