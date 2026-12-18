import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { err, ok, type Result } from '@memorybox/core';
import { StorageError } from '../errors.js';

export const DEK_BYTE_LENGTH = 32;
export const DEK_SERVICE_NAME = 'memorybox.corporate.dek';
export const ALLOW_FILE_KEYSTORE_ENV = 'MEMORYBOX_ALLOW_FILE_KEYSTORE';

const SAFE_TENANT_ID_REGEX = /^[A-Za-z0-9._-]{1,128}$/;
const HEX_DEK_REGEX = /^[0-9a-fA-F]{64}$/;
const DEFAULT_EXEC_TIMEOUT_MS = 5_000;
const MAX_EXEC_BUFFER_BYTES = 64 * 1024;

export interface DekKeyStore {
  readonly backendName: string;
  getDek(tenantId: string): Promise<Result<Buffer | null, StorageError>>;
  setDek(tenantId: string, dek: Buffer): Promise<Result<void, StorageError>>;
  deleteDek(tenantId: string): Promise<Result<boolean, StorageError>>;
}

export interface ExecFileRequest {
  readonly file: string;
  readonly args: readonly string[];
  readonly stdin?: string;
  readonly timeoutMs?: number;
}

export interface ExecFileResponse {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly errorCode?: string;
}

export type ExecFileRunner = (request: ExecFileRequest) => Promise<ExecFileResponse>;

export function validateTenantId(tenantId: string): Result<string, StorageError> {
  if (
    typeof tenantId !== 'string' ||
    tenantId === '.' ||
    tenantId === '..' ||
    !SAFE_TENANT_ID_REGEX.test(tenantId)
  ) {
    return err(
      new StorageError(
        'INVALID_TENANT_ID',
        'Tenant identifier must match [A-Za-z0-9._-]{1,128} and cannot be "." or ".."',
      ),
    );
  }
  return ok(tenantId);
}

export function validateDekBuffer(dek: Buffer): Result<Buffer, StorageError> {
  if (!Buffer.isBuffer(dek) || dek.length !== DEK_BYTE_LENGTH) {
    return err(
      new StorageError('INVALID_DEK', `DEK must be a Buffer of exactly ${DEK_BYTE_LENGTH} bytes`),
    );
  }
  return ok(dek);
}

function parseHexDek(raw: string): Result<Buffer, StorageError> {
  const trimmed = raw.trim();
  if (!HEX_DEK_REGEX.test(trimmed)) {
    return err(
      new StorageError(
        'INVALID_DEK',
        'Stored DEK material is malformed (expected 64 hex characters)',
      ),
    );
  }
  return ok(Buffer.from(trimmed, 'hex'));
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

export const defaultExecFileRunner: ExecFileRunner = (request) => {
  return new Promise<ExecFileResponse>((resolve) => {
    const child = execFile(
      request.file,
      [...request.args],
      {
        timeout: request.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
        maxBuffer: MAX_EXEC_BUFFER_BYTES,
        encoding: 'utf8',
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({
            exitCode: 0,
            stdout: stdout ?? '',
            stderr: stderr ?? '',
          });
          return;
        }

        const errObj = error as NodeJS.ErrnoException & { code?: string | number };
        const numericCode = typeof errObj.code === 'number' ? errObj.code : null;
        const stringCode = typeof errObj.code === 'string' ? errObj.code : undefined;

        resolve({
          exitCode: numericCode ?? (typeof child.exitCode === 'number' ? child.exitCode : 1),
          stdout: stdout ?? '',
          stderr: stderr ?? '',
          errorCode: stringCode,
        });
      },
    );

    if (request.stdin !== undefined && child.stdin !== null) {
      child.stdin.on('error', () => {
        // Ignore broken pipe when child exits early (e.g., ENOENT or rejected command).
      });
      child.stdin.end(request.stdin, 'utf8');
    } else if (child.stdin !== null) {
      child.stdin.end();
    }
  });
};

export interface NativeKeyStoreOptions {
  readonly serviceName?: string;
  readonly runner?: ExecFileRunner;
  readonly timeoutMs?: number;
}

/**
 * macOS Keychain backend using `/usr/bin/security` via `execFile` (no shell).
 * Uses `security -i` via stdin for `setDek` so key material never appears in `argv`/`ps`.
 */
export class MacOsKeychainDekKeyStore implements DekKeyStore {
  public readonly backendName = 'macos-keychain';
  private readonly serviceName: string;
  private readonly runner: ExecFileRunner;
  private readonly timeoutMs: number;

  public constructor(options: NativeKeyStoreOptions = {}) {
    this.serviceName = options.serviceName ?? DEK_SERVICE_NAME;
    this.runner = options.runner ?? defaultExecFileRunner;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  }

  public async getDek(tenantId: string): Promise<Result<Buffer | null, StorageError>> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }

    const res = await this.runner({
      file: 'security',
      args: ['find-generic-password', '-s', this.serviceName, '-a', validTenant.value, '-w'],
      timeoutMs: this.timeoutMs,
    });

    if (res.errorCode === 'ENOENT') {
      return err(
        new StorageError(
          'KEYSTORE_UNAVAILABLE',
          'macOS Keychain CLI ("security") is not available on this host',
        ),
      );
    }

    if (res.exitCode === 44 || res.stderr.toLowerCase().includes('could not be found')) {
      return ok(null);
    }

    if (res.exitCode !== 0) {
      return err(
        new StorageError(
          'KEYSTORE_ERROR',
          `macOS Keychain failed to read DEK for tenant "${validTenant.value}" (exit=${String(res.exitCode)})`,
        ),
      );
    }

    return parseHexDek(res.stdout);
  }

  public async setDek(tenantId: string, dek: Buffer): Promise<Result<void, StorageError>> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }
    const validDek = validateDekBuffer(dek);
    if (!validDek.ok) {
      return validDek;
    }

    const hex = validDek.value.toString('hex');
    const commandLine = `add-generic-password -U -s ${this.serviceName} -a ${validTenant.value} -w ${hex}\n`;
    const res = await this.runner({
      file: 'security',
      args: ['-i'],
      stdin: commandLine,
      timeoutMs: this.timeoutMs,
    });

    if (res.errorCode === 'ENOENT') {
      return err(
        new StorageError(
          'KEYSTORE_UNAVAILABLE',
          'macOS Keychain CLI ("security") is not available on this host',
        ),
      );
    }

    if (res.exitCode !== 0) {
      return err(
        new StorageError(
          'KEYSTORE_ERROR',
          `macOS Keychain failed to store DEK for tenant "${validTenant.value}" (exit=${String(res.exitCode)})`,
        ),
      );
    }

    return ok(undefined);
  }

  public async deleteDek(tenantId: string): Promise<Result<boolean, StorageError>> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }

    const res = await this.runner({
      file: 'security',
      args: ['delete-generic-password', '-s', this.serviceName, '-a', validTenant.value],
      timeoutMs: this.timeoutMs,
    });

    if (res.errorCode === 'ENOENT') {
      return err(
        new StorageError(
          'KEYSTORE_UNAVAILABLE',
          'macOS Keychain CLI ("security") is not available on this host',
        ),
      );
    }

    if (res.exitCode === 44 || res.stderr.toLowerCase().includes('could not be found')) {
      return ok(false);
    }

    if (res.exitCode !== 0) {
      return err(
        new StorageError(
          'KEYSTORE_ERROR',
          `macOS Keychain failed to delete DEK for tenant "${validTenant.value}" (exit=${String(res.exitCode)})`,
        ),
      );
    }

    return ok(true);
  }
}

function isLinuxSecretServiceUnavailable(res: ExecFileResponse): boolean {
  if (res.errorCode === 'ENOENT') {
    return true;
  }
  const lower = res.stderr.toLowerCase();
  return (
    lower.includes('cannot autolaunch d-bus') ||
    lower.includes('dbus') ||
    lower.includes('org.freedesktop.secrets') ||
    lower.includes('no such interface') ||
    lower.includes('cannot open display') ||
    lower.includes('gdbus.error') ||
    lower.includes('no default keyring') ||
    lower.includes('the name org.freedesktop.secrets was not provided')
  );
}

/**
 * Linux Secret Service backend using `secret-tool` (libsecret) via `execFile`.
 * Fail-closed on headless hosts without D-Bus / Secret Service (`KEYSTORE_UNAVAILABLE`).
 */
export class LinuxSecretToolDekKeyStore implements DekKeyStore {
  public readonly backendName = 'linux-secret-tool';
  private readonly serviceName: string;
  private readonly runner: ExecFileRunner;
  private readonly timeoutMs: number;

  public constructor(options: NativeKeyStoreOptions = {}) {
    this.serviceName = options.serviceName ?? DEK_SERVICE_NAME;
    this.runner = options.runner ?? defaultExecFileRunner;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  }

  public async getDek(tenantId: string): Promise<Result<Buffer | null, StorageError>> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }

    const res = await this.runner({
      file: 'secret-tool',
      args: ['lookup', 'service', this.serviceName, 'tenant_id', validTenant.value],
      timeoutMs: this.timeoutMs,
    });

    if (isLinuxSecretServiceUnavailable(res)) {
      return err(
        new StorageError(
          'KEYSTORE_UNAVAILABLE',
          `Linux Secret Service (secret-tool / D-Bus) is unavailable. Configure a keyring service or explicitly set ${ALLOW_FILE_KEYSTORE_ENV}=1 for 0600 file-based key storage on headless hosts.`,
        ),
      );
    }

    if (res.exitCode === 1 && res.stdout.trim().length === 0) {
      return ok(null);
    }

    if (res.exitCode !== 0) {
      return err(
        new StorageError(
          'KEYSTORE_ERROR',
          `secret-tool failed to read DEK for tenant "${validTenant.value}" (exit=${String(res.exitCode)})`,
        ),
      );
    }

    if (res.stdout.trim().length === 0) {
      return ok(null);
    }

    return parseHexDek(res.stdout);
  }

  public async setDek(tenantId: string, dek: Buffer): Promise<Result<void, StorageError>> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }
    const validDek = validateDekBuffer(dek);
    if (!validDek.ok) {
      return validDek;
    }

    const res = await this.runner({
      file: 'secret-tool',
      args: [
        'store',
        `--label=MemoryBox Corporate Cache DEK (${validTenant.value})`,
        'service',
        this.serviceName,
        'tenant_id',
        validTenant.value,
      ],
      stdin: validDek.value.toString('hex'),
      timeoutMs: this.timeoutMs,
    });

    if (isLinuxSecretServiceUnavailable(res)) {
      return err(
        new StorageError(
          'KEYSTORE_UNAVAILABLE',
          `Linux Secret Service (secret-tool / D-Bus) is unavailable. Configure a keyring service or explicitly set ${ALLOW_FILE_KEYSTORE_ENV}=1 for 0600 file-based key storage on headless hosts.`,
        ),
      );
    }

    if (res.exitCode !== 0) {
      return err(
        new StorageError(
          'KEYSTORE_ERROR',
          `secret-tool failed to store DEK for tenant "${validTenant.value}" (exit=${String(res.exitCode)})`,
        ),
      );
    }

    return ok(undefined);
  }

  public async deleteDek(tenantId: string): Promise<Result<boolean, StorageError>> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }

    const existing = await this.getDek(validTenant.value);
    if (!existing.ok) {
      return existing;
    }
    if (existing.value === null) {
      return ok(false);
    }

    const res = await this.runner({
      file: 'secret-tool',
      args: ['clear', 'service', this.serviceName, 'tenant_id', validTenant.value],
      timeoutMs: this.timeoutMs,
    });

    if (isLinuxSecretServiceUnavailable(res)) {
      return err(
        new StorageError(
          'KEYSTORE_UNAVAILABLE',
          `Linux Secret Service (secret-tool / D-Bus) is unavailable. Configure a keyring service or explicitly set ${ALLOW_FILE_KEYSTORE_ENV}=1 for 0600 file-based key storage on headless hosts.`,
        ),
      );
    }

    if (res.exitCode !== 0) {
      return err(
        new StorageError(
          'KEYSTORE_ERROR',
          `secret-tool failed to delete DEK for tenant "${validTenant.value}" (exit=${String(res.exitCode)})`,
        ),
      );
    }

    return ok(true);
  }
}

export interface WindowsDpapiKeyStoreOptions extends NativeKeyStoreOptions {
  readonly keysDir: string;
}

const WINDOWS_DPAPI_PROTECT_SCRIPT = [
  'Add-Type -AssemblyName System.Security',
  '$lines = [Console]::In.ReadToEnd().Trim().Split("`n")',
  '$entropy = [Text.Encoding]::UTF8.GetBytes($lines[0].Trim())',
  '$plain = [Text.Encoding]::UTF8.GetBytes($lines[1].Trim())',
  '$protected = [Security.Cryptography.ProtectedData]::Protect($plain, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($protected))',
].join('; ');

const WINDOWS_DPAPI_UNPROTECT_SCRIPT = [
  'Add-Type -AssemblyName System.Security',
  '$lines = [Console]::In.ReadToEnd().Trim().Split("`n")',
  '$entropy = [Text.Encoding]::UTF8.GetBytes($lines[0].Trim())',
  '$cipher = [Convert]::FromBase64String($lines[1].Trim())',
  '$plain = [Security.Cryptography.ProtectedData]::Unprotect($cipher, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain))',
].join('; ');

/**
 * Windows DPAPI backend (`DataProtectionScope::CurrentUser`) using `powershell.exe`
 * via `execFile` with stdin/stdout (key material never enters argv or script text).
 */
export class WindowsDpapiDekKeyStore implements DekKeyStore {
  public readonly backendName = 'windows-dpapi';
  private readonly serviceName: string;
  private readonly keysDir: string;
  private readonly runner: ExecFileRunner;
  private readonly timeoutMs: number;

  public constructor(options: WindowsDpapiKeyStoreOptions) {
    this.serviceName = options.serviceName ?? DEK_SERVICE_NAME;
    this.keysDir = path.resolve(options.keysDir);
    this.runner = options.runner ?? defaultExecFileRunner;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  }

  private resolveKeyFile(tenantId: string): string {
    return path.join(this.keysDir, `${tenantId}.dpapi`);
  }

  public async getDek(tenantId: string): Promise<Result<Buffer | null, StorageError>> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }

    const filePath = this.resolveKeyFile(validTenant.value);
    let protectedB64: string;
    try {
      protectedB64 = (await fs.readFile(filePath, 'utf8')).trim();
    } catch (cause) {
      if (isErrnoException(cause) && cause.code === 'ENOENT') {
        return ok(null);
      }
      return err(
        new StorageError(
          'KEYSTORE_ERROR',
          `Failed to read DPAPI key file for tenant "${validTenant.value}"`,
          { cause },
        ),
      );
    }

    if (protectedB64.length === 0) {
      return err(new StorageError('INVALID_DEK', 'Stored DPAPI blob is empty'));
    }

    const entropy = `${this.serviceName}:${validTenant.value}`;
    const res = await this.runner({
      file: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_DPAPI_UNPROTECT_SCRIPT],
      stdin: `${entropy}\n${protectedB64}\n`,
      timeoutMs: this.timeoutMs,
    });

    if (res.errorCode === 'ENOENT') {
      return err(
        new StorageError(
          'KEYSTORE_UNAVAILABLE',
          'Windows DPAPI helper ("powershell.exe") is unavailable on this host',
        ),
      );
    }

    if (res.exitCode !== 0) {
      return err(
        new StorageError(
          'KEYSTORE_ERROR',
          `Windows DPAPI failed to unprotect DEK for tenant "${validTenant.value}" (exit=${String(res.exitCode)})`,
        ),
      );
    }

    return parseHexDek(res.stdout);
  }

  public async setDek(tenantId: string, dek: Buffer): Promise<Result<void, StorageError>> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }
    const validDek = validateDekBuffer(dek);
    if (!validDek.ok) {
      return validDek;
    }

    const entropy = `${this.serviceName}:${validTenant.value}`;
    const res = await this.runner({
      file: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_DPAPI_PROTECT_SCRIPT],
      stdin: `${entropy}\n${validDek.value.toString('hex')}\n`,
      timeoutMs: this.timeoutMs,
    });

    if (res.errorCode === 'ENOENT') {
      return err(
        new StorageError(
          'KEYSTORE_UNAVAILABLE',
          'Windows DPAPI helper ("powershell.exe") is unavailable on this host',
        ),
      );
    }

    const protectedB64 = res.stdout.trim();
    if (res.exitCode !== 0 || protectedB64.length === 0) {
      return err(
        new StorageError(
          'KEYSTORE_ERROR',
          `Windows DPAPI failed to protect DEK for tenant "${validTenant.value}" (exit=${String(res.exitCode)})`,
        ),
      );
    }

    const filePath = this.resolveKeyFile(validTenant.value);
    const tmpPath = path.join(
      this.keysDir,
      `.tmp-${validTenant.value}-${process.pid}-${randomBytes(6).toString('hex')}.dpapi`,
    );
    try {
      await fs.mkdir(this.keysDir, { recursive: true, mode: 0o700 });
      const handle = await fs.open(tmpPath, 'wx', 0o600);
      try {
        await handle.writeFile(`${protectedB64}\n`, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(tmpPath, filePath);
      return ok(undefined);
    } catch (cause) {
      await fs.unlink(tmpPath).catch(() => undefined);
      return err(
        new StorageError(
          'KEYSTORE_ERROR',
          `Failed to persist DPAPI key file for tenant "${validTenant.value}"`,
          { cause },
        ),
      );
    }
  }

  public async deleteDek(tenantId: string): Promise<Result<boolean, StorageError>> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }

    const filePath = this.resolveKeyFile(validTenant.value);
    try {
      await fs.unlink(filePath);
      return ok(true);
    } catch (cause) {
      if (isErrnoException(cause) && cause.code === 'ENOENT') {
        return ok(false);
      }
      return err(
        new StorageError(
          'KEYSTORE_ERROR',
          `Failed to remove DPAPI key file for tenant "${validTenant.value}"`,
          { cause },
        ),
      );
    }
  }
}

/**
 * Explicit opt-in 0600 file-based DEK store for headless Linux hosts without a Secret Service.
 * Only selected when `MEMORYBOX_ALLOW_FILE_KEYSTORE=1` is explicitly enabled.
 */
export class FileDekKeyStore implements DekKeyStore {
  public readonly backendName = 'file-0600-opt-in';
  public readonly keysDir: string;

  public constructor(keysDir: string) {
    this.keysDir = path.resolve(keysDir);
  }

  private resolveKeyFile(tenantId: string): string {
    return path.join(this.keysDir, `${tenantId}.key`);
  }

  public async getDek(tenantId: string): Promise<Result<Buffer | null, StorageError>> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }

    const filePath = this.resolveKeyFile(validTenant.value);
    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(filePath);
    } catch (cause) {
      if (isErrnoException(cause) && cause.code === 'ENOENT') {
        return ok(null);
      }
      return err(
        new StorageError(
          'KEYSTORE_ERROR',
          `Failed to stat key file for tenant "${validTenant.value}"`,
          { cause },
        ),
      );
    }

    if (!stat.isFile()) {
      return err(
        new StorageError(
          'KEYSTORE_ERROR',
          `Key path for tenant "${validTenant.value}" is not a regular file`,
        ),
      );
    }

    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      return err(
        new StorageError(
          'KEYSTORE_ERROR',
          `Refusing to read DEK file with insecure permissions (${(stat.mode & 0o777).toString(8)}); expected 0600`,
        ),
      );
    }

    try {
      const raw = await fs.readFile(filePath, 'utf8');
      return parseHexDek(raw);
    } catch (cause) {
      return err(
        new StorageError(
          'KEYSTORE_ERROR',
          `Failed to read DEK file for tenant "${validTenant.value}"`,
          { cause },
        ),
      );
    }
  }

  public async setDek(tenantId: string, dek: Buffer): Promise<Result<void, StorageError>> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }
    const validDek = validateDekBuffer(dek);
    if (!validDek.ok) {
      return validDek;
    }

    const filePath = this.resolveKeyFile(validTenant.value);
    const tmpPath = path.join(
      this.keysDir,
      `.tmp-${validTenant.value}-${process.pid}-${randomBytes(6).toString('hex')}.key`,
    );

    try {
      await fs.mkdir(this.keysDir, { recursive: true, mode: 0o700 });
      if (process.platform !== 'win32') {
        await fs.chmod(this.keysDir, 0o700);
      }
      const handle = await fs.open(tmpPath, 'wx', 0o600);
      try {
        await handle.writeFile(`${validDek.value.toString('hex')}\n`, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (process.platform !== 'win32') {
        await fs.chmod(tmpPath, 0o600);
      }
      await fs.rename(tmpPath, filePath);
      return ok(undefined);
    } catch (cause) {
      await fs.unlink(tmpPath).catch(() => undefined);
      return err(
        new StorageError(
          'KEYSTORE_ERROR',
          `Failed to write DEK file for tenant "${validTenant.value}"`,
          { cause },
        ),
      );
    }
  }

  public async deleteDek(tenantId: string): Promise<Result<boolean, StorageError>> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }

    const filePath = this.resolveKeyFile(validTenant.value);
    try {
      // Best-effort overwrite before unlink so DEK bytes do not linger on disk.
      const handle = await fs.open(filePath, 'r+');
      try {
        await handle.write(Buffer.alloc(65, 0), 0, 65, 0);
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (cause) {
      if (isErrnoException(cause) && cause.code === 'ENOENT') {
        return ok(false);
      }
      // Continue to unlink even if overwrite failed.
    }

    try {
      await fs.unlink(filePath);
      return ok(true);
    } catch (cause) {
      if (isErrnoException(cause) && cause.code === 'ENOENT') {
        return ok(false);
      }
      return err(
        new StorageError(
          'KEYSTORE_ERROR',
          `Failed to delete DEK file for tenant "${validTenant.value}"`,
          { cause },
        ),
      );
    }
  }
}

/**
 * Deterministic in-memory DEK KeyStore for unit and integration tests.
 * Stores defensive copies and zeroizes buffers on overwrite/delete.
 */
export class InMemoryDekKeyStore implements DekKeyStore {
  public readonly backendName = 'in-memory';
  private readonly keys = new Map<string, Buffer>();

  public async getDek(tenantId: string): Promise<Result<Buffer | null, StorageError>> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }

    const stored = this.keys.get(validTenant.value);
    if (stored === undefined) {
      return ok(null);
    }
    return ok(Buffer.from(stored));
  }

  public async setDek(tenantId: string, dek: Buffer): Promise<Result<void, StorageError>> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }
    const validDek = validateDekBuffer(dek);
    if (!validDek.ok) {
      return validDek;
    }

    const previous = this.keys.get(validTenant.value);
    if (previous !== undefined) {
      previous.fill(0);
    }
    this.keys.set(validTenant.value, Buffer.from(validDek.value));
    return ok(undefined);
  }

  public async deleteDek(tenantId: string): Promise<Result<boolean, StorageError>> {
    const validTenant = validateTenantId(tenantId);
    if (!validTenant.ok) {
      return validTenant;
    }

    const existing = this.keys.get(validTenant.value);
    if (existing === undefined) {
      return ok(false);
    }
    existing.fill(0);
    this.keys.delete(validTenant.value);
    return ok(true);
  }

  public hasDek(tenantId: string): boolean {
    return this.keys.has(tenantId);
  }
}

export interface CreateDefaultDekKeyStoreOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly allowFileKeyStore?: boolean;
  readonly keysDir?: string;
  readonly runner?: ExecFileRunner;
  readonly serviceName?: string;
}

export function isFileKeyStoreOptIn(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return env[ALLOW_FILE_KEYSTORE_ENV]?.trim() === '1';
}

export function createDefaultDekKeyStore(
  options: CreateDefaultDekKeyStoreOptions = {},
): DekKeyStore {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const allowFile = options.allowFileKeyStore ?? isFileKeyStoreOptIn(env);
  const defaultKeysDir = options.keysDir ?? path.join(os.homedir(), '.memorybox', 'run', 'keys');

  if (platform === 'darwin') {
    return new MacOsKeychainDekKeyStore({
      serviceName: options.serviceName,
      runner: options.runner,
    });
  }

  if (platform === 'win32') {
    return new WindowsDpapiDekKeyStore({
      keysDir: defaultKeysDir,
      serviceName: options.serviceName,
      runner: options.runner,
    });
  }

  if (allowFile) {
    return new FileDekKeyStore(defaultKeysDir);
  }

  return new LinuxSecretToolDekKeyStore({
    serviceName: options.serviceName,
    runner: options.runner,
  });
}
