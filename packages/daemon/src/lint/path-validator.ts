import * as fs from 'node:fs/promises';
import * as path from 'node:path';

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_REGEX = /^[a-zA-Z]:/;

export type RelatedPathValidationResult =
  | { readonly valid: true; readonly normalizedPath: string }
  | { readonly valid: false; readonly reason: string; readonly sanitizedPath: string };

function sanitizeForDisplay(rawPath: string): string {
  return rawPath.replace(CONTROL_CHAR_REGEX, '?').slice(0, 160);
}

async function resolveRealpathSafe(targetPath: string): Promise<string | null> {
  try {
    return await fs.realpath(targetPath);
  } catch {
    return null;
  }
}

/**
 * Finds the nearest existing ancestor of `targetPath` at or under `rootPath` so
 * symlink escapes in parent directories are detected even when the leaf file
 * was deleted (deleted files remain valid inputs for `git diff`).
 */
async function checkSymlinkEscape(
  resolvedRoot: string,
  resolvedTarget: string,
): Promise<string | null> {
  const realRoot = (await resolveRealpathSafe(resolvedRoot)) ?? resolvedRoot;

  const directReal = await resolveRealpathSafe(resolvedTarget);
  if (directReal !== null) {
    const rel = path.relative(realRoot, directReal);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
      return 'Resolved symlink target escapes repository root';
    }
    return null;
  }

  let current = path.dirname(resolvedTarget);
  while (current.length >= resolvedRoot.length) {
    const relToRoot = path.relative(resolvedRoot, current);
    if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
      break;
    }

    const ancestorReal = await resolveRealpathSafe(current);
    if (ancestorReal !== null) {
      const rel = path.relative(realRoot, ancestorReal);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        return 'Parent directory symlink escapes repository root';
      }
      return null;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return null;
}

/**
 * Validates that a `related_paths` entry is a safe repository-relative POSIX path.
 * Blocks control/NUL bytes, absolute paths, Windows drive/UNC paths, `..` traversal,
 * Git option-like prefixes (`-`), and symlink escapes outside `repoRoot`.
 */
export async function validateRelatedPath(
  rawPath: string,
  repoRoot: string | null,
): Promise<RelatedPathValidationResult> {
  const sanitizedPath = sanitizeForDisplay(rawPath);

  if (rawPath.trim().length === 0) {
    return { valid: false, reason: 'Path must not be empty', sanitizedPath };
  }

  if (CONTROL_CHAR_REGEX.test(rawPath)) {
    return {
      valid: false,
      reason: 'Path contains control characters or NUL bytes',
      sanitizedPath,
    };
  }

  if (
    rawPath.startsWith('/') ||
    rawPath.startsWith('\\\\') ||
    WINDOWS_DRIVE_REGEX.test(rawPath) ||
    path.isAbsolute(rawPath)
  ) {
    return {
      valid: false,
      reason: 'Absolute paths are forbidden in related_paths',
      sanitizedPath,
    };
  }

  const slashPath = rawPath.replace(/\\/g, '/');
  const rawSegments = slashPath.split('/');
  if (rawSegments.some((segment) => segment === '..')) {
    return {
      valid: false,
      reason: 'Path traversal segment ".." is forbidden in related_paths',
      sanitizedPath,
    };
  }

  const normalized = path.posix.normalize(slashPath).replace(/\/+$/, '');
  if (
    normalized.length === 0 ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/')
  ) {
    return {
      valid: false,
      reason: 'Normalized path does not point inside repository root',
      sanitizedPath,
    };
  }

  if (normalized.startsWith('-')) {
    return {
      valid: false,
      reason: 'Path starting with "-" is forbidden to prevent Git option injection',
      sanitizedPath,
    };
  }

  if (repoRoot !== null) {
    const resolvedRoot = path.resolve(repoRoot);
    const resolvedTarget = path.resolve(resolvedRoot, normalized);
    const relative = path.relative(resolvedRoot, resolvedTarget);
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
      return {
        valid: false,
        reason: 'Resolved path escapes repository root',
        sanitizedPath,
      };
    }

    const symlinkError = await checkSymlinkEscape(resolvedRoot, resolvedTarget);
    if (symlinkError !== null) {
      return {
        valid: false,
        reason: symlinkError,
        sanitizedPath,
      };
    }
  }

  return {
    valid: true,
    normalizedPath: normalized,
  };
}
