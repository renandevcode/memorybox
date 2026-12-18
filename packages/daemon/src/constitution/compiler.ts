import { randomBytes } from 'node:crypto';
import type { Dirent } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  computeSha256,
  err,
  formatSecretScanSummary,
  ok,
  scanTextForSecrets,
  type ContentHash,
  type Result,
} from '@memorybox/core';
import { estimateMarkdownTokens } from '../token-budget.js';
import { ConstitutionError } from './errors.js';
import {
  assertNoReservedMarkers,
  injectManagedBlock,
  normalizeLineEndings,
  renderManagedBlock,
  type ConstitutionSourceSection,
} from './markers.js';

export const DEFAULT_CONSTITUTION_DIR = '.memorybox/constitution';
export const DEFAULT_CONSTITUTION_TARGETS = ['AGENTS.md', 'CLAUDE.md'] as const;
export const DEFAULT_CONSTITUTION_MAX_TOKENS = 3000;

const MAX_SYMLINK_HOPS = 10;
const DEFAULT_FILE_MODE = 0o644;

export interface LoadedConstitution {
  readonly sourceDir: string;
  readonly sources: readonly ConstitutionSourceSection[];
  readonly constitutionHash: ContentHash;
  readonly managedBlock: string;
  readonly tokenEstimate: number;
}

export type TargetCompileStatus = 'created' | 'updated' | 'unchanged';

export interface TargetCompileResult {
  readonly physicalPath: string;
  readonly relativePhysicalPath: string;
  readonly logicalTargets: readonly string[];
  readonly deduplicatedSymlinks: readonly string[];
  readonly status: TargetCompileStatus;
  readonly written: boolean;
  readonly hadExistingMarkers: boolean;
  readonly linesAdded: number;
  readonly linesRemoved: number;
}

export interface CompileConstitutionOptions {
  readonly repoPath: string;
  readonly sourceDir?: string;
  readonly targets?: readonly string[];
  readonly maxTokens?: number;
  readonly dryRun?: boolean;
  readonly check?: boolean;
}

export interface ConstitutionCompileReport {
  readonly repoPath: string;
  readonly sourceDir: string;
  readonly sourceFiles: readonly string[];
  readonly constitutionHash: ContentHash;
  readonly tokenEstimate: number;
  readonly maxTokens: number;
  readonly dryRun: boolean;
  readonly check: boolean;
  readonly upToDate: boolean;
  readonly driftedTargets: readonly string[];
  readonly targets: readonly TargetCompileResult[];
}

interface ResolvedPhysicalTarget {
  readonly logicalTarget: string;
  readonly physicalPath: string;
  readonly exists: boolean;
  readonly mode: number;
  readonly isSymlink: boolean;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

function compareAscii(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function toPosixPath(value: string): string {
  return value.split(path.sep).join('/');
}

function isInsideRepo(repoRoot: string, candidatePath: string): boolean {
  const rel = path.relative(repoRoot, candidatePath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function assertAncestorsInsideRepo(
  repoRoot: string,
  targetPath: string,
): Promise<Result<void, ConstitutionError>> {
  let cursor = path.dirname(targetPath);
  while (true) {
    try {
      const realCursor = await fs.realpath(cursor);
      const rel = path.relative(repoRoot, realCursor);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        return err(
          new ConstitutionError(
            'SYMLINK_ESCAPE',
            `Resolved parent directory "${realCursor}" escapes repository root "${repoRoot}"`,
            { details: { targetPath, resolvedParent: realCursor, repoRoot } },
          ),
        );
      }
      return ok(undefined);
    } catch (cause) {
      if (isErrnoException(cause) && cause.code === 'ENOENT') {
        const parent = path.dirname(cursor);
        if (parent === cursor) {
          return ok(undefined);
        }
        cursor = parent;
        continue;
      }
      return err(
        new ConstitutionError('IO_ERROR', `Failed to inspect parent directory "${cursor}"`, {
          cause,
        }),
      );
    }
  }
}

async function resolvePhysicalTarget(
  repoRoot: string,
  logicalTarget: string,
): Promise<Result<ResolvedPhysicalTarget, ConstitutionError>> {
  const trimmed = logicalTarget.trim();
  if (trimmed.length === 0 || path.isAbsolute(trimmed)) {
    return err(
      new ConstitutionError(
        'INVALID_TARGET_PATH',
        `Target path "${logicalTarget}" must be a relative path inside the repository`,
        { details: { target: logicalTarget } },
      ),
    );
  }

  let currentPath = path.resolve(repoRoot, trimmed);
  if (!isInsideRepo(repoRoot, currentPath)) {
    return err(
      new ConstitutionError(
        'INVALID_TARGET_PATH',
        `Target path "${logicalTarget}" escapes repository root "${repoRoot}"`,
        { details: { target: logicalTarget, repoRoot } },
      ),
    );
  }

  let sawSymlink = false;
  let hops = 0;

  while (true) {
    try {
      const stat = await fs.lstat(currentPath);

      if (stat.isSymbolicLink()) {
        sawSymlink = true;
        hops += 1;
        if (hops > MAX_SYMLINK_HOPS) {
          return err(
            new ConstitutionError(
              'SYMLINK_LOOP',
              `Too many symlink hops while resolving target "${logicalTarget}"`,
              { details: { target: logicalTarget, maxHops: MAX_SYMLINK_HOPS } },
            ),
          );
        }

        const linkTarget = await fs.readlink(currentPath);
        const nextPath = path.resolve(path.dirname(currentPath), linkTarget);
        if (!isInsideRepo(repoRoot, nextPath)) {
          return err(
            new ConstitutionError(
              'SYMLINK_ESCAPE',
              `Symlink target "${logicalTarget}" resolves outside repository root "${repoRoot}"`,
              { details: { target: logicalTarget, linkTarget, resolvedPath: nextPath } },
            ),
          );
        }
        currentPath = nextPath;
        continue;
      }

      if (!stat.isFile()) {
        return err(
          new ConstitutionError(
            'INVALID_TARGET_PATH',
            `Target "${logicalTarget}" exists but is not a regular file`,
            { details: { target: logicalTarget, physicalPath: currentPath } },
          ),
        );
      }

      const realPath = await fs.realpath(currentPath);
      if (!isInsideRepo(repoRoot, realPath)) {
        return err(
          new ConstitutionError(
            'SYMLINK_ESCAPE',
            `Target "${logicalTarget}" resolves outside repository root "${repoRoot}"`,
            { details: { target: logicalTarget, resolvedPath: realPath } },
          ),
        );
      }

      return ok({
        logicalTarget: trimmed,
        physicalPath: realPath,
        exists: true,
        mode: stat.mode & 0o777,
        isSymlink: sawSymlink,
      });
    } catch (cause) {
      if (isErrnoException(cause) && cause.code === 'ENOENT') {
        const ancestorCheck = await assertAncestorsInsideRepo(repoRoot, currentPath);
        if (!ancestorCheck.ok) {
          return ancestorCheck;
        }
        return ok({
          logicalTarget: trimmed,
          physicalPath: currentPath,
          exists: false,
          mode: DEFAULT_FILE_MODE,
          isSymlink: sawSymlink,
        });
      }

      return err(
        new ConstitutionError('IO_ERROR', `Failed to inspect target "${logicalTarget}"`, {
          cause,
          details: { target: logicalTarget },
        }),
      );
    }
  }
}

function computeLineChangeCounts(
  previousContent: string | null,
  nextContent: string,
): { linesAdded: number; linesRemoved: number } {
  if (previousContent === nextContent) {
    return { linesAdded: 0, linesRemoved: 0 };
  }
  const prevLines = previousContent === null ? [] : previousContent.split('\n');
  const nextLines = nextContent.split('\n');

  let prefix = 0;
  while (
    prefix < prevLines.length &&
    prefix < nextLines.length &&
    prevLines[prefix] === nextLines[prefix]
  ) {
    prefix += 1;
  }

  let prevTail = prevLines.length - 1;
  let nextTail = nextLines.length - 1;
  while (prevTail >= prefix && nextTail >= prefix && prevLines[prevTail] === nextLines[nextTail]) {
    prevTail -= 1;
    nextTail -= 1;
  }

  return {
    linesRemoved: Math.max(0, prevTail - prefix + 1),
    linesAdded: Math.max(0, nextTail - prefix + 1),
  };
}

async function atomicWriteFile(
  targetPath: string,
  content: string,
  mode: number,
): Promise<Result<void, ConstitutionError>> {
  const dir = path.dirname(targetPath);
  const tmpName = `.tmp-mb-compile-${process.pid}-${randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);
  let tmpCreated = false;

  try {
    await fs.mkdir(dir, { recursive: true });
    const handle = await fs.open(tmpPath, 'wx', mode);
    tmpCreated = true;
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }

    await fs.chmod(tmpPath, mode);
    await fs.rename(tmpPath, targetPath);
    tmpCreated = false;
    return ok(undefined);
  } catch (cause) {
    if (tmpCreated) {
      await fs.unlink(tmpPath).catch(() => undefined);
    }
    return err(
      new ConstitutionError('IO_ERROR', `Failed to atomically write "${targetPath}"`, {
        cause,
        details: { targetPath },
      }),
    );
  }
}

/**
 * Loads `.memorybox/constitution/*.md` in deterministic ASCII lexicographical order,
 * computes the canonical SHA-256 hash, renders the managed block, and estimates its tokens.
 */
export async function loadConstitutionSources(
  repoPath: string,
  sourceDir: string = DEFAULT_CONSTITUTION_DIR,
): Promise<Result<LoadedConstitution, ConstitutionError>> {
  const resolvedRepo = path.resolve(repoPath);
  const resolvedSourceDir = path.isAbsolute(sourceDir)
    ? path.resolve(sourceDir)
    : path.resolve(resolvedRepo, sourceDir);

  let entries: Dirent[];
  try {
    entries = await fs.readdir(resolvedSourceDir, { withFileTypes: true });
  } catch (cause) {
    if (isErrnoException(cause) && cause.code === 'ENOENT') {
      return err(
        new ConstitutionError(
          'CONSTITUTION_DIR_NOT_FOUND',
          `Constitution directory not found: "${resolvedSourceDir}"`,
          { details: { sourceDir: resolvedSourceDir } },
        ),
      );
    }
    return err(
      new ConstitutionError(
        'IO_ERROR',
        `Failed to read constitution directory "${resolvedSourceDir}"`,
        { cause, details: { sourceDir: resolvedSourceDir } },
      ),
    );
  }

  const mdFileNames = entries
    .filter((entry) => entry.isFile() && !entry.name.startsWith('.') && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort(compareAscii);

  if (mdFileNames.length === 0) {
    return err(
      new ConstitutionError(
        'CONSTITUTION_EMPTY',
        `No Markdown (.md) files found in "${resolvedSourceDir}"`,
        { details: { sourceDir: resolvedSourceDir } },
      ),
    );
  }

  const relativeDirPosix = toPosixPath(path.relative(resolvedRepo, resolvedSourceDir));
  const sources: ConstitutionSourceSection[] = [];
  const hashParts: string[] = [];

  for (const fileName of mdFileNames) {
    const filePath = path.join(resolvedSourceDir, fileName);
    let rawContent: string;
    try {
      rawContent = await fs.readFile(filePath, 'utf8');
    } catch (cause) {
      return err(
        new ConstitutionError('IO_ERROR', `Failed to read constitution file "${filePath}"`, {
          cause,
          details: { filePath },
        }),
      );
    }

    const normalized = normalizeLineEndings(rawContent);
    const markerCheck = assertNoReservedMarkers(fileName, normalized);
    if (!markerCheck.ok) {
      return markerCheck;
    }

    const relPath =
      relativeDirPosix.length > 0 && !relativeDirPosix.startsWith('..')
        ? `${relativeDirPosix}/${fileName}`
        : fileName;

    const secretScan = scanTextForSecrets(normalized, relPath);
    if (!secretScan.clean) {
      return err(
        new ConstitutionError('SECRET_DETECTED', formatSecretScanSummary(secretScan.findings), {
          details: {
            file: relPath,
            findings: secretScan.findings,
          },
        }),
      );
    }

    sources.push({
      fileName,
      relativePath: relPath,
      content: normalized,
    });
    hashParts.push(`${relPath}\n${normalized}`);
  }

  const constitutionHash = computeSha256(hashParts.join('\n---\n'));
  const managedBlock = renderManagedBlock(sources, constitutionHash);
  const tokenEstimate = estimateMarkdownTokens(managedBlock);

  return ok({
    sourceDir: resolvedSourceDir,
    sources,
    constitutionHash,
    managedBlock,
    tokenEstimate,
  });
}

export async function compileConstitution(
  options: CompileConstitutionOptions,
): Promise<Result<ConstitutionCompileReport, ConstitutionError>> {
  const maxTokens = options.maxTokens ?? DEFAULT_CONSTITUTION_MAX_TOKENS;
  if (!Number.isInteger(maxTokens) || maxTokens <= 0) {
    return err(
      new ConstitutionError(
        'CONSTITUTION_BUDGET_EXCEEDED',
        `maxTokens must be a positive integer, received ${String(maxTokens)}`,
        { details: { maxTokens } },
      ),
    );
  }

  let repoRoot: string;
  try {
    repoRoot = await fs.realpath(path.resolve(options.repoPath));
  } catch (cause) {
    return err(
      new ConstitutionError('IO_ERROR', `Repository path does not exist: "${options.repoPath}"`, {
        cause,
        details: { repoPath: options.repoPath },
      }),
    );
  }

  const loadedResult = await loadConstitutionSources(repoRoot, options.sourceDir);
  if (!loadedResult.ok) {
    return loadedResult;
  }

  const loaded = loadedResult.value;
  if (loaded.tokenEstimate > maxTokens) {
    return err(
      new ConstitutionError(
        'CONSTITUTION_BUDGET_EXCEEDED',
        `Compiled constitution exceeds token budget (${loaded.tokenEstimate} > ${maxTokens} tokens)`,
        {
          details: {
            tokenEstimate: loaded.tokenEstimate,
            maxTokens,
            sourceFiles: loaded.sources.map((source) => source.fileName),
          },
        },
      ),
    );
  }

  const requestedTargets = options.targets ?? DEFAULT_CONSTITUTION_TARGETS;
  if (requestedTargets.length === 0) {
    return err(
      new ConstitutionError('INVALID_TARGET_PATH', 'At least one target file must be specified'),
    );
  }

  // Resolve and deduplicate physical write targets (e.g. CLAUDE.md -> AGENTS.md).
  interface GroupedTarget {
    readonly physicalPath: string;
    readonly exists: boolean;
    readonly mode: number;
    readonly logicalTargets: string[];
    readonly deduplicatedSymlinks: string[];
  }

  const groupedByPhysical = new Map<string, GroupedTarget>();

  for (const logicalTarget of requestedTargets) {
    const resolved = await resolvePhysicalTarget(repoRoot, logicalTarget);
    if (!resolved.ok) {
      return resolved;
    }

    const existingGroup = groupedByPhysical.get(resolved.value.physicalPath);
    if (existingGroup !== undefined) {
      if (!existingGroup.logicalTargets.includes(resolved.value.logicalTarget)) {
        existingGroup.logicalTargets.push(resolved.value.logicalTarget);
      }
      if (
        resolved.value.isSymlink &&
        !existingGroup.deduplicatedSymlinks.includes(resolved.value.logicalTarget)
      ) {
        existingGroup.deduplicatedSymlinks.push(resolved.value.logicalTarget);
      }
    } else {
      groupedByPhysical.set(resolved.value.physicalPath, {
        physicalPath: resolved.value.physicalPath,
        exists: resolved.value.exists,
        mode: resolved.value.mode,
        logicalTargets: [resolved.value.logicalTarget],
        deduplicatedSymlinks: resolved.value.isSymlink ? [resolved.value.logicalTarget] : [],
      });
    }
  }

  const dryRun = options.dryRun ?? false;
  const check = options.check ?? false;
  const shouldWrite = !dryRun && !check;

  // Phase 1: Read and validate all target files before writing any of them.
  interface PlannedWrite {
    readonly group: GroupedTarget;
    readonly status: TargetCompileStatus;
    readonly nextContent: string;
    readonly hadExistingMarkers: boolean;
    readonly linesAdded: number;
    readonly linesRemoved: number;
  }

  const plannedWrites: PlannedWrite[] = [];

  for (const group of groupedByPhysical.values()) {
    let existingContent: string | null = null;
    if (group.exists) {
      try {
        existingContent = await fs.readFile(group.physicalPath, 'utf8');
      } catch (cause) {
        return err(
          new ConstitutionError('IO_ERROR', `Failed to read target "${group.physicalPath}"`, {
            cause,
            details: { physicalPath: group.physicalPath },
          }),
        );
      }
    }

    const label = group.logicalTargets.join(', ');
    const injected = injectManagedBlock(existingContent, loaded.managedBlock, label);
    if (!injected.ok) {
      return injected;
    }

    const status: TargetCompileStatus = !group.exists
      ? 'created'
      : injected.value.changed
        ? 'updated'
        : 'unchanged';

    const { linesAdded, linesRemoved } = computeLineChangeCounts(
      existingContent,
      injected.value.content,
    );

    plannedWrites.push({
      group,
      status,
      nextContent: injected.value.content,
      hadExistingMarkers: injected.value.hadExistingMarkers,
      linesAdded,
      linesRemoved,
    });
  }

  // Phase 2: Perform atomic writes only to physical realpaths (preserving all symlinks).
  const targetResults: TargetCompileResult[] = [];
  const driftedTargets: string[] = [];

  for (const plan of plannedWrites) {
    let written = false;
    if (plan.status !== 'unchanged') {
      driftedTargets.push(...plan.group.logicalTargets);
      if (shouldWrite) {
        const writeResult = await atomicWriteFile(
          plan.group.physicalPath,
          plan.nextContent,
          plan.group.mode,
        );
        if (!writeResult.ok) {
          return writeResult;
        }
        written = true;
      }
    }

    targetResults.push({
      physicalPath: plan.group.physicalPath,
      relativePhysicalPath: toPosixPath(path.relative(repoRoot, plan.group.physicalPath)),
      logicalTargets: [...plan.group.logicalTargets],
      deduplicatedSymlinks: [...plan.group.deduplicatedSymlinks],
      status: plan.status,
      written,
      hadExistingMarkers: plan.hadExistingMarkers,
      linesAdded: plan.linesAdded,
      linesRemoved: plan.linesRemoved,
    });
  }

  return ok({
    repoPath: repoRoot,
    sourceDir: loaded.sourceDir,
    sourceFiles: loaded.sources.map((source) => source.fileName),
    constitutionHash: loaded.constitutionHash,
    tokenEstimate: loaded.tokenEstimate,
    maxTokens,
    dryRun,
    check,
    upToDate: driftedTargets.length === 0,
    driftedTargets,
    targets: targetResults,
  });
}
