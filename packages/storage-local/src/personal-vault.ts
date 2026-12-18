import { randomBytes } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import * as path from 'node:path';
import { MemoryItemSchema, err, ok, type MemoryItem, type Result } from '@memorybox/core';
import { StorageError } from './errors.js';
import {
  buildRelativeItemPath,
  parseMemoryItemMarkdown,
  serializeMemoryItemMarkdown,
  type ParseMarkdownOptions,
} from './markdown.js';

export interface VaultWriteResult {
  readonly item: MemoryItem;
  readonly relativePath: string;
}

export interface VaultReadResult {
  readonly item: MemoryItem;
  readonly relativePath: string;
  readonly hashDrift: boolean;
  readonly declaredContentHash: string | null;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

function toPosixPath(relativePath: string): string {
  return relativePath.split(path.sep).join('/');
}

export class PersonalVault {
  public readonly vaultDir: string;

  public constructor(vaultDir: string) {
    this.vaultDir = path.resolve(vaultDir);
  }

  private resolveSafePath(relativePath: string): Result<string, StorageError> {
    if (relativePath.length === 0 || path.isAbsolute(relativePath)) {
      return err(
        new StorageError('PATH_TRAVERSAL', `Invalid vault relative path: "${relativePath}"`),
      );
    }

    const resolved = path.resolve(this.vaultDir, relativePath);
    const rel = path.relative(this.vaultDir, resolved);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
      return err(
        new StorageError(
          'PATH_TRAVERSAL',
          `Path "${relativePath}" escapes vault directory "${this.vaultDir}"`,
        ),
      );
    }

    return ok(resolved);
  }

  public async writeItem(
    item: MemoryItem,
    previousRelativePath?: string | null,
  ): Promise<Result<VaultWriteResult, StorageError>> {
    if (item.scope !== 'personal' || item.tenant_id !== null) {
      return err(
        new StorageError(
          'SCOPE_VIOLATION',
          'PersonalVault only stores items with scope="personal" and tenant_id=null (Invariant 3)',
          {
            details: { id: item.id, scope: item.scope, tenant_id: item.tenant_id },
          },
        ),
      );
    }

    const validated = MemoryItemSchema.safeParse(item);
    if (!validated.success) {
      return err(
        new StorageError('MARKDOWN_VALIDATION_ERROR', 'Item failed MemoryItemSchema validation', {
          details: { issues: validated.error.issues },
        }),
      );
    }

    const { markdown, normalizedItem } = serializeMemoryItemMarkdown(validated.data);
    const relativePath = buildRelativeItemPath(normalizedItem);
    const targetResult = this.resolveSafePath(relativePath);
    if (!targetResult.ok) {
      return targetResult;
    }

    const targetPath = targetResult.value;
    const targetDir = path.dirname(targetPath);
    const tmpName = `.tmp-${normalizedItem.id}-${process.pid}-${randomBytes(6).toString('hex')}.md`;
    const tmpPath = path.join(targetDir, tmpName);

    let tmpCreated = false;
    try {
      await mkdir(targetDir, { recursive: true, mode: 0o700 });

      const handle = await open(tmpPath, 'wx', 0o600);
      tmpCreated = true;
      try {
        await handle.writeFile(markdown, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }

      await rename(tmpPath, targetPath);
      tmpCreated = false;
    } catch (cause) {
      if (tmpCreated) {
        await unlink(tmpPath).catch(() => undefined);
      }
      return err(
        new StorageError('STORAGE_IO_ERROR', `Failed to atomically write "${relativePath}"`, {
          cause,
          details: { relativePath },
        }),
      );
    }

    if (
      previousRelativePath !== undefined &&
      previousRelativePath !== null &&
      previousRelativePath !== relativePath
    ) {
      const oldResolved = this.resolveSafePath(previousRelativePath);
      if (oldResolved.ok) {
        try {
          await unlink(oldResolved.value);
        } catch (cause) {
          if (!isErrnoException(cause) || cause.code !== 'ENOENT') {
            return err(
              new StorageError(
                'STORAGE_IO_ERROR',
                `Wrote "${relativePath}" but failed to remove previous file "${previousRelativePath}"`,
                {
                  cause,
                  details: { relativePath, previousRelativePath },
                },
              ),
            );
          }
        }
      }
    }

    return ok({
      item: normalizedItem,
      relativePath,
    });
  }

  public async readItem(
    relativePath: string,
    options: ParseMarkdownOptions = {},
  ): Promise<Result<VaultReadResult, StorageError>> {
    const targetResult = this.resolveSafePath(relativePath);
    if (!targetResult.ok) {
      return targetResult;
    }

    let raw: string;
    let fallbackUpdatedAt: string;
    try {
      const [content, fileStat] = await Promise.all([
        readFile(targetResult.value, 'utf8'),
        stat(targetResult.value),
      ]);
      raw = content;
      fallbackUpdatedAt = options.fallbackUpdatedAt ?? fileStat.mtime.toISOString();
    } catch (cause) {
      return err(
        new StorageError('STORAGE_IO_ERROR', `Failed to read "${relativePath}"`, {
          cause,
          details: { relativePath },
        }),
      );
    }

    const parsed = parseMemoryItemMarkdown(raw, {
      strictHash: options.strictHash,
      fallbackUpdatedAt,
    });
    if (!parsed.ok) {
      return parsed;
    }

    if (parsed.value.item.scope !== 'personal') {
      return err(
        new StorageError(
          'SCOPE_VIOLATION',
          `File "${relativePath}" has non-personal scope "${parsed.value.item.scope}" inside PersonalVault`,
          {
            details: { relativePath, scope: parsed.value.item.scope },
          },
        ),
      );
    }

    return ok({
      item: parsed.value.item,
      relativePath: toPosixPath(relativePath),
      hashDrift: parsed.value.hashDrift,
      declaredContentHash: parsed.value.declaredContentHash,
    });
  }

  public async deleteItem(relativePath: string): Promise<Result<boolean, StorageError>> {
    const targetResult = this.resolveSafePath(relativePath);
    if (!targetResult.ok) {
      return targetResult;
    }

    try {
      await unlink(targetResult.value);
      return ok(true);
    } catch (cause) {
      if (isErrnoException(cause) && cause.code === 'ENOENT') {
        return ok(false);
      }
      return err(
        new StorageError('STORAGE_IO_ERROR', `Failed to delete "${relativePath}"`, {
          cause,
          details: { relativePath },
        }),
      );
    }
  }

  public async listMarkdownFiles(): Promise<Result<string[], StorageError>> {
    const files: string[] = [];

    const walk = async (dir: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.')) {
          continue;
        }
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(fullPath);
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          files.push(toPosixPath(path.relative(this.vaultDir, fullPath)));
        }
      }
    };

    try {
      await walk(this.vaultDir);
    } catch (cause) {
      if (isErrnoException(cause) && cause.code === 'ENOENT') {
        return ok([]);
      }
      return err(
        new StorageError('STORAGE_IO_ERROR', `Failed to list vault directory "${this.vaultDir}"`, {
          cause,
          details: { vaultDir: this.vaultDir },
        }),
      );
    }

    files.sort();
    return ok(files);
  }
}
