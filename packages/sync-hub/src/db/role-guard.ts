import { PrivilegedRoleError, type PrivilegedRoleDetails } from '../errors.js';
import type { PgQueryable } from './types.js';

interface RoleGuardRow {
  readonly role_name: string;
  readonly is_superuser: boolean;
  readonly bypasses_rls: boolean;
  readonly has_privileged_membership: boolean;
}

const INSPECT_ROLE_SQL = `
SELECT
  current_user::text AS role_name,
  r.rolsuper AS is_superuser,
  r.rolbypassrls AS bypasses_rls,
  EXISTS (
    SELECT 1
    FROM pg_roles priv
    WHERE (priv.rolsuper OR priv.rolbypassrls)
      AND pg_has_role(current_user, priv.oid, 'MEMBER')
  ) AS has_privileged_membership
FROM pg_roles r
WHERE r.rolname = current_user
`;

export async function inspectCurrentRole(queryable: PgQueryable): Promise<PrivilegedRoleDetails> {
  const result = await queryable.query<RoleGuardRow>(INSPECT_ROLE_SQL);
  const row = result.rows[0];
  if (!row) {
    throw new PrivilegedRoleError('Unable to verify current PostgreSQL role from pg_roles.', {
      roleName: '<unknown>',
      isSuperuser: true,
      bypassesRls: true,
      hasPrivilegedMembership: true,
    });
  }

  return {
    roleName: row.role_name,
    isSuperuser: Boolean(row.is_superuser),
    bypassesRls: Boolean(row.bypasses_rls),
    hasPrivilegedMembership: Boolean(row.has_privileged_membership),
  };
}

export async function assertNonPrivilegedRole(
  queryable: PgQueryable,
): Promise<PrivilegedRoleDetails> {
  const details = await inspectCurrentRole(queryable);
  if (details.isSuperuser || details.bypassesRls || details.hasPrivilegedMembership) {
    const flags: string[] = [];
    if (details.isSuperuser) flags.push('SUPERUSER');
    if (details.bypassesRls) flags.push('BYPASSRLS');
    if (details.hasPrivilegedMembership) flags.push('PRIVILEGED_ROLE_MEMBERSHIP');

    throw new PrivilegedRoleError(
      `Refusing to start Sync Hub with privileged PostgreSQL role "${details.roleName}" (${flags.join(', ')}). Configure APP_DATABASE_URL to use a NOSUPERUSER NOBYPASSRLS role such as memorybox_app.`,
      details,
    );
  }

  return details;
}
