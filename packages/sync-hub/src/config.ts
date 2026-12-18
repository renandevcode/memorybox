import { parseEd25519PrivateKey } from '@memorybox/core';
import { z } from 'zod';
import { MIN_SESSION_SECRET_BYTES } from './auth/session-token.js';
import { SyncHubConfigError } from './errors.js';
import {
  DEFAULT_CAPTURE_RATE_LIMIT_MAX,
  DEFAULT_CAPTURE_RATE_LIMIT_WINDOW_MS,
  DEFAULT_NOTIFY_RATE_LIMIT_MAX,
  DEFAULT_NOTIFY_RATE_LIMIT_WINDOW_MS,
} from './http/rate-limit.js';

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function normalizeCorsOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed === '*') {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      return null;
    }
    if (parsed.pathname !== '/' || parsed.search.length > 0 || parsed.hash.length > 0) {
      return null;
    }
    if (parsed.protocol === 'https:') {
      return parsed.origin;
    }
    if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

const CorsOriginsEnvSchema = z.preprocess(
  (value) => (typeof value === 'string' ? value.trim() : ''),
  z.string().transform((raw, ctx): readonly string[] => {
    if (raw.length === 0) {
      return [];
    }
    const items = raw
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);

    const normalized: string[] = [];
    for (const item of items) {
      const origin = normalizeCorsOrigin(item);
      if (origin === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Invalid CORS origin "${item}" (wildcard "*" is forbidden; use exact https:// or loopback http:// origins)`,
        });
        return z.NEVER;
      }
      if (!normalized.includes(origin)) {
        normalized.push(origin);
      }
    }
    return normalized;
  }),
);

const PostgresUrlSchema = z
  .string()
  .trim()
  .min(1, 'Database URL is required')
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === 'postgres:' || parsed.protocol === 'postgresql:';
      } catch {
        return false;
      }
    },
    { message: 'Database URL must use postgres:// or postgresql:// scheme' },
  );

const OptionalPostgresUrlSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  PostgresUrlSchema.optional(),
);

export const SyncHubEnvSchema = z.object({
  HOST: z.string().trim().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  APP_DATABASE_URL: PostgresUrlSchema,
  MIGRATOR_DATABASE_URL: OptionalPostgresUrlSchema,
  PG_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  PG_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60000).default(10000),
  PG_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(500).max(30000).default(5000),
  SYNC_HUB_SESSION_SECRET: z
    .string({ required_error: 'Session secret is required' })
    .refine((value) => Buffer.byteLength(value, 'utf8') >= MIN_SESSION_SECRET_BYTES, {
      message: `Session secret must be at least ${MIN_SESSION_SECRET_BYTES} bytes`,
    }),
  SYNC_HUB_LEASE_PRIVATE_KEY: z
    .string({ required_error: 'Lease signing private key is required' })
    .refine(
      (value) => {
        try {
          parseEd25519PrivateKey(value);
          return true;
        } catch {
          return false;
        }
      },
      { message: 'Lease signing key must be a valid Ed25519 private key (PEM or base64 PEM)' },
    ),
  CAPTURE_RATE_LIMIT_MAX: z.coerce
    .number()
    .int()
    .min(1)
    .max(1000)
    .default(DEFAULT_CAPTURE_RATE_LIMIT_MAX),
  CAPTURE_RATE_LIMIT_WINDOW_MS: z.coerce
    .number()
    .int()
    .min(1000)
    .max(3_600_000)
    .default(DEFAULT_CAPTURE_RATE_LIMIT_WINDOW_MS),
  NOTIFY_RATE_LIMIT_MAX: z.coerce
    .number()
    .int()
    .min(1)
    .max(1000)
    .default(DEFAULT_NOTIFY_RATE_LIMIT_MAX),
  NOTIFY_RATE_LIMIT_WINDOW_MS: z.coerce
    .number()
    .int()
    .min(1000)
    .max(3_600_000)
    .default(DEFAULT_NOTIFY_RATE_LIMIT_WINDOW_MS),
  SYNC_HUB_CORS_ORIGINS: CorsOriginsEnvSchema.optional().default(''),
});

export const MigratorEnvSchema = z.object({
  MIGRATOR_DATABASE_URL: PostgresUrlSchema,
  PG_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).max(300000).default(30000),
  PG_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(500).max(30000).default(5000),
});

export interface SyncHubConfig {
  readonly host: string;
  readonly port: number;
  readonly logLevel: LogLevel;
  readonly appDatabaseUrl: string;
  readonly migratorDatabaseUrl?: string;
  readonly pgPoolMax: number;
  readonly pgStatementTimeoutMs: number;
  readonly pgConnectTimeoutMs: number;
  /** HMAC key for session tokens. Never log this value. */
  readonly sessionSecret: string;
  /** Ed25519 private key (PEM or base64 PEM) for signing 7-day offline leases. Never log this value. */
  readonly leasePrivateKey: string;
  readonly captureRateLimitMax: number;
  readonly captureRateLimitWindowMs: number;
  readonly notifyRateLimitMax: number;
  readonly notifyRateLimitWindowMs: number;
  readonly corsOrigins: readonly string[];
}

export interface MigratorConfig {
  readonly migratorDatabaseUrl: string;
  readonly pgStatementTimeoutMs: number;
  readonly pgConnectTimeoutMs: number;
}

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const field = issue.path.length > 0 ? issue.path.join('.') : 'env';
    return `${field}: ${issue.message}`;
  });
}

export function parseSyncHubConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): SyncHubConfig {
  const parsed = SyncHubEnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = formatZodIssues(parsed.error);
    throw new SyncHubConfigError(`Invalid Sync Hub configuration: ${issues.join('; ')}`, issues);
  }

  return {
    host: parsed.data.HOST,
    port: parsed.data.PORT,
    logLevel: parsed.data.LOG_LEVEL,
    appDatabaseUrl: parsed.data.APP_DATABASE_URL,
    ...(parsed.data.MIGRATOR_DATABASE_URL !== undefined
      ? { migratorDatabaseUrl: parsed.data.MIGRATOR_DATABASE_URL }
      : {}),
    pgPoolMax: parsed.data.PG_POOL_MAX,
    pgStatementTimeoutMs: parsed.data.PG_STATEMENT_TIMEOUT_MS,
    pgConnectTimeoutMs: parsed.data.PG_CONNECT_TIMEOUT_MS,
    sessionSecret: parsed.data.SYNC_HUB_SESSION_SECRET,
    leasePrivateKey: parsed.data.SYNC_HUB_LEASE_PRIVATE_KEY,
    captureRateLimitMax: parsed.data.CAPTURE_RATE_LIMIT_MAX,
    captureRateLimitWindowMs: parsed.data.CAPTURE_RATE_LIMIT_WINDOW_MS,
    notifyRateLimitMax: parsed.data.NOTIFY_RATE_LIMIT_MAX,
    notifyRateLimitWindowMs: parsed.data.NOTIFY_RATE_LIMIT_WINDOW_MS,
    corsOrigins: parsed.data.SYNC_HUB_CORS_ORIGINS,
  };
}

export function parseMigratorConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): MigratorConfig {
  const parsed = MigratorEnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = formatZodIssues(parsed.error);
    throw new SyncHubConfigError(`Invalid Migrator configuration: ${issues.join('; ')}`, issues);
  }

  return {
    migratorDatabaseUrl: parsed.data.MIGRATOR_DATABASE_URL,
    pgStatementTimeoutMs: parsed.data.PG_STATEMENT_TIMEOUT_MS,
    pgConnectTimeoutMs: parsed.data.PG_CONNECT_TIMEOUT_MS,
  };
}

export function redactDatabaseUrl(databaseUrl: string): string {
  try {
    const parsed = new URL(databaseUrl);
    const userPart = parsed.username ? `${parsed.username}:***@` : '';
    const portPart = parsed.port ? `:${parsed.port}` : '';
    return `${parsed.protocol}//${userPart}${parsed.hostname}${portPart}${parsed.pathname}`;
  } catch {
    return '<redacted-database-url>';
  }
}
