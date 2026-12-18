import { describe, expect, it } from 'vitest';
import {
  PrivilegedRoleError,
  assertNonPrivilegedRole,
  type PgQueryable,
  type PgQueryResult,
} from '../src/index.js';

function createMockQueryable(rows: readonly Record<string, unknown>[]): PgQueryable {
  return {
    async query<Row extends object = Record<string, unknown>>(): Promise<PgQueryResult<Row>> {
      return {
        rows: rows as readonly Row[],
        rowCount: rows.length,
      };
    },
  };
}

describe('assertNonPrivilegedRole', () => {
  it('allows memorybox_app when rolsuper, rolbypassrls and privileged memberships are all false', async () => {
    const db = createMockQueryable([
      {
        role_name: 'memorybox_app',
        is_superuser: false,
        bypasses_rls: false,
        has_privileged_membership: false,
      },
    ]);

    const details = await assertNonPrivilegedRole(db);
    expect(details).toEqual({
      roleName: 'memorybox_app',
      isSuperuser: false,
      bypassesRls: false,
      hasPrivilegedMembership: false,
    });
  });

  it('rejects a SUPERUSER role such as postgres', async () => {
    const db = createMockQueryable([
      {
        role_name: 'postgres',
        is_superuser: true,
        bypasses_rls: true,
        has_privileged_membership: true,
      },
    ]);

    await expect(assertNonPrivilegedRole(db)).rejects.toThrow(PrivilegedRoleError);
  });

  it('rejects a non-superuser role that has BYPASSRLS enabled', async () => {
    const db = createMockQueryable([
      {
        role_name: 'sneaky_app',
        is_superuser: false,
        bypasses_rls: true,
        has_privileged_membership: false,
      },
    ]);

    await expect(assertNonPrivilegedRole(db)).rejects.toMatchObject({
      code: 'PRIVILEGED_DB_ROLE',
      details: {
        roleName: 'sneaky_app',
        bypassesRls: true,
      },
    });
  });

  it('rejects a role with inherited membership in a privileged role', async () => {
    const db = createMockQueryable([
      {
        role_name: 'memorybox_app',
        is_superuser: false,
        bypasses_rls: false,
        has_privileged_membership: true,
      },
    ]);

    await expect(assertNonPrivilegedRole(db)).rejects.toThrow(PrivilegedRoleError);
  });

  it('fails closed when pg_roles returns no row', async () => {
    const db = createMockQueryable([]);
    await expect(assertNonPrivilegedRole(db)).rejects.toThrow(PrivilegedRoleError);
  });
});
