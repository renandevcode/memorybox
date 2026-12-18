import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { err, ok, type ClientKind, type Result, type Scope } from '@memorybox/core';
import { FileTokenStore, type SessionRecord } from '@memorybox/daemon';
import { writeFileAtomic } from './backup.js';
import { resolveClientTokenPath } from './paths.js';

export const DEFAULT_LOCAL_SCOPES: readonly Scope[] = ['personal', 'project'];

export interface TokenPlanItem {
  readonly clientKind: ClientKind;
  readonly tokenFilePath: string;
  readonly action: 'reuse' | 'issue' | 'rotate';
}

export interface ProvisionedTokenItem {
  readonly clientKind: ClientKind;
  readonly tokenFilePath: string;
  readonly action: 'reused' | 'issued' | 'rotated';
  readonly tokenId: string;
}

export interface TokenInspectionItem {
  readonly clientKind: ClientKind;
  readonly tokenFilePath: string;
  readonly exists: boolean;
  readonly modeOctal: string | null;
  readonly securePermissions: boolean;
  readonly valid: boolean;
  readonly tokenId: string | null;
  readonly message: string;
}

export interface TokenSetupError {
  readonly code: 'TOKEN_SETUP_ERROR';
  readonly message: string;
}

async function readValidClientToken(
  store: FileTokenStore,
  tokenFilePath: string,
  expectedClientKind: ClientKind,
): Promise<{
  readonly exists: boolean;
  readonly modeOctal: string | null;
  readonly securePermissions: boolean;
  readonly session: SessionRecord | null;
  readonly reason: string;
}> {
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(tokenFilePath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        exists: false,
        modeOctal: null,
        securePermissions: false,
        session: null,
        reason: 'Token file does not exist',
      };
    }
    return {
      exists: false,
      modeOctal: null,
      securePermissions: false,
      session: null,
      reason: `Failed to stat token file: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }

  const mode = stat.mode & 0o777;
  const modeOctal = mode.toString(8).padStart(4, '0');
  const securePermissions = process.platform === 'win32' || (mode & 0o077) === 0;
  if (!securePermissions) {
    return {
      exists: true,
      modeOctal,
      securePermissions: false,
      session: null,
      reason: `Insecure permissions ${modeOctal} (expected 0600)`,
    };
  }

  let rawToken: string;
  try {
    rawToken = (await fs.readFile(tokenFilePath, 'utf8')).trim();
  } catch (cause) {
    return {
      exists: true,
      modeOctal,
      securePermissions: true,
      session: null,
      reason: `Failed to read token file: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }

  if (rawToken.length === 0) {
    return {
      exists: true,
      modeOctal,
      securePermissions: true,
      session: null,
      reason: 'Token file is empty',
    };
  }

  const verified = await store.verifyToken(rawToken);
  if (!verified.ok) {
    return {
      exists: true,
      modeOctal,
      securePermissions: true,
      session: null,
      reason: verified.error.message,
    };
  }

  if (verified.value === null) {
    return {
      exists: true,
      modeOctal,
      securePermissions: true,
      session: null,
      reason: 'Token is unknown or revoked in tokens.json',
    };
  }

  if (verified.value.client_kind !== expectedClientKind) {
    return {
      exists: true,
      modeOctal,
      securePermissions: true,
      session: null,
      reason: `Token client_kind mismatch (expected "${expectedClientKind}", got "${verified.value.client_kind}")`,
    };
  }

  return {
    exists: true,
    modeOctal,
    securePermissions: true,
    session: verified.value,
    reason: 'Valid active token',
  };
}

export async function planTokenProvisioning(options: {
  readonly tokenStorePath: string;
  readonly runDir: string;
  readonly clients: readonly ClientKind[];
  readonly rotate: boolean;
}): Promise<Result<TokenPlanItem[], TokenSetupError>> {
  const store = new FileTokenStore(options.tokenStorePath);
  const plan: TokenPlanItem[] = [];

  for (const clientKind of options.clients) {
    const tokenFilePath = resolveClientTokenPath(options.runDir, clientKind);
    const check = await readValidClientToken(store, tokenFilePath, clientKind);
    if (check.session !== null && !options.rotate) {
      plan.push({ clientKind, tokenFilePath, action: 'reuse' });
    } else if (check.exists && options.rotate) {
      plan.push({ clientKind, tokenFilePath, action: 'rotate' });
    } else {
      plan.push({ clientKind, tokenFilePath, action: 'issue' });
    }
  }

  return ok(plan);
}

export async function provisionClientTokens(options: {
  readonly tokenStorePath: string;
  readonly runDir: string;
  readonly clients: readonly ClientKind[];
  readonly userId: string;
  readonly allowedScopes?: readonly Scope[];
  readonly rotate: boolean;
}): Promise<Result<ProvisionedTokenItem[], TokenSetupError>> {
  const resolvedRunDir = path.resolve(options.runDir);
  try {
    await fs.mkdir(resolvedRunDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      await fs.chmod(resolvedRunDir, 0o700);
    }
  } catch (cause) {
    return err({
      code: 'TOKEN_SETUP_ERROR',
      message: `Failed to prepare run directory "${resolvedRunDir}": ${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }

  const store = new FileTokenStore(options.tokenStorePath);
  const scopes = options.allowedScopes ?? DEFAULT_LOCAL_SCOPES;
  const results: ProvisionedTokenItem[] = [];

  for (const clientKind of options.clients) {
    const tokenFilePath = resolveClientTokenPath(resolvedRunDir, clientKind);
    const check = await readValidClientToken(store, tokenFilePath, clientKind);

    if (check.session !== null && !options.rotate) {
      results.push({
        clientKind,
        tokenFilePath,
        action: 'reused',
        tokenId: check.session.token_id,
      });
      continue;
    }

    if (options.rotate) {
      const existingRecords = await store.listRecords();
      if (!existingRecords.ok) {
        return err({
          code: 'TOKEN_SETUP_ERROR',
          message: existingRecords.error.message,
        });
      }
      for (const record of existingRecords.value) {
        if (record.client_kind === clientKind && record.revoked_at === null) {
          const revoked = await store.revokeToken(record.token_id);
          if (!revoked.ok) {
            return err({
              code: 'TOKEN_SETUP_ERROR',
              message: revoked.error.message,
            });
          }
        }
      }
    }

    const issued = await store.issueToken({
      client_kind: clientKind,
      user_id: options.userId,
      allowed_scopes: scopes,
    });
    if (!issued.ok) {
      return err({
        code: 'TOKEN_SETUP_ERROR',
        message: issued.error.message,
      });
    }

    const written = await writeFileAtomic(tokenFilePath, `${issued.value.rawToken}\n`, 0o600);
    if (!written.ok) {
      return err({
        code: 'TOKEN_SETUP_ERROR',
        message: written.error.message,
      });
    }

    results.push({
      clientKind,
      tokenFilePath,
      action: options.rotate && check.exists ? 'rotated' : 'issued',
      tokenId: issued.value.record.token_id,
    });
  }

  return ok(results);
}

export async function revokeClientTokens(options: {
  readonly tokenStorePath: string;
  readonly runDir: string;
  readonly clients: readonly ClientKind[];
}): Promise<
  Result<{ readonly revokedIds: string[]; readonly removedFiles: string[] }, TokenSetupError>
> {
  const store = new FileTokenStore(options.tokenStorePath);
  const clientSet = new Set<ClientKind>(options.clients);
  const revokedIds: string[] = [];
  const removedFiles: string[] = [];

  const recordsResult = await store.listRecords();
  if (!recordsResult.ok) {
    return err({
      code: 'TOKEN_SETUP_ERROR',
      message: recordsResult.error.message,
    });
  }

  for (const record of recordsResult.value) {
    if (clientSet.has(record.client_kind) && record.revoked_at === null) {
      const revoked = await store.revokeToken(record.token_id);
      if (!revoked.ok) {
        return err({
          code: 'TOKEN_SETUP_ERROR',
          message: revoked.error.message,
        });
      }
      if (revoked.value) {
        revokedIds.push(record.token_id);
      }
    }
  }

  for (const clientKind of options.clients) {
    const tokenFilePath = resolveClientTokenPath(options.runDir, clientKind);
    try {
      await fs.unlink(tokenFilePath);
      removedFiles.push(tokenFilePath);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') {
        return err({
          code: 'TOKEN_SETUP_ERROR',
          message: `Failed to remove token file "${tokenFilePath}": ${cause instanceof Error ? cause.message : String(cause)}`,
        });
      }
    }
  }

  return ok({ revokedIds, removedFiles });
}

export async function inspectClientTokens(options: {
  readonly tokenStorePath: string;
  readonly runDir: string;
  readonly clients: readonly ClientKind[];
}): Promise<{
  readonly storeExists: boolean;
  readonly storeModeOctal: string | null;
  readonly storeSecurePermissions: boolean;
  readonly storeError: string | null;
  readonly items: readonly TokenInspectionItem[];
}> {
  let storeExists = false;
  let storeModeOctal: string | null = null;
  let storeSecurePermissions = false;
  let storeError: string | null = null;

  try {
    const stat = await fs.stat(options.tokenStorePath);
    storeExists = true;
    const mode = stat.mode & 0o777;
    storeModeOctal = mode.toString(8).padStart(4, '0');
    storeSecurePermissions = process.platform === 'win32' || (mode & 0o077) === 0;
    if (!storeSecurePermissions) {
      storeError = `Token store has insecure permissions ${storeModeOctal} (expected 0600)`;
    }
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') {
      storeError = `Failed to inspect token store: ${cause instanceof Error ? cause.message : String(cause)}`;
    }
  }

  const store = new FileTokenStore(options.tokenStorePath);
  if (storeExists && storeError === null) {
    const listed = await store.listRecords();
    if (!listed.ok) {
      storeError = listed.error.message;
    }
  }

  const items: TokenInspectionItem[] = [];
  for (const clientKind of options.clients) {
    const tokenFilePath = resolveClientTokenPath(options.runDir, clientKind);
    const check = await readValidClientToken(store, tokenFilePath, clientKind);
    items.push({
      clientKind,
      tokenFilePath,
      exists: check.exists,
      modeOctal: check.modeOctal,
      securePermissions: check.securePermissions,
      valid: check.session !== null,
      tokenId: check.session?.token_id ?? null,
      message: check.reason,
    });
  }

  return {
    storeExists,
    storeModeOctal,
    storeSecurePermissions,
    storeError,
    items,
  };
}
