import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  CommitShaSchema,
  SUMMARY_DEFAULT_MAX_COMMITS,
  SUMMARY_MAX_COMMITS,
  type CoAuthorEntry,
  type CoAuthorKind,
  type CoAuthorshipGroup,
  type GitEvidenceSummary,
  type GitRemoteInfo,
  type PrReference,
  type SummaryCommit,
} from '@memorybox/core';
import { runGitCommand, type GitCommandOptions } from '../handoff/git-exec.js';
import { resolveGitHeadSha, resolveGitRepoRoot } from '../lint/git-diff-checker.js';

const RECORD_SEP = '\x1e';
const FIELD_SEP = '\x1f';

const SAFE_PATH_SEGMENT_REGEX = /^[A-Za-z0-9._-]+$/;
const SCP_LIKE_SSH_REGEX = /^(?:[^@\s/:]+@)?([A-Za-z0-9.-]+):(.+)$/;
const CO_AUTHOR_LINE_REGEX = /^co-authored-by:\s*(.+?)\s*<([^>\s]+)>\s*$/i;
const PR_HASH_REF_REGEX = /(?:^|[\s([,;:])#([1-9]\d{0,6})(?=$|[\s)\],;:.!?])/g;
const PR_PATH_REF_REGEX = /\bpull\/([1-9]\d{0,6})\b/gi;

const AI_CO_AUTHOR_EMAIL_PATTERNS: readonly RegExp[] = [
  /@anthropic\.com$/i,
  /@openai\.com$/i,
  /noreply@github\.com$/i,
  /copilot/i,
  /claude/i,
  /codex/i,
  /antigravity/i,
  /gemini/i,
  /cursor/i,
  /\[bot\]/i,
];

const AI_CO_AUTHOR_NAME_PATTERNS: readonly RegExp[] = [
  /\bclaude\b/i,
  /\bcodex\b/i,
  /\bopenai\b/i,
  /\banthropic\b/i,
  /\bcopilot\b/i,
  /\bantigravity\b/i,
  /\bgemini\b/i,
  /\bcursor\b/i,
  /\bdevin\b/i,
  /\bwindsurf\b/i,
  /\bcodeium\b/i,
  /\[bot\]$/i,
];

const UNKNOWN_REMOTE: GitRemoteInfo = {
  provider: 'unknown',
  web_base_url: null,
  owner: null,
  repo: null,
};

function sanitizeSingleLine(value: string, maxLength: number): string {
  // Strip Unicode C0/C1 control characters and collapse whitespace for clean factual output.
  const cleaned = value
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(0, maxLength - 3))}...`;
}

function parseRemotePath(host: string, rawPath: string): GitRemoteInfo {
  const normalizedHost = host.toLowerCase();
  const trimmedPath = rawPath
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  if (trimmedPath.length === 0) {
    return UNKNOWN_REMOTE;
  }

  const segments = trimmedPath.split('/').filter((segment) => segment.length > 0);
  if (segments.length < 2) {
    return UNKNOWN_REMOTE;
  }

  for (const segment of segments) {
    if (segment === '.' || segment === '..' || !SAFE_PATH_SEGMENT_REGEX.test(segment)) {
      return UNKNOWN_REMOTE;
    }
  }

  if (normalizedHost === 'github.com' && segments.length === 2) {
    const owner = segments[0]!;
    const repo = segments[1]!;
    return {
      provider: 'github',
      web_base_url: `https://github.com/${owner}/${repo}`,
      owner,
      repo,
    };
  }

  if (normalizedHost === 'gitlab.com' && segments.length >= 2) {
    const repo = segments[segments.length - 1]!;
    const owner = segments.slice(0, -1).join('/');
    return {
      provider: 'gitlab',
      web_base_url: `https://gitlab.com/${owner}/${repo}`,
      owner,
      repo,
    };
  }

  if (normalizedHost === 'bitbucket.org' && segments.length === 2) {
    const owner = segments[0]!;
    const repo = segments[1]!;
    return {
      provider: 'bitbucket',
      web_base_url: `https://bitbucket.org/${owner}/${repo}`,
      owner,
      repo,
    };
  }

  return UNKNOWN_REMOTE;
}

/**
 * Safely parses `git remote get-url origin` into a verifiable provider base URL.
 * Always discards any embedded URL credentials/userinfo and returns `web_base_url: null`
 * for unknown hosts or local paths so links are never fabricated or leaked.
 */
export function parseGitRemoteOrigin(rawUrl: string | null | undefined): GitRemoteInfo {
  if (rawUrl === undefined || rawUrl === null) {
    return UNKNOWN_REMOTE;
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.includes('\0') || /\s/.test(trimmed)) {
    return UNKNOWN_REMOTE;
  }

  if (
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('ssh://')
  ) {
    try {
      const parsed = new URL(trimmed);
      // Never copy parsed.username or parsed.password into any output.
      return parseRemotePath(parsed.hostname, parsed.pathname);
    } catch {
      return UNKNOWN_REMOTE;
    }
  }

  const scpMatch = SCP_LIKE_SSH_REGEX.exec(trimmed);
  if (scpMatch !== null) {
    const host = scpMatch[1] ?? '';
    const repoPath = scpMatch[2] ?? '';
    return parseRemotePath(host, repoPath);
  }

  return UNKNOWN_REMOTE;
}

export function buildCommitUrl(remote: GitRemoteInfo, sha: string): string | null {
  if (remote.web_base_url === null || !CommitShaSchema.safeParse(sha).success) {
    return null;
  }
  switch (remote.provider) {
    case 'github':
      return `${remote.web_base_url}/commit/${sha}`;
    case 'gitlab':
      return `${remote.web_base_url}/-/commit/${sha}`;
    case 'bitbucket':
      return `${remote.web_base_url}/commits/${sha}`;
    default:
      return null;
  }
}

/**
 * Builds a verifiable Pull Request URL. Only GitHub `#123` -> `/pull/123` is generated;
 * GitLab (`#123` is an issue, not an MR) and Bitbucket/unknown remotes return `null`.
 */
export function buildPrUrl(remote: GitRemoteInfo, prNumber: number): string | null {
  if (
    remote.provider !== 'github' ||
    remote.web_base_url === null ||
    !Number.isInteger(prNumber) ||
    prNumber < 1
  ) {
    return null;
  }
  return `${remote.web_base_url}/pull/${prNumber}`;
}

export function classifyCoAuthor(name: string, email: string): CoAuthorKind {
  const lowerEmail = email.toLowerCase();
  // GitHub noreply emails like `12345+user@users.noreply.github.com` are humans unless name/email matches an AI agent.
  const isHumanGitHubNoReply = /@users\.noreply\.github\.com$/i.test(lowerEmail);

  for (const pattern of AI_CO_AUTHOR_NAME_PATTERNS) {
    if (pattern.test(name)) {
      return 'ai';
    }
  }

  for (const pattern of AI_CO_AUTHOR_EMAIL_PATTERNS) {
    if (isHumanGitHubNoReply && pattern.source === 'noreply@github\\.com$') {
      continue;
    }
    if (pattern.test(lowerEmail)) {
      return 'ai';
    }
  }

  return 'human';
}

export function parseCoAuthorsFromBody(body: string): CoAuthorEntry[] {
  const entries: CoAuthorEntry[] = [];
  const seen = new Set<string>();

  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const match = CO_AUTHOR_LINE_REGEX.exec(trimmed);
    if (match === null) {
      continue;
    }
    const name = sanitizeSingleLine(match[1] ?? '', 200);
    const email = sanitizeSingleLine(match[2] ?? '', 200);
    if (name.length === 0 || email.length === 0) {
      continue;
    }
    const dedupeKey = `${name.toLowerCase()}<${email.toLowerCase()}>`;
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);
    entries.push({
      name,
      email,
      kind: classifyCoAuthor(name, email),
    });
  }

  return entries;
}

export function extractPrRefsFromText(text: string, remote: GitRemoteInfo): PrReference[] {
  const numbers = new Set<number>();

  PR_HASH_REF_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null = PR_HASH_REF_REGEX.exec(text);
  while (match !== null) {
    const num = Number.parseInt(match[1] ?? '', 10);
    if (Number.isSafeInteger(num) && num > 0) {
      numbers.add(num);
    }
    match = PR_HASH_REF_REGEX.exec(text);
  }

  PR_PATH_REF_REGEX.lastIndex = 0;
  match = PR_PATH_REF_REGEX.exec(text);
  while (match !== null) {
    const num = Number.parseInt(match[1] ?? '', 10);
    if (Number.isSafeInteger(num) && num > 0) {
      numbers.add(num);
    }
    match = PR_PATH_REF_REGEX.exec(text);
  }

  return [...numbers]
    .sort((a, b) => a - b)
    .map((num) => ({
      number: num,
      ref: `#${num}`,
      url: buildPrUrl(remote, num),
    }));
}

function toNormalizedUtcIso(raw: string): string | null {
  const parsed = Date.parse(raw.trim());
  if (Number.isNaN(parsed)) {
    return null;
  }
  return new Date(parsed).toISOString();
}

function parseGitLogRecords(
  stdout: string,
  remote: GitRemoteInfo,
  maxCommits: number,
): { readonly commits: SummaryCommit[]; readonly truncated: boolean } {
  const rawRecords = stdout.split(RECORD_SEP).filter((chunk) => chunk.trim().length > 0);
  const truncated = rawRecords.length > maxCommits;
  const bounded = truncated ? rawRecords.slice(0, maxCommits) : rawRecords;

  const commits: SummaryCommit[] = [];
  for (const record of bounded) {
    const fields = record.split(FIELD_SEP);
    if (fields.length < 6) {
      continue;
    }

    const sha = (fields[0] ?? '').trim().toLowerCase();
    if (!CommitShaSchema.safeParse(sha).success) {
      continue;
    }

    const authoredAt = toNormalizedUtcIso(fields[1] ?? '');
    const committedAt = toNormalizedUtcIso(fields[2] ?? '');
    if (authoredAt === null || committedAt === null) {
      continue;
    }

    const authorName = sanitizeSingleLine(fields[3] ?? '', 200) || 'unknown';
    const authorEmail = sanitizeSingleLine(fields[4] ?? '', 200);
    const subject = sanitizeSingleLine(fields[5] ?? '', 400);
    const body = fields.slice(6).join(FIELD_SEP);

    const coAuthors = parseCoAuthorsFromBody(body);
    const prRefs = extractPrRefsFromText(`${subject}\n${body}`, remote);

    commits.push({
      sha,
      short_sha: sha.slice(0, 7),
      authored_at: authoredAt,
      committed_at: committedAt,
      author_name: authorName,
      author_email: authorEmail,
      subject,
      co_authors: coAuthors,
      pr_refs: prRefs,
      commit_url: buildCommitUrl(remote, sha),
    });
  }

  return { commits, truncated };
}

function aggregateCoAuthors(commits: readonly SummaryCommit[]): CoAuthorshipGroup[] {
  const map = new Map<
    string,
    {
      name: string;
      email: string;
      kind: CoAuthorKind;
      shas: string[];
    }
  >();

  for (const commit of commits) {
    for (const coAuthor of commit.co_authors) {
      const key = `${coAuthor.email.toLowerCase()}|${coAuthor.name.toLowerCase()}`;
      const existing = map.get(key);
      if (existing !== undefined) {
        if (!existing.shas.includes(commit.short_sha)) {
          existing.shas.push(commit.short_sha);
        }
      } else {
        map.set(key, {
          name: coAuthor.name,
          email: coAuthor.email,
          kind: coAuthor.kind,
          shas: [commit.short_sha],
        });
      }
    }
  }

  return [...map.values()]
    .map((group) => ({
      name: group.name,
      email: group.email,
      kind: group.kind,
      commit_count: group.shas.length,
      commit_shas: group.shas,
    }))
    .sort((a, b) => {
      if (b.commit_count !== a.commit_count) {
        return b.commit_count - a.commit_count;
      }
      if (a.kind !== b.kind) {
        return a.kind === 'ai' ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });
}

function aggregatePrRefs(commits: readonly SummaryCommit[]): PrReference[] {
  const byNumber = new Map<number, PrReference>();
  for (const commit of commits) {
    for (const ref of commit.pr_refs) {
      if (!byNumber.has(ref.number)) {
        byNumber.set(ref.number, ref);
      }
    }
  }
  return [...byNumber.values()].sort((a, b) => a.number - b.number);
}

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

export interface ExtractGitEvidenceOptions {
  readonly repoPath: string;
  readonly since: string;
  readonly until: string;
  readonly maxCommits?: number;
  readonly gitOptions?: GitCommandOptions;
}

/**
 * Deterministically collects Git commit evidence, `Co-authored-by` trailers, PR references,
 * and verifiable remote URLs via `execFile('git', ...)` without shell interpolation.
 * Gracefully handles non-Git directories, unborn HEADs, and empty commit ranges.
 */
export async function extractGitEvidence(
  options: ExtractGitEvidenceOptions,
): Promise<GitEvidenceSummary> {
  const resolvedRepo = path.resolve(options.repoPath);
  const maxCommits = Math.min(
    Math.max(1, Math.trunc(options.maxCommits ?? SUMMARY_DEFAULT_MAX_COMMITS)),
    SUMMARY_MAX_COMMITS,
  );
  const gitOptions: GitCommandOptions = {
    timeoutMs: options.gitOptions?.timeoutMs ?? 5_000,
    maxBufferBytes: options.gitOptions?.maxBufferBytes ?? 4 * 1024 * 1024,
  };

  if (!(await isExistingDirectory(resolvedRepo))) {
    return {
      is_git_repo: false,
      has_head: false,
      branch: null,
      head_sha: null,
      remote: UNKNOWN_REMOTE,
      commits: [],
      co_authors: [],
      pr_refs: [],
      truncated: false,
      warnings: [`Directory "${resolvedRepo}" does not exist or is not accessible.`],
    };
  }

  const gitRoot = await resolveGitRepoRoot(resolvedRepo, gitOptions);
  if (gitRoot === null) {
    return {
      is_git_repo: false,
      has_head: false,
      branch: null,
      head_sha: null,
      remote: UNKNOWN_REMOTE,
      commits: [],
      co_authors: [],
      pr_refs: [],
      truncated: false,
      warnings: ['Target directory is not inside a Git repository; commit evidence omitted.'],
    };
  }

  const [headSha, branchRes, remoteRes] = await Promise.all([
    resolveGitHeadSha(gitRoot, gitOptions),
    runGitCommand(gitRoot, ['symbolic-ref', '--short', 'HEAD'], gitOptions),
    runGitCommand(gitRoot, ['remote', 'get-url', 'origin'], gitOptions),
  ]);

  const remote = remoteRes.ok ? parseGitRemoteOrigin(remoteRes.stdout) : UNKNOWN_REMOTE;
  const rawBranch = branchRes.ok ? branchRes.stdout.trim() : '';
  const branch =
    rawBranch.length > 0 ? rawBranch : headSha !== null ? `detached@${headSha.slice(0, 7)}` : null;

  const warnings: string[] = [];
  if (remote.web_base_url === null) {
    warnings.push(
      'No verifiable GitHub/GitLab/Bitbucket origin remote found; commit and PR URLs omitted.',
    );
  }

  if (headSha === null) {
    warnings.push('Git repository has an unborn HEAD (no commits yet).');
    return {
      is_git_repo: true,
      has_head: false,
      branch,
      head_sha: null,
      remote,
      commits: [],
      co_authors: [],
      pr_refs: [],
      truncated: false,
      warnings,
    };
  }

  const logArgs = [
    'log',
    `--since=${options.since}`,
    `--until=${options.until}`,
    `--max-count=${maxCommits + 1}`,
    '--date=iso-strict',
    '--format=%x1e%H%x1f%aI%x1f%cI%x1f%aN%x1f%aE%x1f%s%x1f%b',
    'HEAD',
    '--',
  ];

  const logRes = await runGitCommand(gitRoot, logArgs, gitOptions);
  if (!logRes.ok) {
    warnings.push('Failed to read Git commit log for the requested window.');
    return {
      is_git_repo: true,
      has_head: true,
      branch,
      head_sha: headSha,
      remote,
      commits: [],
      co_authors: [],
      pr_refs: [],
      truncated: false,
      warnings,
    };
  }

  const parsed = parseGitLogRecords(logRes.stdout, remote, maxCommits);
  if (parsed.truncated) {
    warnings.push(`Commit list truncated at ${maxCommits} commits.`);
  }

  return {
    is_git_repo: true,
    has_head: true,
    branch,
    head_sha: headSha,
    remote,
    commits: parsed.commits,
    co_authors: aggregateCoAuthors(parsed.commits),
    pr_refs: aggregatePrRefs(parsed.commits),
    truncated: parsed.truncated,
    warnings,
  };
}
