import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  AgentKindSchema,
  IsoUtcDatetimeSchema,
  err,
  ok,
  type AgentKind,
  type Result,
} from '@memorybox/core';
import { z } from 'zod';

export const CONFIG_FILE_KINDS = [
  'claude-mcp',
  'claude-settings',
  'codex-config',
  'codex-hooks',
  'antigravity-mcp',
  'antigravity-hooks',
] as const;
export const ConfigFileKindSchema = z.enum(CONFIG_FILE_KINDS);
export type ConfigFileKind = z.infer<typeof ConfigFileKindSchema>;

const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const BackupManifestEntrySchema = z.object({
  target: AgentKindSchema,
  kind: ConfigFileKindSchema,
  original_path: z.string().min(1),
  existed: z.boolean(),
  backup_rel_path: z.string().min(1).nullable(),
  original_sha256: Sha256HexSchema.nullable(),
  after_sha256: Sha256HexSchema,
  original_mode: z.number().int().min(0).max(0o7777).nullable(),
});
export type BackupManifestEntry = z.infer<typeof BackupManifestEntrySchema>;

export const BackupManifestSchema = z.object({
  version: z.literal(1),
  backup_id: z.string().min(1),
  created_at: IsoUtcDatetimeSchema,
  targets: z.array(AgentKindSchema).min(1),
  entries: z.array(BackupManifestEntrySchema),
});
export type BackupManifest = z.infer<typeof BackupManifestSchema>;

export interface PlannedConfigWrite {
  readonly target: AgentKind;
  readonly kind: ConfigFileKind;
  readonly filePath: string;
  readonly existed: boolean;
  readonly beforeContent: string | null;
  readonly afterContent: string;
  readonly originalMode: number | null;
}

export interface BackupError {
  readonly code: 'BACKUP_IO_ERROR' | 'BACKUP_NOT_FOUND' | 'BACKUP_MANIFEST_INVALID';
  readonly message: string;
}

export interface LoadedBackup {
  readonly backupDir: string;
  readonly manifestPath: string;
  readonly manifest: BackupManifest;
}

export function sha256Text(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

export function sha256Buffer(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export async function writeFileAtomic(
  filePath: string,
  content: string | Buffer,
  mode?: number,
): Promise<Result<void, BackupError>> {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  const tempPath = path.join(
    dir,
    `.${path.basename(resolved)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );

  try {
    await fs.mkdir(dir, { recursive: true });
    const fileMode = mode ?? 0o644;
    const handle = await fs.open(tempPath, 'wx', fileMode);
    try {
      if (typeof content === 'string') {
        await handle.writeFile(content, 'utf8');
      } else {
        await handle.writeFile(content);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (process.platform !== 'win32' && mode !== undefined) {
      await fs.chmod(tempPath, mode);
    }
    await fs.rename(tempPath, resolved);
    return ok(undefined);
  } catch (cause) {
    try {
      await fs.unlink(tempPath);
    } catch {
      // Ignore cleanup error for temporary file.
    }
    return err({
      code: 'BACKUP_IO_ERROR',
      message: `Failed to atomically write "${resolved}": ${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }
}

function makeBackupId(now: Date): string {
  const isoSafe = now.toISOString().replace(/[:.]/g, '-');
  const suffix = crypto.randomBytes(2).toString('hex');
  return `${isoSafe}-${suffix}`;
}

export async function createBackupSnapshot(
  backupsDir: string,
  targets: readonly AgentKind[],
  plannedWrites: readonly PlannedConfigWrite[],
): Promise<Result<LoadedBackup, BackupError>> {
  const now = new Date();
  const backupId = makeBackupId(now);
  const backupDir = path.join(path.resolve(backupsDir), backupId);
  const filesDir = path.join(backupDir, 'files');

  try {
    await fs.mkdir(filesDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      await fs.chmod(path.resolve(backupsDir), 0o700);
      await fs.chmod(backupDir, 0o700);
      await fs.chmod(filesDir, 0o700);
    }

    const entries: BackupManifestEntry[] = [];

    for (let index = 0; index < plannedWrites.length; index += 1) {
      const write = plannedWrites[index]!;
      let backupRelPath: string | null = null;
      let originalSha256: string | null = null;

      if (write.existed && write.beforeContent !== null) {
        const safeBase = path.basename(write.filePath).replace(/[^a-zA-Z0-9._-]/g, '_');
        backupRelPath = path.posix.join('files', `${index}-${safeBase}`);
        originalSha256 = sha256Text(write.beforeContent);
        const dest = path.join(backupDir, backupRelPath);
        const saved = await writeFileAtomic(dest, write.beforeContent, 0o600);
        if (!saved.ok) {
          return saved;
        }
      }

      entries.push({
        target: write.target,
        kind: write.kind,
        original_path: path.resolve(write.filePath),
        existed: write.existed,
        backup_rel_path: backupRelPath,
        original_sha256: originalSha256,
        after_sha256: sha256Text(write.afterContent),
        original_mode: write.originalMode,
      });
    }

    const manifest: BackupManifest = {
      version: 1,
      backup_id: backupId,
      created_at: now.toISOString(),
      targets: [...new Set(targets)],
      entries,
    };

    const parsed = BackupManifestSchema.safeParse(manifest);
    if (!parsed.success) {
      return err({
        code: 'BACKUP_MANIFEST_INVALID',
        message: 'Generated backup manifest failed schema validation',
      });
    }

    const manifestPath = path.join(backupDir, 'manifest.json');
    const savedManifest = await writeFileAtomic(
      manifestPath,
      `${JSON.stringify(parsed.data, null, 2)}\n`,
      0o600,
    );
    if (!savedManifest.ok) {
      return savedManifest;
    }

    return ok({
      backupDir,
      manifestPath,
      manifest: parsed.data,
    });
  } catch (cause) {
    return err({
      code: 'BACKUP_IO_ERROR',
      message: `Failed to create backup snapshot in "${backupDir}": ${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }
}

export async function listBackupManifests(
  backupsDir: string,
): Promise<Result<LoadedBackup[], BackupError>> {
  const resolvedDir = path.resolve(backupsDir);
  let dirents: Array<{ name: string; isDirectory: () => boolean }>;
  try {
    dirents = await fs.readdir(resolvedDir, { withFileTypes: true });
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return ok([]);
    }
    return err({
      code: 'BACKUP_IO_ERROR',
      message: `Failed to list backups directory "${resolvedDir}": ${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }

  const loaded: LoadedBackup[] = [];
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) {
      continue;
    }
    const backupDir = path.join(resolvedDir, dirent.name);
    const manifestPath = path.join(backupDir, 'manifest.json');
    try {
      const raw = await fs.readFile(manifestPath, 'utf8');
      const parsedJson = JSON.parse(raw) as unknown;
      const parsed = BackupManifestSchema.safeParse(parsedJson);
      if (parsed.success) {
        loaded.push({
          backupDir,
          manifestPath,
          manifest: parsed.data,
        });
      }
    } catch {
      // Ignore incomplete or unrelated directories inside backups/.
    }
  }

  loaded.sort((a, b) => b.manifest.created_at.localeCompare(a.manifest.created_at));
  return ok(loaded);
}

export async function loadBackupManifest(
  backupsDir: string,
  backupId?: string,
): Promise<Result<LoadedBackup | null, BackupError>> {
  if (backupId !== undefined && backupId.trim().length > 0) {
    const trimmed = backupId.trim();
    if (trimmed.includes('/') || trimmed.includes('\\') || trimmed === '..') {
      return err({
        code: 'BACKUP_NOT_FOUND',
        message: `Invalid backup id "${trimmed}"`,
      });
    }
    const backupDir = path.join(path.resolve(backupsDir), trimmed);
    const manifestPath = path.join(backupDir, 'manifest.json');
    try {
      const raw = await fs.readFile(manifestPath, 'utf8');
      const parsed = BackupManifestSchema.safeParse(JSON.parse(raw) as unknown);
      if (!parsed.success) {
        return err({
          code: 'BACKUP_MANIFEST_INVALID',
          message: `Backup manifest "${manifestPath}" is invalid`,
        });
      }
      return ok({ backupDir, manifestPath, manifest: parsed.data });
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return err({
          code: 'BACKUP_NOT_FOUND',
          message: `Backup "${trimmed}" not found in "${backupsDir}"`,
        });
      }
      return err({
        code: 'BACKUP_IO_ERROR',
        message: `Failed to load backup "${trimmed}": ${cause instanceof Error ? cause.message : String(cause)}`,
      });
    }
  }

  const listed = await listBackupManifests(backupsDir);
  if (!listed.ok) {
    return listed;
  }
  return ok(listed.value[0] ?? null);
}
