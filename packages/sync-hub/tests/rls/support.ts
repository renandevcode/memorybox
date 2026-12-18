import { randomUUID } from 'node:crypto';
import {
  assertNonPrivilegedRole,
  createPgPool,
  runMigrations,
  withTenantTx,
  type PgPoolClientLike,
  type PgPoolLike,
} from '../../src/index.js';

/**
 * Fail-closed guard: the RLS suite must never be silently skipped. Missing
 * configuration throws at import time, which fails the whole run.
 */
function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') {
    throw new Error(
      `pnpm test:rls requires a real PostgreSQL 16: ${name} is not set. ` +
        'Configure APP_DATABASE_URL, MIGRATOR_DATABASE_URL and POSTGRES_SUPERUSER_URL ' +
        '(see packages/sync-hub/.env.example and docker-compose.yml).',
    );
  }
  return value;
}

export const RLS_ENV = {
  appDatabaseUrl: requireEnv('APP_DATABASE_URL'),
  migratorDatabaseUrl: requireEnv('MIGRATOR_DATABASE_URL'),
  superuserDatabaseUrl: requireEnv('POSTGRES_SUPERUSER_URL'),
} as const;

export const TENANT_TABLES = [
  { table: 'tenants', tenantColumn: 'id' },
  { table: 'memberships', tenantColumn: 'tenant_id' },
  { table: 'projects', tenantColumn: 'tenant_id' },
  { table: 'memory_events', tenantColumn: 'tenant_id' },
  { table: 'memory_items', tenantColumn: 'tenant_id' },
  { table: 'team_notifications', tenantColumn: 'tenant_id' },
] as const;

export interface RlsHarness {
  /** Runtime role pool (memorybox_app): every behavioural assertion uses this. */
  readonly appPool: PgPoolLike;
  /** Superuser pool: ONLY for seeding fixtures and out-of-band verification. */
  readonly fixturePool: PgPoolLike;
  close(): Promise<void>;
}

export async function openRlsHarness(appPoolMax = 4): Promise<RlsHarness> {
  const migratorPool = createPgPool(RLS_ENV.migratorDatabaseUrl, {
    max: 1,
    applicationName: 'memorybox-rls-migrator',
  });
  try {
    await runMigrations(migratorPool);
  } finally {
    await migratorPool.end();
  }

  const appPool = createPgPool(RLS_ENV.appDatabaseUrl, {
    max: appPoolMax,
    applicationName: 'memorybox-rls-app',
  });
  const fixturePool = createPgPool(RLS_ENV.superuserDatabaseUrl, {
    max: 2,
    applicationName: 'memorybox-rls-fixtures',
  });

  // Prove behavioural tests really run as the non-privileged runtime role.
  const role = await assertNonPrivilegedRole(appPool);
  if (role.roleName !== 'memorybox_app') {
    throw new Error(`APP_DATABASE_URL must connect as memorybox_app, got ${role.roleName}.`);
  }

  return {
    appPool,
    fixturePool,
    async close() {
      await Promise.all([appPool.end(), fixturePool.end()]);
    },
  };
}

export const RUN_ID = randomUUID().replace(/-/g, '').slice(0, 12);

export type FixtureRole = 'owner' | 'admin' | 'member' | 'viewer' | 'revoked';

export interface TenantFixture {
  readonly label: string;
  readonly tenantId: string;
  readonly aclVersion: number;
  readonly principals: Readonly<Record<FixtureRole, string>>;
  readonly projectId: string;
  /** Project-scoped active item. */
  readonly itemId: string;
  /** Org-scoped (project_id NULL) proposed item. */
  readonly orgItemId: string;
  readonly notificationId: string;
  readonly operationIds: readonly string[];
  /** A word that only appears in this tenant's items (FTS probes). */
  readonly secretWord: string;
}

export interface SeedTenantOptions {
  readonly aclVersion?: number;
  /** Role held by the revoked principal (default `admin`: revocation beats any role). */
  readonly revokedRole?: 'owner' | 'admin' | 'member' | 'viewer';
}

/** Seeds one tenant with data in all 6 RLS tables. Runs as superuser (fixtures only). */
export async function seedTenant(
  fixturePool: PgPoolLike,
  label: string,
  options: SeedTenantOptions = {},
): Promise<TenantFixture> {
  const id = (kind: string) => `${kind}_${label}_${RUN_ID}`;
  const tenantId = id('ten');
  const aclVersion = options.aclVersion ?? 1;
  const principals: Record<FixtureRole, string> = {
    owner: id('usr_owner'),
    admin: id('usr_admin'),
    member: id('usr_member'),
    viewer: id('usr_viewer'),
    revoked: id('usr_revoked'),
  };
  const projectId = id('prj');
  const itemId = id('itm');
  const orgItemId = id('itm_org');
  const notificationId = id('ntf');
  const operationIds = [id('op1'), id('op2')];
  const secretWord = `segredo${label}${RUN_ID}`;

  const client = await fixturePool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'INSERT INTO tenants (id, slug, name, acl_version) VALUES ($1, $1, $2, $3)',
      [tenantId, `Tenant ${label}`, aclVersion],
    );
    for (const [role, principalId] of Object.entries(principals) as [FixtureRole, string][]) {
      await client.query('INSERT INTO principals (id, email, display_name) VALUES ($1, $2, $3)', [
        principalId,
        `${principalId}@example.test`,
        `${label} ${role}`,
      ]);
      const dbRole = role === 'revoked' ? (options.revokedRole ?? 'admin') : role;
      await client.query(
        `INSERT INTO memberships (tenant_id, principal_id, role, revoked_at)
         VALUES ($1, $2, $3, $4)`,
        [tenantId, principalId, dbRole, role === 'revoked' ? new Date() : null],
      );
    }
    await client.query('INSERT INTO projects (id, tenant_id, slug, name) VALUES ($1, $2, $3, $4)', [
      projectId,
      tenantId,
      `proj-${label}`,
      `Project ${label}`,
    ]);
    await insertItem(client, {
      id: itemId,
      tenantId,
      projectId,
      scope: 'project',
      lifecycle: 'active',
      title: `Decisão ${secretWord}`,
    });
    await insertItem(client, {
      id: orgItemId,
      tenantId,
      projectId: null,
      scope: 'org',
      lifecycle: 'proposed',
      title: `Proposta org ${secretWord}`,
    });
    for (const [index, operationId] of operationIds.entries()) {
      await client.query(
        `INSERT INTO memory_events
           (operation_id, tenant_id, project_id, entity_id, actor_id, device_id,
            operation_type, expected_version, resulting_version, payload_json, provenance_json)
         VALUES ($1, $2, $3, $4, $5, 'dev_fixture', 'PROPOSE_ITEM', 0, 1, '{}'::jsonb, '{}'::jsonb)`,
        [
          operationId,
          tenantId,
          index === 0 ? projectId : null,
          index === 0 ? itemId : orgItemId,
          principals.member,
        ],
      );
    }
    await client.query(
      `INSERT INTO team_notifications
         (id, tenant_id, project_id, from_principal_id, to_principal_id, summary,
          ref_memory_id, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + interval '1 day')`,
      [
        notificationId,
        tenantId,
        projectId,
        principals.member,
        principals.owner,
        `Aviso ${secretWord}`,
        itemId,
      ],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  return {
    label,
    tenantId,
    aclVersion,
    principals,
    projectId,
    itemId,
    orgItemId,
    notificationId,
    operationIds,
    secretWord,
  };
}

export interface ItemSpec {
  readonly id: string;
  readonly tenantId: string;
  readonly projectId: string | null;
  readonly scope: 'project' | 'org';
  readonly lifecycle: 'proposed' | 'active';
  readonly title: string;
  readonly origin?: 'human' | 'agent';
}

export async function insertItem(client: PgPoolClientLike, spec: ItemSpec): Promise<void> {
  await client.query(
    `INSERT INTO memory_items
       (id, tenant_id, project_id, scope, epistemic_type, lifecycle, origin,
        title, summary, body_md, provenance_json, content_hash)
     VALUES ($1, $2, $3, $4, 'decision', $5, $6, $7, $7, $7, '{}'::jsonb, $8)`,
    [
      spec.id,
      spec.tenantId,
      spec.projectId,
      spec.scope,
      spec.lifecycle,
      spec.origin ?? 'human',
      spec.title,
      `sha256:${spec.id}`,
    ],
  );
}

/** Removes fixture rows (superuser; memory_events is append-only for memorybox_app). */
export async function dropTenants(
  fixturePool: PgPoolLike,
  tenantIds: readonly string[],
): Promise<void> {
  if (tenantIds.length === 0) {
    return;
  }
  const client = await fixturePool.connect();
  try {
    await client.query('BEGIN');
    for (const table of [
      'team_notifications',
      'memory_events',
      'memory_items',
      'projects',
      'memberships',
    ]) {
      await client.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1::text[])`, [tenantIds]);
    }
    await client.query('DELETE FROM tenants WHERE id = ANY($1::text[])', [tenantIds]);
    await client.query(`DELETE FROM principals WHERE id LIKE 'usr\\_%' AND id LIKE $1`, [
      `%\\_${RUN_ID}`,
    ]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Out-of-band snapshot of everything a tenant owns (superuser view). */
export async function snapshotTenant(
  fixturePool: PgPoolLike,
  tenantId: string,
): Promise<Record<string, unknown[]>> {
  const snapshot: Record<string, unknown[]> = {};
  for (const { table, tenantColumn } of TENANT_TABLES) {
    const result = await fixturePool.query<{ row: string }>(
      `SELECT row_to_json(t)::text AS row FROM ${table} t WHERE ${tenantColumn} = $1 ORDER BY 1`,
      [tenantId],
    );
    snapshot[table] = result.rows.map((r) => r.row);
  }
  return snapshot;
}

/** Runs `fn` as memorybox_app inside `withTenantTx` for `fixture`'s tenant. */
export function asTenant<T>(
  pool: PgPoolLike,
  fixture: TenantFixture,
  fn: (client: PgPoolClientLike) => Promise<T>,
  principal: FixtureRole = 'owner',
): Promise<T> {
  return withTenantTx(
    pool,
    { tenantId: fixture.tenantId, principalId: fixture.principals[principal] },
    fn,
  );
}

/** Sentinel used to force a ROLLBACK after a successful statement. */
export class ForcedRollback extends Error {
  public constructor() {
    super('forced rollback');
  }
}
