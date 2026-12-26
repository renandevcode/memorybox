import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/** Returns file text, or null when the file does not exist. Other errors propagate. */
export async function readTextOrNull(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (cause) {
    if (isNotFound(cause)) {
      return null;
    }
    throw cause;
  }
}

export function isNotFound(cause: unknown): boolean {
  return (
    typeof cause === 'object' && cause !== null && (cause as { code?: unknown }).code === 'ENOENT'
  );
}

/** Temp-file + rename write so readers never observe a half-written file. */
export async function writeTextAtomic(filePath: string, text: string, mode = 0o644): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  await fs.writeFile(tmp, text, { encoding: 'utf8', mode });
  await fs.rename(tmp, filePath);
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}
