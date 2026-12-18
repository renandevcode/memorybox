import { TeamSummaryResponseSchema, type TeamSummaryResponse } from '@memorybox/core';

export interface HubSummaryClientError {
  readonly code: string;
  readonly message: string;
  readonly statusCode?: number;
  readonly details?: Record<string, unknown>;
}

export type HubSummaryResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: HubSummaryClientError };

export interface FetchTeamSummaryOptions {
  readonly hubUrl: string;
  readonly authToken: string;
  readonly tenantId?: string | null;
  readonly since: string;
  readonly until?: string;
  readonly projectId?: string;
  readonly limit?: number;
  readonly fetchFn?: typeof fetch;
}

async function safeReadJson(response: Response): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch {
    return null;
  }
}

function parseHubError(response: Response, body: unknown, fallback: string): HubSummaryClientError {
  const status = response.status;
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

export async function fetchTeamSummary(
  options: FetchTeamSummaryOptions,
): Promise<HubSummaryResult<TeamSummaryResponse>> {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const query = new URLSearchParams();
  query.set('since', options.since);
  if (options.until !== undefined) {
    query.set('until', options.until);
  }
  if (options.projectId !== undefined && options.projectId.trim().length > 0) {
    query.set('project_id', options.projectId.trim());
  }
  if (options.limit !== undefined) {
    query.set('limit', String(options.limit));
  }

  const headers: Record<string, string> = {
    authorization: `Bearer ${options.authToken}`,
  };
  if (
    options.tenantId !== undefined &&
    options.tenantId !== null &&
    options.tenantId.trim().length > 0
  ) {
    headers['x-tenant-id'] = options.tenantId.trim();
  }

  const url = `${options.hubUrl}/v1/summary?${query.toString()}`;

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: 'GET',
      headers,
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
        response,
        body,
        `Sync Hub summary request failed (HTTP ${response.status})`,
      ),
    };
  }

  const parsed = TeamSummaryResponseSchema.safeParse(body);
  if (!parsed.success) {
    return {
      ok: false,
      error: {
        code: 'SYNC_PROTOCOL_ERROR',
        message: 'Sync Hub returned an invalid summary response payload',
        statusCode: response.status,
      },
    };
  }

  return { ok: true, value: parsed.data };
}
