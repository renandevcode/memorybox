import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  ClientKindSchema,
  IsoUtcDatetimeSchema,
  ScopeSchema,
  UlidSchema,
  err,
  generateUlid,
  ok,
  type ClientKind,
  type Result,
  type Scope,
} from '@memorybox/core';
import { z } from 'zod';
import { DaemonError } from '../errors.js';

export const TOKEN_PREFIX = 'mb_tok_';

export const DAEMON_CAPABILITIES = [
  'events:append',
  'context:compile',
  'work:link',
  'work:checkpoint',
  'notes:capture',
  'facts:activate',
] as const;
export const DaemonCapabilitySchema = z.enum(DAEMON_CAPABILITIES);
export type DaemonCapability = z.infer<typeof DaemonCapabilitySchema>;

export const DEFAULT_ORCHESTRATOR_CAPABILITIES: readonly DaemonCapability[] = [
  'events:append',
  'context:compile',
  'work:link',
  'work:checkpoint',
  'notes:capture',
];

export const SessionRecordSchema = z.object({
  token_id: UlidSchema,
  token_hash: z.string().regex(/^[0-9a-f]{64}$/),
  client_kind: ClientKindSchema,
  user_id: z.string().trim().min(1),
  allowed_scopes: z.array(ScopeSchema).min(1),
  capabilities: z.array(DaemonCapabilitySchema).optional(),
  tenant_id: z.string().min(1).nullable(),
  allowed_project_ids: z.array(z.string().min(1)).nullable(),
  created_at: IsoUtcDatetimeSchema,
  revoked_at: IsoUtcDatetimeSchema.nullable(),
});

type StoredTokenRecord = z.infer<typeof SessionRecordSchema>;

const TokenFileSchema = z.object({
  version: z.literal(1),
  tokens: z.array(SessionRecordSchema),
});

export interface SessionRecord {
  readonly token_id: string;
  readonly client_kind: ClientKind;
  readonly user_id: string;
  readonly allowed_scopes: readonly Scope[];
  readonly capabilities?: readonly DaemonCapability[];
  readonly tenant_id: string | null;
  readonly allowed_project_ids: readonly string[] | null;
  readonly created_at: string;
  readonly revoked_at: string | null;
}

export interface IssueTokenInput {
  readonly client_kind: ClientKind;
  readonly user_id: string;
  readonly allowed_scopes: readonly Scope[];
  readonly capabilities?: readonly DaemonCapability[];
  readonly tenant_id?: string | null;
  readonly allowed_project_ids?: readonly string[] | null;
}

export interface IssuedToken {
  readonly rawToken: string;
  readonly record: SessionRecord;
}

export interface TokenStore {
  verifyToken(rawToken: string): Promise<Result<SessionRecord | null, DaemonError>>;
  issueToken(input: IssueTokenInput): Promise<Result<IssuedToken, DaemonError>>;
  revokeToken(tokenId: string): Promise<Result<boolean, DaemonError>>;
  listRecords(): Promise<Result<SessionRecord[], DaemonError>>;
}

function hashTokenHex(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function constantTimeHexEqual(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length) {
    return false;
  }
  const aBuf = Buffer.from(aHex, 'hex');
  const bBuf = Buffer.from(bHex, 'hex');
  if (aBuf.length !== bBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function toPublicRecord(stored: StoredTokenRecord): SessionRecord {
  return {
    token_id: stored.token_id,
    client_kind: stored.client_kind,
    user_id: stored.user_id,
    allowed_scopes: [...stored.allowed_scopes],
    ...(stored.capabilities !== undefined ? { capabilities: [...stored.capabilities] } : {}),
    tenant_id: stored.tenant_id,
    allowed_project_ids:
      stored.allowed_project_ids === null ? null : [...stored.allowed_project_ids],
    created_at: stored.created_at,
    revoked_at: stored.revoked_at,
  };
}

/**
 * File-backed 0600 TokenStore for Linux/macOS MVP.
 * Stores only SHA-256 hashes of tokens; ready to be replaced or backed by an OS Keychain store.
 */
export class FileTokenStore implements TokenStore {
  public readonly filePath: string;

  public constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
  }

  public async verifyToken(rawToken: string): Promise<Result<SessionRecord | null, DaemonError>> {
    if (rawToken.length === 0 || !rawToken.startsWith(TOKEN_PREFIX)) {
      return ok(null);
    }

    const loaded = await this.loadRecords();
    if (!loaded.ok) {
      return loaded;
    }

    const candidateHash = hashTokenHex(rawToken);
    let matched: StoredTokenRecord | null = null;
    for (const record of loaded.value) {
      if (constantTimeHexEqual(record.token_hash, candidateHash)) {
        matched = record;
      }
    }

    if (matched === null || matched.revoked_at !== null) {
      return ok(null);
    }

    return ok(toPublicRecord(matched));
  }

  public async issueToken(input: IssueTokenInput): Promise<Result<IssuedToken, DaemonError>> {
    const uniqueScopes = [...new Set(input.allowed_scopes)];
    if (uniqueScopes.length === 0) {
      return err(
        new DaemonError('TOKEN_STORE_ERROR', 'allowed_scopes must contain at least one scope'),
      );
    }

    let resolvedCapabilities: DaemonCapability[] | undefined;
    if (input.client_kind === 'orchestrator') {
      const requested =
        input.capabilities !== undefined
          ? [...new Set(input.capabilities)]
          : [...DEFAULT_ORCHESTRATOR_CAPABILITIES];
      if (requested.includes('facts:activate')) {
        return err(
          new DaemonError(
            'FORBIDDEN',
            'Orchestrator tokens must never receive the "facts:activate" capability (SEC-001)',
          ),
        );
      }
      if (requested.length === 0) {
        return err(
          new DaemonError(
            'TOKEN_STORE_ERROR',
            'Orchestrator tokens must declare at least one allowed capability',
          ),
        );
      }
      resolvedCapabilities = requested;
    } else if (input.capabilities !== undefined) {
      resolvedCapabilities = [...new Set(input.capabilities)];
    }

    const loaded = await this.loadRecords();
    if (!loaded.ok) {
      return loaded;
    }

    const rawToken = `${TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
    const storedRecord: StoredTokenRecord = {
      token_id: generateUlid(),
      token_hash: hashTokenHex(rawToken),
      client_kind: input.client_kind,
      user_id: input.user_id.trim(),
      allowed_scopes: uniqueScopes,
      ...(resolvedCapabilities !== undefined ? { capabilities: resolvedCapabilities } : {}),
      tenant_id: input.tenant_id ?? null,
      allowed_project_ids:
        input.allowed_project_ids === undefined || input.allowed_project_ids === null
          ? null
          : [...new Set(input.allowed_project_ids)],
      created_at: new Date().toISOString(),
      revoked_at: null,
    };

    const validated = SessionRecordSchema.safeParse(storedRecord);
    if (!validated.success) {
      return err(
        new DaemonError('TOKEN_STORE_ERROR', 'Invalid token record parameters', {
          details: { issues: validated.error.issues },
        }),
      );
    }

    const updated = [...loaded.value, validated.data];
    const saved = await this.saveRecords(updated);
    if (!saved.ok) {
      return saved;
    }

    return ok({
      rawToken,
      record: toPublicRecord(validated.data),
    });
  }

  public async revokeToken(tokenId: string): Promise<Result<boolean, DaemonError>> {
    const loaded = await this.loadRecords();
    if (!loaded.ok) {
      return loaded;
    }

    let found = false;
    const now = new Date().toISOString();
    const updated = loaded.value.map((record) => {
      if (record.token_id === tokenId) {
        found = true;
        return record.revoked_at === null ? { ...record, revoked_at: now } : record;
      }
      return record;
    });

    if (!found) {
      return ok(false);
    }

    const saved = await this.saveRecords(updated);
    if (!saved.ok) {
      return saved;
    }

    return ok(true);
  }

  public async listRecords(): Promise<Result<SessionRecord[], DaemonError>> {
    const loaded = await this.loadRecords();
    if (!loaded.ok) {
      return loaded;
    }
    return ok(loaded.value.map(toPublicRecord));
  }

  private async loadRecords(): Promise<Result<StoredTokenRecord[], DaemonError>> {
    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(this.filePath);
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return ok([]);
      }
      return err(
        new DaemonError('TOKEN_STORE_ERROR', `Failed to stat token store "${this.filePath}"`, {
          cause,
        }),
      );
    }

    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      return err(
        new DaemonError(
          'TOKEN_STORE_ERROR',
          `Token store "${this.filePath}" has insecure permissions (expected 0600)`,
          { details: { mode: (stat.mode & 0o777).toString(8) } },
        ),
      );
    }

    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (cause) {
      return err(
        new DaemonError('TOKEN_STORE_ERROR', `Failed to read token store "${this.filePath}"`, {
          cause,
        }),
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw) as unknown;
    } catch (cause) {
      return err(
        new DaemonError('TOKEN_STORE_ERROR', 'Token store file contains invalid JSON', { cause }),
      );
    }

    const parsed = TokenFileSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return err(
        new DaemonError('TOKEN_STORE_ERROR', 'Token store file failed schema validation', {
          details: { issues: parsed.error.issues },
        }),
      );
    }

    return ok(parsed.data.tokens);
  }

  private async saveRecords(
    records: readonly StoredTokenRecord[],
  ): Promise<Result<void, DaemonError>> {
    const dir = path.dirname(this.filePath);
    const tempPath = path.join(
      dir,
      `.tokens.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
    );

    try {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const payload = JSON.stringify({ version: 1, tokens: records }, null, 2) + '\n';
      const handle = await fs.open(tempPath, 'wx', 0o600);
      try {
        await handle.writeFile(payload, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.chmod(tempPath, 0o600);
      await fs.rename(tempPath, this.filePath);
      return ok(undefined);
    } catch (cause) {
      try {
        await fs.unlink(tempPath);
      } catch {
        // Ignore cleanup failure for temporary file.
      }
      return err(
        new DaemonError('TOKEN_STORE_ERROR', `Failed to write token store "${this.filePath}"`, {
          cause,
        }),
      );
    }
  }
}
