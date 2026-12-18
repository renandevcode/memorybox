import { TenantContextError } from '../errors.js';
import type { PgPoolClientLike, PgPoolLike } from './types.js';

export interface TenantTxContext {
  readonly tenantId: string;
  readonly principalId: string;
}

export interface TenantTxOptions {
  readonly readOnly?: boolean;
}

function validateContextIdentifier(field: string, value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) {
    throw new TenantContextError(`${field} must be a non-empty string without NUL bytes.`);
  }
  return trimmed;
}

const SET_LOCAL_CONTEXT_SQL = `
SELECT
  set_config('app.tenant_id', $1, true),
  set_config('app.principal_id', $2, true)
`;

export async function withTenantTx<T>(
  pool: PgPoolLike,
  ctx: TenantTxContext,
  fn: (client: PgPoolClientLike) => Promise<T>,
  options: TenantTxOptions = {},
): Promise<T> {
  const tenantId = validateContextIdentifier('tenantId', ctx.tenantId);
  const principalId = validateContextIdentifier('principalId', ctx.principalId);

  const client = await pool.connect();
  let releaseError: Error | undefined;
  let txStarted = false;

  try {
    await client.query(options.readOnly === true ? 'BEGIN READ ONLY' : 'BEGIN');
    txStarted = true;

    await client.query(SET_LOCAL_CONTEXT_SQL, [tenantId, principalId]);

    const result = await fn(client);
    await client.query('COMMIT');
    txStarted = false;
    return result;
  } catch (error) {
    if (txStarted) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        // Destroy the connection so a broken/dirty transaction never returns to the pool
        releaseError = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
      }
    }
    throw error;
  } finally {
    client.release(releaseError);
  }
}
