import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { err, ok, type HandoffPacket, type Result } from '@memorybox/core';
import { HandoffError } from './errors.js';
import {
  DEFAULT_GIT_EXCLUDE_ENTRIES,
  LOCAL_HANDOFF_REL_PATH,
  resolveGitCommonDir,
  type GitCommandOptions,
} from './git-exec.js';

const EXCLUDE_SECTION_HEADER = '# Memory Box local handoff files (managed automatically)';

export interface EnsureGitExcludeOptions extends GitCommandOptions {
  readonly entries?: readonly string[];
  readonly gitCommonDir?: string | null;
}

export interface EnsureGitExcludeResult {
  readonly updated: boolean;
  readonly excludePath: string | null;
}

export interface WriteLocalHandoffOptions extends GitCommandOptions {
  readonly mode?: 'passive' | 'explicit';
  readonly gitCommonDir?: string | null;
}

export interface WriteLocalHandoffResult {
  readonly filePath: string;
  readonly gitExcludeUpdated: boolean;
  readonly excludePath: string | null;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

async function atomicWriteUtf8(targetPath: string, content: string): Promise<void> {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });
  const base = path.basename(targetPath);
  const tmpName = `.${base}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);

  try {
    await fs.writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmpPath, targetPath);
  } catch (cause) {
    await fs.rm(tmpPath, { force: true }).catch(() => {
      // Ignore cleanup failure while preserving original I/O error.
    });
    throw cause;
  }
}

/**
 * Idempotently ensures local handoff paths are listed in `.git/info/exclude`
 * without ever modifying the repository's tracked `.gitignore`.
 */
export async function ensureGitInfoExclude(
  repoPath: string,
  options: EnsureGitExcludeOptions = {},
): Promise<Result<EnsureGitExcludeResult, HandoffError>> {
  const entries = options.entries ?? DEFAULT_GIT_EXCLUDE_ENTRIES;
  const gitCommonDir =
    options.gitCommonDir !== undefined
      ? options.gitCommonDir
      : await resolveGitCommonDir(repoPath, options);

  if (gitCommonDir === null) {
    return ok({ updated: false, excludePath: null });
  }

  const infoDir = path.join(gitCommonDir, 'info');
  const excludePath = path.join(infoDir, 'exclude');

  let existingContent = '';
  try {
    existingContent = await fs.readFile(excludePath, 'utf8');
  } catch (cause) {
    if (!isErrnoException(cause) || cause.code !== 'ENOENT') {
      return err(
        new HandoffError('EXCLUDE_IO_ERROR', `Failed to read "${excludePath}"`, { cause }),
      );
    }
  }

  const existingLines = new Set(existingContent.split(/\r?\n/).map((line) => line.trim()));
  const missingEntries = entries.filter((entry) => !existingLines.has(entry));

  if (missingEntries.length === 0) {
    return ok({ updated: false, excludePath });
  }

  const normalizedExisting = existingContent.replace(/\r\n/g, '\n');
  const prefix =
    normalizedExisting.length === 0
      ? ''
      : normalizedExisting.endsWith('\n')
        ? normalizedExisting
        : `${normalizedExisting}\n`;

  const additionLines: string[] = [];
  if (!existingLines.has(EXCLUDE_SECTION_HEADER)) {
    if (prefix.length > 0 && !prefix.endsWith('\n\n')) {
      additionLines.push('');
    }
    additionLines.push(EXCLUDE_SECTION_HEADER);
  }
  additionLines.push(...missingEntries);

  const nextContent = `${prefix}${additionLines.join('\n')}\n`;

  try {
    await atomicWriteUtf8(excludePath, nextContent);
    return ok({ updated: true, excludePath });
  } catch (cause) {
    return err(
      new HandoffError('EXCLUDE_IO_ERROR', `Failed to update "${excludePath}"`, { cause }),
    );
  }
}

export function renderLocalHandoffMarkdown(
  packet: HandoffPacket,
  mode: 'passive' | 'explicit' = 'passive',
): string {
  const lines: string[] = [
    '---',
    `id: ${packet.id}`,
    `repo_id: ${packet.repo_id}`,
    `agent_from: ${packet.agent_from}`,
    `branch: ${JSON.stringify(packet.branch)}`,
    `head_sha: ${packet.head_sha}`,
    `mode: ${mode}`,
    `checksum: ${packet.checksum}`,
    `created_at: ${packet.created_at}`,
    '---',
    '',
    '# Memory Box Local Handoff',
    '',
    '> Auto-generated local handoff snapshot. Excluded via `.git/info/exclude` — never commit this file.',
    '',
    '## Summary',
    '',
    packet.summary,
    '',
    '## Git State',
    '',
    `- **Branch:** \`${packet.branch}\``,
    `- **HEAD:** \`${packet.head_sha}\``,
    `- **Modified Files:** ${packet.modified_files.length}`,
  ];

  if (packet.modified_files.length > 0) {
    lines.push('', '### Files', '');
    for (const file of packet.modified_files) {
      lines.push(`- \`${file}\``);
    }
  }

  if (packet.diff_stat.trim().length > 0) {
    lines.push('', '### Diff Stat', '', '```text', packet.diff_stat.trimEnd(), '```');
  }

  if (packet.failing_checks.length > 0) {
    lines.push('', '## Failing Checks', '');
    for (const check of packet.failing_checks) {
      lines.push(`- ${check}`);
    }
  }

  if (packet.next_steps.length > 0) {
    lines.push('', '## Next Steps', '');
    for (const step of packet.next_steps) {
      lines.push(`- ${step}`);
    }
  }

  if (packet.open_questions.length > 0) {
    lines.push('', '## Open Questions', '');
    for (const question of packet.open_questions) {
      lines.push(`- ${question}`);
    }
  }

  if (packet.blockers.length > 0) {
    lines.push('', '## Blockers', '');
    for (const blocker of packet.blockers) {
      lines.push(`- ${blocker}`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

/**
 * Ensures `.git/info/exclude` protects `.memorybox/HANDOFF.local.md` FIRST,
 * then writes `.memorybox/HANDOFF.local.md` atomically via temp file + rename.
 */
export async function writeLocalHandoffFile(
  repoPath: string,
  packet: HandoffPacket,
  options: WriteLocalHandoffOptions = {},
): Promise<Result<WriteLocalHandoffResult, HandoffError>> {
  const resolvedRepo = path.resolve(repoPath);
  const excludeResult = await ensureGitInfoExclude(resolvedRepo, {
    gitCommonDir: options.gitCommonDir,
    timeoutMs: options.timeoutMs,
    maxBufferBytes: options.maxBufferBytes,
  });
  if (!excludeResult.ok) {
    return excludeResult;
  }

  const filePath = path.join(resolvedRepo, LOCAL_HANDOFF_REL_PATH);
  const markdown = renderLocalHandoffMarkdown(packet, options.mode ?? 'passive');

  try {
    await atomicWriteUtf8(filePath, markdown);
    return ok({
      filePath,
      gitExcludeUpdated: excludeResult.value.updated,
      excludePath: excludeResult.value.excludePath,
    });
  } catch (cause) {
    return err(
      new HandoffError('HANDOFF_FILE_IO_ERROR', `Failed to write "${filePath}"`, { cause }),
    );
  }
}
