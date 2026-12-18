import {
  AckNotificationResponseSchema,
  ListNotificationsResponseSchema,
  SendNotificationResponseSchema,
  type AckNotificationBody,
  type AckNotificationResponse,
  type ListNotificationsResponse,
  type SendNotificationBody,
  type SendNotificationResponse,
} from '@memorybox/core';

export interface HubNotifyClientError {
  readonly code: string;
  readonly message: string;
  readonly statusCode?: number;
  readonly retryAfterSeconds?: number;
  readonly details?: Record<string, unknown>;
}

export type HubNotifyResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: HubNotifyClientError };

export interface HubNotifyClientBaseOptions {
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

function parseHubError(response: Response, body: unknown, fallback: string): HubNotifyClientError {
  const status = response.status;
  const retryAfterHeader = response.headers.get('retry-after');
  const parsedRetryAfter =
    retryAfterHeader !== null && /^\d+$/.test(retryAfterHeader.trim())
      ? Number.parseInt(retryAfterHeader.trim(), 10)
      : undefined;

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
      ...(parsedRetryAfter !== undefined ? { retryAfterSeconds: parsedRetryAfter } : {}),
      ...(details !== undefined ? { details } : {}),
    };
  }
  return {
    code: `HTTP_${status}`,
    message: fallback,
    statusCode: status,
    ...(parsedRetryAfter !== undefined ? { retryAfterSeconds: parsedRetryAfter } : {}),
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

export async function sendHubNotification(
  options: HubNotifyClientBaseOptions & {
    readonly payload: Omit<SendNotificationBody, 'tenant_id'> & { readonly tenant_id?: string };
  },
): Promise<HubNotifyResult<SendNotificationResponse>> {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const url = `${options.hubUrl}/v1/notifications`;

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
  if (response.status !== 201 && response.status !== 200) {
    return {
      ok: false,
      error: parseHubError(
        response,
        body,
        `Sync Hub send notification failed (HTTP ${response.status})`,
      ),
    };
  }

  const parsed = SendNotificationResponseSchema.safeParse(body);
  if (!parsed.success) {
    return {
      ok: false,
      error: {
        code: 'SYNC_PROTOCOL_ERROR',
        message: 'Sync Hub returned an invalid send notification response payload',
        statusCode: response.status,
      },
    };
  }

  return { ok: true, value: parsed.data };
}

export async function fetchHubNotifications(
  options: HubNotifyClientBaseOptions & {
    readonly projectId?: string;
    readonly includeAcked?: boolean;
    readonly includeExpired?: boolean;
    readonly limit?: number;
  },
): Promise<HubNotifyResult<ListNotificationsResponse>> {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const searchParams = new URLSearchParams();
  if (options.projectId !== undefined) {
    searchParams.set('project_id', options.projectId);
  }
  if (options.includeAcked === true) {
    searchParams.set('include_acked', 'true');
  }
  if (options.includeExpired === true) {
    searchParams.set('include_expired', 'true');
  }
  if (options.limit !== undefined) {
    searchParams.set('limit', String(options.limit));
  }
  if (options.tenantId !== undefined && options.tenantId !== null) {
    searchParams.set('tenant_id', options.tenantId);
  }

  const query = searchParams.toString();
  const url = `${options.hubUrl}/v1/notifications${query.length > 0 ? `?${query}` : ''}`;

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
        response,
        body,
        `Sync Hub list notifications failed (HTTP ${response.status})`,
      ),
    };
  }

  const parsed = ListNotificationsResponseSchema.safeParse(body);
  if (!parsed.success) {
    return {
      ok: false,
      error: {
        code: 'SYNC_PROTOCOL_ERROR',
        message: 'Sync Hub returned an invalid notifications list payload',
        statusCode: response.status,
      },
    };
  }

  return { ok: true, value: parsed.data };
}

export async function ackHubNotification(
  options: HubNotifyClientBaseOptions & {
    readonly notificationId: string;
    readonly payload?: AckNotificationBody;
  },
): Promise<HubNotifyResult<AckNotificationResponse>> {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const url = `${options.hubUrl}/v1/notifications/${encodeURIComponent(options.notificationId)}/ack`;

  const wirePayload: Record<string, unknown> = { ...(options.payload ?? {}) };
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
        response,
        body,
        `Sync Hub ack notification failed (HTTP ${response.status})`,
      ),
    };
  }

  const parsed = AckNotificationResponseSchema.safeParse(body);
  if (!parsed.success) {
    return {
      ok: false,
      error: {
        code: 'SYNC_PROTOCOL_ERROR',
        message: 'Sync Hub returned an invalid notification ack payload',
        statusCode: response.status,
      },
    };
  }

  return { ok: true, value: parsed.data };
}
