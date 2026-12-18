export {
  LOG_LEVELS,
  MigratorEnvSchema,
  SyncHubEnvSchema,
  parseMigratorConfig,
  parseSyncHubConfig,
  redactDatabaseUrl,
  type LogLevel,
  type MigratorConfig,
  type SyncHubConfig,
} from './config.js';
export {
  MigrationError,
  PrivilegedRoleError,
  SyncHubConfigError,
  SyncHubError,
  TenantContextError,
  type PrivilegedRoleDetails,
  type SyncHubErrorCode,
} from './errors.js';
export { createPgPool, type CreatePgPoolOptions } from './db/pool.js';
export { assertNonPrivilegedRole, inspectCurrentRole } from './db/role-guard.js';
export { withTenantTx, type TenantTxContext, type TenantTxOptions } from './db/tenant-tx.js';
export {
  computeMigrationChecksum,
  getDefaultMigrationsDir,
  loadMigrationFiles,
  parseMigrationFilename,
  runMigrations,
  type AppliedMigrationRecord,
  type MigrationFile,
  type MigrationRunReport,
  type RunMigrationsOptions,
} from './db/migrator.js';
export type { PgPoolClientLike, PgPoolLike, PgQueryResult, PgQueryable } from './db/types.js';
export {
  createSyncHubServer,
  startSyncHubServer,
  type RunningSyncHub,
  type SyncHubServerDeps,
} from './server.js';
