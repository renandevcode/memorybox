import { parseEd25519PrivateKey } from '@memorybox/core';
import { z } from 'zod';
import { MIN_SESSION_SECRET_BYTES } from './auth/session-token.js';
import { SyncHubConfigError } from './errors.js';

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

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
